// The keeper closes each epoch's scores in order, then publishes each intent's ranking and, once
// there is a route hook, has the hook take its snapshot of it. The calls are permissionless and
// refuse to run twice, so a tick can be repeated, or raced by anyone.
import { BaseError, ContractFunctionRevertedError } from "viem";

export type KeeperChain = {
  /** Timestamp of the latest block. */
  now(): Promise<number>;
  currentEpoch(): Promise<bigint>;
  lastClosed(): Promise<bigint>;
  revealDeadline(epoch: bigint): Promise<number>;
  close(epoch: bigint): Promise<void>;
  /** The epoch in which the intent's ranking was last published. */
  publishedEpoch(intent: string): Promise<bigint>;
  publish(intent: string): Promise<void>;
  /** The route hook's snapshot of a published ranking; absent while there is no hook. */
  sync?(intent: string): Promise<void>;
};

export type Tick = {
  closed: bigint[];
  published: string[];
  synced: string[];
  failed: { intent: string; error: string }[];
  /** The chain's epoch once the previous one is closed and every intent is published and synced
   *  for it. */
  done?: bigint;
};

/** The name of the contract error behind a failed call, if that is why it failed. */
export function revertName(error: unknown): string | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
  return revert instanceof ContractFunctionRevertedError ? revert.data?.errorName : undefined;
}

/** Close every epoch that is due, oldest first. */
async function catchUp(chain: KeeperChain, closed: bigint[]) {
  const now = await chain.now();
  let epoch = (await chain.lastClosed()) + 1n;
  while ((await chain.revealDeadline(epoch)) <= now) {
    try {
      await chain.close(epoch);
      closed.push(epoch);
      epoch++;
    } catch (error) {
      const name = revertName(error);
      // the block that fixes the seed is not there yet: next tick
      if (name === "TooEarly") return;
      if (name !== "NotNext") throw error;
      // someone else closed it
      const next = (await chain.lastClosed()) + 1n;
      if (next <= epoch) return;
      epoch = next;
    }
  }
}

export async function tick(chain: KeeperChain, intents: readonly string[]): Promise<Tick> {
  const result: Tick = { closed: [], published: [], synced: [], failed: [] };
  await catchUp(chain, result.closed);
  const current = await chain.currentEpoch();
  // A ranking is made from the previous epoch's scores.
  if ((await chain.lastClosed()) < current - 1n) return result;
  let waiting = false;
  /** Make a call that someone else may have made already. */
  const once = async (call: () => Promise<void>, already: string, done: () => void) => {
    try {
      await call();
      done();
    } catch (error) {
      if (revertName(error) !== already) throw error;
    }
  };
  for (const intent of intents) {
    try {
      if ((await chain.publishedEpoch(intent)) !== current) {
        await once(() => chain.publish(intent), "AlreadyPublished", () => result.published.push(intent));
      }
      if (chain.sync) {
        await once(() => chain.sync!(intent), "AlreadySynced", () => result.synced.push(intent));
      }
    } catch (error) {
      const name = revertName(error);
      // the node that simulated the call has not caught up: next tick
      if (name === "ScoresNotReady" || name === "NotPublished") {
        waiting = true;
        continue;
      }
      result.failed.push({ intent, error: name ?? (error instanceof Error ? error.message : String(error)) });
    }
  }
  if (!waiting && result.failed.length === 0) result.done = current;
  return result;
}

export type Schedule = {
  /** The epoch this run is for. A lagging node may still be in the one before it. */
  epoch: bigint;
  attempts: number;
  /** Wait between attempts. */
  pause(): Promise<void>;
  report(tick: Tick | undefined, error?: unknown): void;
};

/** One scheduled run: tick until the epoch's work is done. False if it never was. */
export async function run(chain: KeeperChain, intents: readonly string[], schedule: Schedule): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await tick(chain, intents);
      schedule.report(result);
      if (result.done !== undefined && result.done >= schedule.epoch) return true;
    } catch (error) {
      schedule.report(undefined, error);
    }
    if (attempt >= schedule.attempts) return false;
    await schedule.pause();
  }
}
