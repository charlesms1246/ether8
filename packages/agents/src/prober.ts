// A prober works in rounds, one per epoch: probe the assigned providers, commit, then reveal.
// Round e probes from just before epoch e-1's commit deadline to just before its own, so the rounds
// leave no gap: there is no time of an epoch at which a provider knows it is not being probed.
// A round's commit and reveal run while the next round is already probing.
// A commitment that is never revealed is slashed, so sends are retried while their window is open.
import { type Address, type Hex } from "viem";
import { MAX_CALLS_PER_EPOCH } from "./call.ts";
import { type Measurement, type Sample, type Shape, arrivals, commitment, lie, summarize } from "./measure.ts";

/**
 * The part of ScoreBook a prober uses. Times are unix seconds. `commit` and `reveal` are called
 * concurrently, so an implementation must hand out transaction nonces safely.
 */
export type ScoreBook = {
  currentEpoch(): Promise<bigint>;
  /** Known before the epoch's probing interval opens. */
  assigned(epoch: bigint): Promise<readonly Address[]>;
  commitDeadline(epoch: bigint): Promise<number>;
  revealDeadline(epoch: bigint): Promise<number>;
  commit(epoch: bigint, provider: Address, commitment: Hex): Promise<void>;
  reveal(epoch: bigint, provider: Address, m: Measurement, salt: Hex): Promise<void>;
};

export type Prober = {
  address: Address;
  scoreBook: ScoreBook;
  /**
   * The endpoint the provider publishes, or null if it publishes no usable one. Throws if that
   * cannot be established, in which case nothing is reported about the provider.
   */
  endpointOf(provider: Address): Promise<string | null>;
  /**
   * Make one probe; `index` is unique within the epoch and selects the payer. Null if the prober
   * itself could not make it, which says nothing about the provider.
   */
  probe(endpoint: string, epoch: bigint, index: number): Promise<Sample | null>;
  shape: Shape;
  callsPerProvider: number;
  timeoutMs: number;
  /**
   * Time left for commit transactions to be mined before their deadline, in seconds. No probe
   * starts later than this plus the timeout before the deadline.
   */
  marginSeconds: number;
  /** Timestamp of the latest block, which is what the contract's windows are judged by. */
  chainTime(): Promise<number>;
  dishonest?: boolean;
  now(): number;
  sleepUntil(time: number): Promise<void>;
  random(): number;
  salt(): Hex;
};

export type Report = {
  provider: Address;
  /** Absent if the provider was skipped. */
  measurement?: Measurement;
  committed: boolean;
  revealed: boolean;
  /** The last failure seen, even if a retry then succeeded. */
  error?: string;
};

const RETRY_SECONDS = 3;
const READ_ATTEMPTS = 3;
// The assignment is refused while the keeper is behind, which can be put right within an interval.
const ASSIGNMENT_RETRY_SECONDS = 6;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Chain time, or the local clock while the RPC cannot be reached. */
const chainNow = (prober: Prober) => prober.chainTime().catch(() => prober.now());

/** A read a round cannot do without: one dropped request should not cost the round. */
async function reread<T>(prober: Prober, read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt === READ_ATTEMPTS) throw error;
      await prober.sleepUntil(prober.now() + RETRY_SECONDS);
    }
  }
}

/** The assignment, asked for as long as there is still time to probe. */
async function assignment(prober: Prober, epoch: bigint, closes: number): Promise<readonly Address[]> {
  for (;;) {
    try {
      return await prober.scoreBook.assigned(epoch);
    } catch (error) {
      if (prober.now() + ASSIGNMENT_RETRY_SECONDS >= closes) throw error;
      await prober.sleepUntil(prober.now() + ASSIGNMENT_RETRY_SECONDS);
    }
  }
}

/** Send all items at once, and the failed ones again, until the chain reaches `deadline`. */
async function sendAll<T extends { report: Report }>(
  prober: Prober,
  items: T[],
  deadline: number,
  send: (item: T) => Promise<void>,
  sent: (report: Report) => void,
) {
  let pending = items;
  while (pending.length > 0 && (await chainNow(prober)) < deadline) {
    const failed: T[] = [];
    await Promise.all(
      pending.map(async (item) => {
        try {
          await send(item);
          sent(item.report);
        } catch (error) {
          item.report.error = message(error);
          failed.push(item);
        }
      }),
    );
    pending = failed;
    if (pending.length > 0) await prober.sleepUntil(prober.now() + RETRY_SECONDS);
  }
}

/** Seconds before a commit deadline at which its round stops starting probes. */
const lead = (prober: Prober) => prober.marginSeconds + prober.timeoutMs / 1000;

/** When round `epoch` starts probing: where the round before it stopped. */
async function opensAt(prober: Prober, epoch: bigint): Promise<number> {
  if (epoch === 0n) return prober.now();
  return (await reread(prober, () => prober.scoreBook.commitDeadline(epoch - 1n))) - lead(prober);
}

export async function runRound(prober: Prober, epoch: bigint): Promise<Report[]> {
  const { scoreBook } = prober;
  // Both deadlines are read before anything is at stake.
  const commitBy = await reread(prober, () => scoreBook.commitDeadline(epoch));
  const revealBy = await reread(prober, () => scoreBook.revealDeadline(epoch));
  // The last probe can time out here and still leave the margin to commit.
  const closes = commitBy - lead(prober);
  const opens = await opensAt(prober, epoch);
  if (closes <= prober.now()) throw new Error(`too late to probe epoch ${epoch}`);
  await prober.sleepUntil(opens);

  const providers = await assignment(prober, epoch, closes);
  if (providers.length === 0) return [];
  // Each probe has its own payer, and there is a fixed number of them per epoch.
  const calls = Math.min(prober.callsPerProvider, Math.floor(MAX_CALLS_PER_EPOCH / providers.length));
  if (calls < 1) throw new Error(`${providers.length} providers are more than one epoch can probe`);
  const start = Math.max(prober.now(), opens);

  const reports: Report[] = providers.map((provider) => ({ provider, committed: false, revealed: false }));
  const measured = await Promise.all(
    reports.map(async (report, p) => {
      let endpoint: string | null;
      try {
        endpoint = await prober.endpointOf(report.provider);
      } catch (error) {
        report.error = message(error);
        return null;
      }
      const times = arrivals(calls, start, closes, prober.random);
      const samples = await Promise.all(
        times.map(async (time, i) => {
          if (!endpoint) return { ok: false, latencyMs: 0 };
          await prober.sleepUntil(time);
          return prober.probe(endpoint, epoch, p * calls + i);
        }),
      );
      const made = samples.filter((sample) => sample !== null);
      if (made.length === 0) {
        report.error = "no probe could be made";
        return null;
      }
      const honest = summarize(made, prober.shape, prober.timeoutMs);
      const measurement = prober.dishonest ? lie(honest) : honest;
      report.measurement = measurement;
      return { report, measurement, salt: prober.salt() };
    }),
  );
  const items = measured.filter((item) => item !== null);
  if (items.length === 0) return reports;

  await sendAll(
    prober,
    items,
    commitBy,
    ({ report, measurement, salt }) =>
      scoreBook.commit(epoch, report.provider, commitment(prober.address, epoch, report.provider, measurement, salt)),
    (report) => (report.committed = true),
  );

  // Reveal as soon as the chain itself is past the commit deadline.
  await prober.sleepUntil(commitBy);
  while ((await chainNow(prober)) <= commitBy) await prober.sleepUntil(prober.now() + 2);
  // Every item is revealed, also those whose commit seemed to fail: it may have been mined.
  await sendAll(
    prober,
    items,
    revealBy,
    ({ report, measurement, salt }) => scoreBook.reveal(epoch, report.provider, measurement, salt),
    (report) => (report.committed = report.revealed = true),
  );
  return reports;
}

/**
 * Run `rounds` successive rounds (forever if omitted), starting with the first one that can still
 * probe. Rounds overlap: one is started when its interval opens, whatever the earlier ones are doing.
 */
export async function runProber(
  prober: Prober,
  onRound: (epoch: bigint, reports: Report[], error?: string) => void,
  rounds = Infinity,
): Promise<void> {
  let epoch = await reread(prober, () => prober.scoreBook.currentEpoch());
  while ((await reread(prober, () => prober.scoreBook.commitDeadline(epoch))) - lead(prober) <= prober.now()) epoch++;
  const running = new Set<Promise<void>>();
  for (let started = 0; started < rounds; started++, epoch++) {
    // If even the repeated read fails, start the round now: it reports its own failure.
    await prober.sleepUntil(await opensAt(prober, epoch).catch(() => prober.now()));
    const e = epoch;
    const round: Promise<void> = runRound(prober, e)
      .then(
        (reports) => onRound(e, reports),
        (error) => onRound(e, [], message(error)),
      )
      .finally(() => running.delete(round));
    running.add(round);
  }
  await Promise.all(running);
}
