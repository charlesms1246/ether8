// The buyer agent's routing: resolve `best.<intent>`, refuse the whole title while an integrity
// alarm on its tree is open, verify every routed provider, drop unhealthy ones (weight 0), pick one
// by weight seeded by the request id, and fail over in rank order on a timeout or error. A circuit
// breaker per provider keeps a failing one out for a while.
import { DICTIONARY } from "@ether8/names";
import { type Address, type Hex, type PublicClient, keccak256, parseAbiItem, stringToHex } from "viem";
import { type AlarmView, titleAlarm } from "./alarms.ts";
import type { ResolveCache } from "./cache.ts";
import { type Answer, type Config, resolve } from "./resolve.ts";
import { type Rejected, type VerifyContext, type Verified, verifyProvider } from "./verify.ts";

export type BreakerOptions = {
  /** Failures within `windowMs` that open the breaker. Default 3. */
  failures?: number;
  windowMs?: number;
  /** How long it stays open before one trial call. Default 30 s. */
  cooldownMs?: number;
  now?: () => number;
};

/** Closed, open after `failures` in `windowMs`, half-open (one trial) after `cooldownMs`. Local state only. */
export class CircuitBreaker {
  private readonly failures: number;
  private readonly windowMs: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly states = new Map<string, { failures: number[]; openedAt?: number; trial?: boolean }>();

  constructor(options: BreakerOptions = {}) {
    this.failures = options.failures ?? 3;
    this.windowMs = options.windowMs ?? 60_000;
    this.cooldownMs = options.cooldownMs ?? 30_000;
    this.now = options.now ?? Date.now;
  }

  private state(key: string) {
    const k = key.toLowerCase();
    let s = this.states.get(k);
    if (!s) this.states.set(k, (s = { failures: [] }));
    return s;
  }

  status(key: string): "closed" | "open" | "half-open" {
    const s = this.state(key);
    if (s.openedAt === undefined) return "closed";
    return this.now() - s.openedAt >= this.cooldownMs ? "half-open" : "open";
  }

  /** Whether a call may go out now. In half-open, only one trial at a time. */
  allow(key: string): boolean {
    const status = this.status(key);
    if (status === "closed") return true;
    if (status === "open") return false;
    const s = this.state(key);
    if (s.trial) return false;
    s.trial = true;
    return true;
  }

  success(key: string) {
    this.states.set(key.toLowerCase(), { failures: [] });
  }

  failure(key: string) {
    const s = this.state(key);
    const now = this.now();
    if (s.openedAt !== undefined) {
      // the trial failed: open again
      s.openedAt = now;
      s.trial = false;
      return;
    }
    s.failures = [...s.failures.filter((t) => now - t < this.windowMs), now];
    if (s.failures.length >= this.failures) s.openedAt = now;
  }
}

/** G3: whether a provider is up. A provider that is not is routed with weight 0. */
export type Health = (provider: Address) => Promise<boolean>;

const revealed = parseAbiItem(
  "event Revealed(uint64 indexed epoch, address indexed provider, address indexed prober, uint32 latencyP50, uint16 availabilityBps, bool schemaOk)",
);

/**
 * Health from probe results, which serve as heartbeats: the median availability the probers
 * revealed for the provider in the latest epoch that has reveals within `lookbackBlocks`. A
 * provider with no recent reveals is healthy unless `unknown` says otherwise.
 */
export function probeHealth(
  client: PublicClient,
  scoreBook: Address,
  options: { minAvailabilityBps?: number; lookbackBlocks?: bigint; unknown?: boolean } = {},
): Health {
  const min = options.minAvailabilityBps ?? 5_000;
  return async (provider) => {
    const head = await client.getBlockNumber();
    const logs = await client.getLogs({
      address: scoreBook,
      event: revealed,
      args: { provider },
      fromBlock: head - (options.lookbackBlocks ?? 60n),
      toBlock: head,
    });
    if (logs.length === 0) return options.unknown ?? true;
    const latest = logs.reduce((e, l) => (l.args.epoch! > e ? l.args.epoch! : e), 0n);
    const values = logs.filter((l) => l.args.epoch === latest).map((l) => l.args.availabilityBps!).sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)] >= min;
  };
}

/** Weighted choice seeded by the request id: the same request picks the same provider. */
export function seededPick<T extends { weight: number }>(candidates: readonly T[], requestId: Hex): T | undefined {
  const total = candidates.reduce((sum, c) => sum + c.weight, 0);
  if (total <= 0) return undefined;
  let point = Number(BigInt(keccak256(requestId)) % BigInt(total));
  for (const c of candidates) {
    if (point < c.weight) return c;
    point -= c.weight;
  }
  return undefined;
}

export type Target = { provider: Address; name: string; endpoint: string };

export type Attempt =
  | { provider: Address; outcome: "refused"; check: Rejected["check"]; reason: string }
  | { provider: Address; outcome: "unhealthy" | "breaker_open" }
  | { provider: Address; outcome: "failed"; error: string }
  | { provider: Address; outcome: "ok" };

export type Routed<T> =
  | { ok: true; provider: Address; name: string; title: string; result: T; attempts: Attempt[] }
  | {
      ok: false;
      reason: "watcher_unusable" | "not_watched" | "no_answer" | "title_alarm" | "no_candidate" | "all_failed";
      detail: string;
      title?: string;
      attempts: Attempt[];
    };

export type RouteParams<T> = {
  intent: string;
  /** The organic qualifier. Default `best`. */
  qualifier?: string;
  resolver: Config;
  /** Keeps live answers until their `validUntil`, or an alarm. Without it every route reads the chain. */
  cache?: ResolveCache;
  verify: VerifyContext;
  /** Sends the request to the chosen provider: an x402 paid call, say. It should honour `signal`. */
  call(target: Target, signal: AbortSignal): Promise<T>;
  breaker: CircuitBreaker;
  health?: Health;
  /** Makes the first choice verifiable. Without it, the best-ranked provider goes first. */
  requestId?: string;
  timeoutMs?: number;
};

function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, fail) => {
    timer = setTimeout(() => {
      controller.abort();
      fail(new Error(`timed out after ${ms} ms`));
    }, ms);
  });
  return Promise.race([work(controller.signal), timeout]).finally(() => clearTimeout(timer));
}

export async function route<T>(params: RouteParams<T>): Promise<Routed<T>> {
  const attempts: Attempt[] = [];
  const alarms: AlarmView = params.verify.alarms;
  try {
    await alarms.refresh();
  } catch (error) {
    // without a current watcher, tree integrity is unknown: fail closed
    return { ok: false, reason: "watcher_unusable", detail: (error as Error).message, attempts };
  }

  const title = `${params.qualifier ?? "best"}.${params.intent}.${DICTIONARY.root}`;
  if (!alarms.coversIntent(params.intent)) {
    return { ok: false, reason: "not_watched", detail: `the integrity watcher does not cover ${params.intent}`, title, attempts };
  }
  const blocked = titleAlarm(alarms.open(), params.intent);
  if (blocked) return { ok: false, reason: "title_alarm", detail: `open alarm ${blocked.id}: ${blocked.reason}`, title, attempts };

  // The ranked list, best first, is also the fallback order. Providers are checked together: their
  // checks read different names, and the shared caches are keyed by provider. Chain time is read
  // once for the route. Results are folded in rank order, so `attempts` and `eligible` do not
  // depend on which check finished first.
  type Checked = Attempt | (Verified & { weight: number });
  const checkAll = (answer: Extract<Answer, { state: "live" }>): Promise<Checked[]> => {
    const now = params.verify.now();
    now.catch(() => {}); // a read nobody got to await is not an unhandled rejection
    return Promise.all(
      answer.providers.map(async ({ address, weight }): Promise<Checked> => {
        if (params.breaker.status(address) === "open") return { provider: address, outcome: "breaker_open" };
        const v = await verifyProvider(params.verify, answer, address, now).catch(
          (error: Error): Rejected => ({ ok: false, provider: address, check: "unavailable", reason: error.message.split("\n")[0] }),
        );
        if (!v.ok) {
          // the chain says this answer is past its validity: it must not be served again from the cache
          if (v.check === "valid_until") params.cache?.drop(title);
          return { provider: address, outcome: "refused", check: v.check, reason: v.reason };
        }
        if (params.health && !(await params.health(address).catch(() => false))) return { provider: address, outcome: "unhealthy" };
        return { ...v, weight };
      }),
    );
  };
  const expired = (checked: Checked[]) => checked.some((c) => "outcome" in c && c.outcome === "refused" && c.check === "valid_until");

  let checked: Checked[];
  for (let pass = 0; ; pass++) {
    // only an answer the cache was holding can be older than the chain's time says
    const held = pass === 0 && params.cache?.has(title) === true;
    const answer = await (params.cache ? params.cache.resolve(title) : resolve(title, params.resolver));
    if (answer.state !== "live") {
      return { ok: false, reason: "no_answer", detail: answer.state === "refused" ? answer.reason : answer.state, title, attempts };
    }
    checked = await checkAll(answer);
    // A cached answer can be a block interval older than the time the chain now shows, and then it is
    // refused and dropped: the first pass is repeated once, on a fresh read, so the buyer is not
    // refused for what the cache did.
    if (!(held && expired(checked))) break;
  }
  const eligible: (Verified & { weight: number })[] = [];
  for (const result of checked) {
    if ("outcome" in result) attempts.push(result);
    else eligible.push(result);
  }
  if (eligible.length === 0) return { ok: false, reason: "no_candidate", detail: "no routed provider passed the checks", title, attempts };

  const first = params.requestId ? seededPick(eligible, stringToHex(params.requestId)) : undefined;
  const order = first ? [first, ...eligible.filter((c) => c !== first)] : eligible;
  for (const [i, target] of order.entries()) {
    if (i > 0) {
      // an alarm raised while earlier attempts ran still stops the title
      const fresh = await alarms.refresh().then(
        () => titleAlarm(alarms.open(), params.intent)?.reason,
        (error: Error) => `watcher unusable: ${error.message}`,
      );
      if (fresh) return { ok: false, reason: "title_alarm", detail: fresh, title, attempts };
    }
    if (!params.breaker.allow(target.provider)) {
      attempts.push({ provider: target.provider, outcome: "breaker_open" });
      continue;
    }
    try {
      const result = await withTimeout(
        (signal) => params.call({ provider: target.provider, name: target.name, endpoint: target.endpoint }, signal),
        params.timeoutMs ?? 10_000,
      );
      params.breaker.success(target.provider);
      attempts.push({ provider: target.provider, outcome: "ok" });
      return { ok: true, provider: target.provider, name: target.name, title, result, attempts };
    } catch (error) {
      params.breaker.failure(target.provider);
      attempts.push({ provider: target.provider, outcome: "failed", error: (error as Error).message });
    }
  }
  return { ok: false, reason: "all_failed", detail: "every eligible provider failed", title, attempts };
}
