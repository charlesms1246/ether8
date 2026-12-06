// The watcher's output: an append-only JSONL log of findings and acknowledgements, an in-process
// event emitter, and an HTTP feed a buyer polls with `GET /alarms?since=<seq>`.
//
// The feed also says how far the watcher got (instance, last processed block) and what it covers,
// so a buyer can tell a quiet watcher from a dead one. The last processed block is kept in a cursor
// file next to the log, so a restart resumes where it stopped and the sequence numbers go on.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { dirname } from "node:path";
import type { Address } from "viem";
import type { Finding } from "./policy.ts";

export type Alarm = Finding & { seq: number; id: string; source: "rpc" | "trace" };
/** Closes blocking alarms that already exist, named one by one. */
export type Ack = { kind: "ack"; seq: number; id: string; ids: string[]; note: string; at: number };
export type FeedEvent = Alarm | Ack;

export type Coverage = {
  providers: { address: Address; label: string; resolver: Address }[];
  intents: string[];
};

export type Status = {
  instanceId: string;
  startedAt: number;
  /** The first block this instance processed (null before any). */
  resumedFrom: number | null;
  lastProcessedBlock: number | null;
  /** Wall-clock milliseconds. */
  lastProcessedAt: number | null;
};

const findingId = (f: Finding) => `${f.kind}:${f.block}:${f.txIndex ?? "-"}:${f.address}:${f.slot ?? "-"}`;

export class UnknownTarget extends Error {}

export class AlarmStore extends EventEmitter {
  readonly path?: string;
  readonly events: FeedEvent[] = [];
  readonly status: Status = {
    instanceId: randomUUID(),
    startedAt: Date.now(),
    resumedFrom: null,
    lastProcessedBlock: null,
    lastProcessedAt: null,
  };
  coverage: Coverage = { providers: [], intents: [] };
  /** The last block processed in order, kept across restarts. */
  cursor: number | null = null;
  private readonly ids = new Set<string>();
  private readonly acked = new Set<string>();

  /** With a path, earlier events and the cursor are loaded and new ones appended. */
  constructor(path?: string) {
    super();
    this.path = path;
    if (path && existsSync(path)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        this.remember(JSON.parse(line) as FeedEvent);
      }
    }
    if (this.cursorPath && existsSync(this.cursorPath)) {
      this.cursor = (JSON.parse(readFileSync(this.cursorPath, "utf8")) as { block: number }).block;
    }
  }

  private get cursorPath() {
    return this.path ? `${dirname(this.path)}/cursor.json` : undefined;
  }

  get seq(): number {
    return this.events.length === 0 ? 0 : this.events[this.events.length - 1].seq;
  }

  private remember(event: FeedEvent) {
    this.events.push(event);
    this.ids.add(event.id);
    if (event.kind === "ack") for (const id of event.ids) this.acked.add(id);
  }

  private append(event: FeedEvent) {
    this.remember(event);
    if (this.path) appendFileSync(this.path, JSON.stringify(event) + "\n");
    this.emit(event.kind === "ack" ? "ack" : event.blocking || event.kind === "seed_degraded" ? "alarm" : "notice", event);
    this.emit("event", event);
  }

  /** Records findings once each: reprocessing a block adds nothing. Returns the new ones. */
  add(findings: readonly Finding[], source: "rpc" | "trace"): Alarm[] {
    const added: Alarm[] = [];
    for (const f of findings) {
      const id = findingId(f);
      if (this.ids.has(id)) continue;
      const alarm: Alarm = { ...f, seq: this.seq + 1, id, source };
      this.append(alarm);
      added.push(alarm);
    }
    return added;
  }

  /** Marks `block` processed, in order, and persists it as the cursor. */
  processed(block: number) {
    this.status.resumedFrom ??= block;
    this.status.lastProcessedBlock = block;
    this.status.lastProcessedAt = Date.now();
    this.cursor = block;
    if (this.cursorPath) {
      writeFileSync(`${this.cursorPath}.tmp`, JSON.stringify({ block }));
      renameSync(`${this.cursorPath}.tmp`, this.cursorPath);
    }
  }

  /**
   * Acknowledges open alarms that exist now: `target` is an alarm id, or a transaction hash for
   * that transaction's current open alarms. Alarms raised later are never covered.
   */
  ack(target: string, note = ""): Ack {
    const t = target.toLowerCase();
    const ids = this.open()
      .filter((a) => a.id.toLowerCase() === t || a.tx?.toLowerCase() === t)
      .map((a) => a.id);
    if (ids.length === 0) throw new UnknownTarget(`no open alarm matches ${target}`);
    const ack: Ack = { kind: "ack", seq: this.seq + 1, id: `ack:${this.seq + 1}`, ids, note, at: Date.now() };
    this.append(ack);
    return ack;
  }

  isOpen(alarm: Alarm): boolean {
    return alarm.blocking && !this.acked.has(alarm.id);
  }

  open(): Alarm[] {
    return this.events.filter((e): e is Alarm => e.kind !== "ack" && this.isOpen(e));
  }

  since(seq: number): FeedEvent[] {
    return this.events.filter((e) => e.seq > seq);
  }
}

/** A fresh acknowledgement token, readable by its owner only. */
export function createToken(path: string): string {
  const token = randomBytes(32).toString("hex");
  writeFileSync(path, token + "\n", { mode: 0o600 });
  return token;
}

const json = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));

function authorised(header: string | undefined, token: string): boolean {
  const given = Buffer.from(/^Bearer (\S+)$/.exec(header ?? "")?.[1] ?? "");
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * `GET /alarms?since=<seq>` returns `{ events, next, status, coverage }`; `GET /alarms/open` the
 * open ones. `POST /alarms/ack?target=<id or tx>` needs `Authorization: Bearer <token>`, refuses
 * any request a browser sent (one with an `Origin`), and sends no CORS headers. Without a token,
 * acknowledging is off.
 */
export function serve(store: AlarmStore, port: number, options: { host?: string; token?: string } = {}): Promise<Server> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const reply = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(json(body));
    };
    if (request.method === "GET" && url.pathname === "/alarms") {
      const since = Number(url.searchParams.get("since") ?? "0");
      if (!Number.isSafeInteger(since) || since < 0) return reply(400, { error: "bad since" });
      return reply(200, { events: store.since(since), next: store.seq, status: store.status, coverage: store.coverage });
    }
    if (request.method === "GET" && url.pathname === "/alarms/open") {
      return reply(200, { alarms: store.open(), next: store.seq, status: store.status });
    }
    if (request.method === "POST" && url.pathname === "/alarms/ack") {
      if (request.headers.origin !== undefined) return reply(403, { error: "no browser requests" });
      if (!options.token || !authorised(request.headers.authorization, options.token)) return reply(401, { error: "unauthorised" });
      const target = url.searchParams.get("target");
      if (!target) return reply(400, { error: "missing target" });
      try {
        return reply(200, store.ack(target, url.searchParams.get("note") ?? ""));
      } catch (error) {
        if (error instanceof UnknownTarget) return reply(404, { error: error.message });
        throw error;
      }
    }
    if (request.method === "GET" && url.pathname === "/health") return reply(200, { ok: true, seq: store.seq, status: store.status });
    reply(404, { error: "not found" });
  });
  return new Promise((done) => server.listen(port, options.host ?? "127.0.0.1", () => done(server)));
}

/** Acknowledges through a running watcher. */
export async function ackRemote(url: string, token: string, target: string, note = ""): Promise<Ack> {
  const query = new URLSearchParams({ target, note });
  const response = await fetch(`${url.replace(/\/$/, "")}/alarms/ack?${query}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  const body = (await response.json()) as Ack | { error: string };
  if (!response.ok) throw new Error(`ack refused (${response.status}): ${(body as { error: string }).error}`);
  return body as Ack;
}
