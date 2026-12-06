// The hints the auction asks for when a bid that was only partly filled is exited, found from its
// checkpoints. This is `lastFullyFilled` and `outbidBlock` of `packages/agents/src/sponsored.ts`,
// kept here because the connector is deployed without the agents package (the site uploads only the
// packages it builds from). `packages/agents/test/connector-agreement.test.ts` runs both on the
// same checkpoint chains, so the two cannot drift apart.
import type { Address } from "viem";

export type Checkpoint = { clearingPrice: bigint; prev: bigint; next: bigint };
export type CheckpointReader = {
  lastCheckpointed(auction: Address): Promise<bigint>;
  checkpointAt(auction: Address, block: bigint): Promise<Checkpoint>;
};

/**
 * The block of the last checkpoint at which a bid of `maxPrice` is still fully filled: the last
 * whose clearing price is below it, found backwards from the end through each checkpoint's
 * predecessor. Null if there is none.
 */
export async function lastFullyFilled(chain: CheckpointReader, auction: Address, maxPrice: bigint, startBlock: bigint): Promise<bigint | null> {
  let block = await chain.lastCheckpointed(auction);
  while (block >= startBlock && block !== 0n) {
    const checkpoint = await chain.checkpointAt(auction, block);
    if (checkpoint.clearingPrice < maxPrice) return block;
    block = checkpoint.prev;
  }
  return null;
}

/**
 * For a bid that the clearing price rose past before the end, the first checkpoint after `hint`
 * at which the price is above its own. A bid the final price only reached has none, and the
 * auction wants 0 for it.
 */
export async function outbidBlock(chain: CheckpointReader, auction: Address, hint: bigint, maxPrice: bigint): Promise<bigint> {
  let block = (await chain.checkpointAt(auction, hint)).next;
  while (block !== 0n) {
    const checkpoint = await chain.checkpointAt(auction, block);
    if (checkpoint.clearingPrice > maxPrice) return block;
    block = checkpoint.next;
  }
  throw new Error("no checkpoint after the hint is above the bid's price");
}
