// A resolve cache for a buyer that asks for the same title often. A live answer is kept until its
// `validUntil` and dropped as soon as the integrity watcher raises an alarm that reaches it, so a
// hit is as good as a read: the answer is never used at or after `validUntil`, and not after an alarm
// on its title, on the tree or on one of its providers. Only live answers are kept: any other state
// is read again, and so is an error.
//
// Age is counted in chain time: the answer carries the time of the block it was read at, and the
// cache adds the monotonic time since, so a wall clock that runs behind the chain's, or is stepped,
// cannot keep an answer past `validUntil`. A buyer that finds an answer expired anyway (the check
// against a block's time, in `verifyProvider`) calls `drop`.
//
// The cache never reads the feed itself. A buyer that routes refreshes the feed before it resolves
// (`route` does), and the alarms read there evict here through `onRaised`.
import { type AlarmView, type FeedAlarm, providerAlarm, titleAlarm } from "./alarms.ts";
import { type Answer, type Config, resolve } from "./resolve.ts";

type Live = Extract<Answer, { state: "live" }>;

export type CacheOptions = {
  /** Without it, nothing evicts an answer before `validUntil`. */
  alarms?: AlarmView;
  /** Milliseconds, monotonic. Default `performance.now`. */
  clock?: () => number;
  /** An answer is dropped this long before `validUntil`, for a node that served a block a little old. Default 5 s. */
  marginSeconds?: bigint;
  /** The most answers kept; the oldest goes first. Default 256. */
  capacity?: number;
  /** The read behind the cache. Default `resolve`. */
  read?: (query: string, config: Config) => Promise<Answer>;
};

/** Whether `alarm` reaches the answer: its title, the tree, or a provider the answer routes to. */
function reaches(alarm: FeedAlarm, answer: Live): boolean {
  if (titleAlarm([alarm], answer.intent)) return true;
  if (answer.providers.some(({ address }) => providerAlarm([alarm], address))) return true;
  // an alarm on a provider's records that names no provider cannot be told from these
  return alarm.role === "provider-resolver" && !alarm.provider;
}

export class ResolveCache {
  private readonly config: Config;
  private readonly options: CacheOptions;
  private readonly entries = new Map<string, { answer: Live; seenAt: number }>();
  private readonly reading = new Map<string, Promise<Answer>>();
  /** Counts evictions, so that a read begun before one is not kept after it. */
  private generation = 0;

  constructor(config: Config, options: CacheOptions = {}) {
    this.config = config;
    this.options = options;
    options.alarms?.onRaised((alarm) => this.evict(alarm));
  }

  private clock(): number {
    return (this.options.clock ?? (() => performance.now()))();
  }

  private evict(alarm: FeedAlarm) {
    this.generation++;
    for (const [query, { answer }] of this.entries) if (reaches(alarm, answer)) this.entries.delete(query);
  }

  /**
   * Whether `answer`, seen at `seenAt`, may still be used: by chain time (the block it was read at,
   * plus the time since) not within the margin of its validity, and not under an alarm already open.
   */
  private usable(answer: Live, seenAt: number): boolean {
    const age = BigInt(Math.max(0, Math.ceil((this.clock() - seenAt) / 1000)));
    if (answer.readAt + age + (this.options.marginSeconds ?? 5n) >= answer.validUntil) return false;
    return !this.options.alarms?.open().some((alarm) => reaches(alarm, answer));
  }

  async resolve(query: string): Promise<Answer> {
    const kept = this.entries.get(query);
    if (kept) {
      if (this.usable(kept.answer, kept.seenAt)) return kept.answer;
      this.entries.delete(query);
    }
    const pending = this.reading.get(query);
    if (pending) return pending;

    const generation = this.generation;
    const seenAt = this.clock();
    const read = (this.options.read ?? resolve)(query, this.config)
      .then((answer) => {
        if (answer.state === "live" && generation === this.generation && this.usable(answer, seenAt)) {
          this.entries.delete(query);
          this.entries.set(query, { answer, seenAt });
          const oldest = this.entries.keys().next().value;
          if (this.entries.size > (this.options.capacity ?? 256) && oldest !== undefined) this.entries.delete(oldest);
        }
        return answer;
      })
      .finally(() => this.reading.delete(query));
    this.reading.set(query, read);
    return read;
  }

  /** Whether an answer for `query` is kept, usable or not. */
  has(query: string): boolean {
    return this.entries.has(query);
  }

  /** Forgets one query: its answer was found expired, or wrong, by a check made after the read. */
  drop(query: string) {
    this.generation++;
    this.entries.delete(query);
  }

  clear() {
    this.generation++;
    this.entries.clear();
  }
}
