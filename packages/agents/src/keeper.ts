// The keeper closes each epoch's scores in order, then publishes each intent's ranking. Both calls
// are permissionless and refuse to run twice, so a tick can be repeated, or raced by anyone.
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
};

export type Tick = { closed: bigint[]; published: string[]; failed: { intent: string; error: string }[] };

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

/** Alive while something has succeeded within `staleMs`; a hang and repeated failure both end that. */
export function liveness(now: () => number, staleMs: number) {
  let last = now();
  return {
    beat: () => void (last = now()),
    alive: () => now() - last < staleMs,
  };
}

export async function tick(chain: KeeperChain, intents: readonly string[]): Promise<Tick> {
  const result: Tick = { closed: [], published: [], failed: [] };
  await catchUp(chain, result.closed);
  const current = await chain.currentEpoch();
  // A ranking is made from the previous epoch's scores.
  if ((await chain.lastClosed()) < current - 1n) return result;
  for (const intent of intents) {
    try {
      if ((await chain.publishedEpoch(intent)) === current) continue;
      await chain.publish(intent);
      result.published.push(intent);
    } catch (error) {
      const name = revertName(error);
      if (name === "AlreadyPublished" || name === "ScoresNotReady") continue;
      result.failed.push({ intent, error: name ?? (error instanceof Error ? error.message : String(error)) });
    }
  }
  return result;
}
