// The buyer's view of the integrity watcher: it polls the watcher's feed and folds it into the set
// of open alarms. It fails closed: a feed it cannot read, a watcher that lags the head the buyer
// reads itself, a log that went back, or a restarted watcher that has not caught up with where the
// last one stopped all make `refresh` throw, and the buyer routes nothing.
import type { Address } from "viem";

export type FeedAlarm = {
  kind: string;
  seq: number;
  id: string;
  block: number;
  address: Address;
  slot: string | null;
  tx: string | null;
  reason: string;
  blocking: boolean;
  role?: string;
  intent?: string;
  provider?: Address;
  label?: string;
};
type FeedAck = { kind: "ack"; seq: number; ids: string[] };
export type WatcherStatus = {
  instanceId: string;
  resumedFrom: number | null;
  lastProcessedBlock: number | null;
  lastProcessedAt: number | null;
};
export type Coverage = { providers: { address: Address; label: string; resolver: Address }[]; intents: string[] };

/** What the buyer needs to know about integrity. */
export interface AlarmView {
  /** Reads what is new. Throws if the feed cannot be read or cannot be trusted to be current. */
  refresh(): Promise<void>;
  open(): FeedAlarm[];
  /** Whether the watcher watches this provider's name. */
  covers(provider: Address): boolean;
  /** Whether the watcher watches this intent's titles. */
  coversIntent(intent: string): boolean;
  /** Called with the provider whose consents must be checked again. */
  onInvalidate(listener: (provider: Address) => void): void;
  /** Called with each blocking alarm as it is read, even if an ack for it comes in the same read. */
  onRaised(listener: (alarm: FeedAlarm) => void): void;
}

/** Roles whose change can redirect every title of the tree. */
const TREE_ROLES = new Set([
  "root-registry",
  "provider-registry",
  "title-resolver",
  "alias-manager",
  "title-awarder",
  "search-resolver",
  "eth-anchor",
]);

/** The open alarm that stops all routing for `intent`'s titles, if any. */
export function titleAlarm(alarms: readonly FeedAlarm[], intent: string): FeedAlarm | undefined {
  return alarms.find((a) => (a.role !== undefined && TREE_ROLES.has(a.role)) || (a.role === "title-registry" && a.intent === intent));
}

/** The open alarm on a provider's own records, if any. */
export function providerAlarm(alarms: readonly FeedAlarm[], provider: Address, resolver?: Address): FeedAlarm | undefined {
  const p = provider.toLowerCase();
  const r = resolver?.toLowerCase();
  return alarms.find(
    (a) => a.role === "provider-resolver" && (a.provider?.toLowerCase() === p || (r !== undefined && a.address.toLowerCase() === r)),
  );
}

export class StaleWatcher extends Error {}

export type FeedOptions = {
  /** The head as the buyer reads it, from its own node. */
  head: () => Promise<bigint>;
  /** How many blocks the watcher may be behind that head. Default 5. */
  maxLag?: number;
  timeoutMs?: number;
};

/** Polls `GET <url>/alarms?since=<seq>`. */
export class AlarmFeed implements AlarmView {
  private readonly url: string;
  private readonly options: FeedOptions;
  private seq = 0;
  private instance?: { id: string; lastProcessed: number };
  private coverage: Coverage = { providers: [], intents: [] };
  private readonly alarms = new Map<string, FeedAlarm>();
  private readonly acked = new Set<string>();
  private readonly listeners: ((provider: Address) => void)[] = [];
  private readonly raised: ((alarm: FeedAlarm) => void)[] = [];

  constructor(url: string, options: FeedOptions) {
    this.url = url.replace(/\/$/, "");
    this.options = options;
  }

  onInvalidate(listener: (provider: Address) => void) {
    this.listeners.push(listener);
  }

  onRaised(listener: (alarm: FeedAlarm) => void) {
    this.raised.push(listener);
  }

  async refresh() {
    const [response, head] = await Promise.all([
      fetch(`${this.url}/alarms?since=${this.seq}`, { signal: AbortSignal.timeout(this.options.timeoutMs ?? 5_000) }),
      this.options.head(),
    ]);
    if (!response.ok) throw new Error(`alarm feed: HTTP ${response.status}`);
    const body = (await response.json()) as {
      events: (FeedAlarm | FeedAck)[];
      next: number;
      status: WatcherStatus;
      coverage: Coverage;
    };
    const { status } = body;
    // a shorter log is not the one this buyer folded: it may have lost open alarms
    if (body.next < this.seq) throw new StaleWatcher(`alarm log went back from ${this.seq} to ${body.next}`);
    if (status?.lastProcessedBlock == null || status.resumedFrom == null) throw new StaleWatcher("the watcher has processed no block");
    const lag = Number(head) - status.lastProcessedBlock;
    if (lag > (this.options.maxLag ?? 5)) throw new StaleWatcher(`the watcher is ${lag} blocks behind the head`);
    if (this.instance && this.instance.id !== status.instanceId) {
      // a restarted watcher must have resumed without a gap and caught up with the last one
      const { lastProcessed } = this.instance;
      if (status.resumedFrom > lastProcessed + 1 || status.lastProcessedBlock < lastProcessed) {
        throw new StaleWatcher(`a new watcher instance has not covered blocks up to ${lastProcessed}`);
      }
    }

    for (const event of body.events) {
      if (event.kind === "ack") {
        for (const id of (event as FeedAck).ids) this.acked.add(id);
      } else if (event.kind === "consent_invalidated") {
        const provider = (event as FeedAlarm).provider;
        if (provider) for (const listener of this.listeners) listener(provider);
      } else {
        this.alarms.set((event as FeedAlarm).id, event as FeedAlarm);
        if ((event as FeedAlarm).blocking) for (const listener of this.raised) listener(event as FeedAlarm);
      }
    }
    this.seq = body.next;
    this.coverage = body.coverage ?? { providers: [], intents: [] };
    this.instance = { id: status.instanceId, lastProcessed: status.lastProcessedBlock };
  }

  open(): FeedAlarm[] {
    return [...this.alarms.values()].filter((a) => a.blocking && !this.acked.has(a.id));
  }

  covers(provider: Address): boolean {
    return this.coverage.providers.some((p) => p.address.toLowerCase() === provider.toLowerCase());
  }

  coversIntent(intent: string): boolean {
    return this.coverage.intents.includes(intent);
  }
}
