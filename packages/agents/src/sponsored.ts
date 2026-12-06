// The keeper's part of a sponsored sale, once its auction is over: bring every bid to its end
// (exit it, then claim its units), then write the award, collect the proceeds and have the hook
// take its snapshot of `featured.<intent>`. Every call is permissionless and refuses to run twice,
// so a tick can be repeated, or raced. Opening a sale is the owner's, and is not here.
import type { Address } from "viem";

export type Bid = { maxPrice: bigint; startBlock: bigint; exitedBlock: bigint; tokensFilled: bigint };
export type Checkpoint = { clearingPrice: bigint; prev: bigint; next: bigint };

export type SaleChain = {
  /** The latest block. */
  block(): Promise<bigint>;
  /** The auction of the intent's sale for the current epoch, if one was opened. */
  auction(intent: string): Promise<Address | null>;
  endBlock(auction: Address): Promise<bigint>;
  claimBlock(auction: Address): Promise<bigint>;
  /** Checkpoint the auction up to its end: it must be, before anything is exited. */
  checkpoint(auction: Address): Promise<void>;
  graduated(auction: Address): Promise<boolean>;
  bidCount(auction: Address): Promise<bigint>;
  bid(auction: Address, id: bigint): Promise<Bid>;
  lastCheckpointed(auction: Address): Promise<bigint>;
  checkpointAt(auction: Address, block: bigint): Promise<Checkpoint>;
  exitBid(auction: Address, id: bigint): Promise<void>;
  exitPartiallyFilledBid(auction: Address, id: bigint, lastFullyFilled: bigint, outbid: bigint): Promise<void>;
  claimTokens(auction: Address, id: bigint): Promise<void>;
  /** The epoch in which `featured.<intent>` was last awarded. */
  awardedEpoch(intent: string): Promise<bigint>;
  epoch(): Promise<bigint>;
  award(intent: string): Promise<void>;
  /** Whether the auction's proceeds were already collected. */
  swept(auction: Address): Promise<boolean>;
  sweep(intent: string, epoch: bigint): Promise<void>;
  syncFeatured(intent: string): Promise<void>;
};

export type SaleTick = { exited: bigint[]; claimed: bigint[]; awarded: boolean; swept: boolean; synced: boolean };

/**
 * The block of the last checkpoint at which a bid of `maxPrice` is still fully filled: the last
 * whose clearing price is below it, found backwards from the end through each checkpoint's
 * predecessor. The bid is partly filled at the next one. Null if there is none, which a bid never
 * has (it cannot start below the clearing price of its own block).
 */
export async function lastFullyFilled(
  chain: SaleChain,
  auction: Address,
  maxPrice: bigint,
  startBlock: bigint,
): Promise<bigint | null> {
  let block = await chain.lastCheckpointed(auction);
  // a bid cannot have been at risk before it was made, so a search that passes its start has failed
  while (block >= startBlock && block !== 0n) {
    const checkpoint = await chain.checkpointAt(auction, block);
    if (checkpoint.clearingPrice < maxPrice) return block;
    block = checkpoint.prev;
  }
  return null;
}

/**
 * For a bid that the clearing price rose past before the end, the first checkpoint after `hint`
 * at which the price is above its own: that is where it was outbid. A bid the final price only
 * reached (not passed) has none, and the auction wants 0 for it.
 */
export async function outbidBlock(chain: SaleChain, auction: Address, hint: bigint, maxPrice: bigint): Promise<bigint> {
  let block = (await chain.checkpointAt(auction, hint)).next;
  while (block !== 0n) {
    const checkpoint = await chain.checkpointAt(auction, block);
    if (checkpoint.clearingPrice > maxPrice) return block;
    block = checkpoint.next;
  }
  throw new Error("no checkpoint after the hint is above the bid's price");
}

/** One pass over a sale whose auction is over. Nothing happens before it is. */
export async function finishSale(chain: SaleChain, intent: string): Promise<SaleTick> {
  const done: SaleTick = { exited: [], claimed: [], awarded: false, swept: false, synced: false };
  const auction = await chain.auction(intent);
  if (!auction) return done;
  const block = await chain.block();
  if (block < (await chain.endBlock(auction))) return done;

  await chain.checkpoint(auction);
  const graduated = await chain.graduated(auction);
  const final = await chain.checkpointAt(auction, await chain.lastCheckpointed(auction));
  const count = await chain.bidCount(auction);
  const claims = block >= (await chain.claimBlock(auction));

  const finishBid = async (id: bigint) => {
    let bid = await chain.bid(auction, id);
    if (bid.exitedBlock === 0n) {
      // a bid above the final clearing price is filled in full, one at it only in part, one the
      // price rose past before the end in part up to the block it was passed, and without
      // graduation every bid is refunded in full by the first kind of exit
      if (!graduated || bid.maxPrice > final.clearingPrice) {
        await chain.exitBid(auction, id);
      } else {
        const hint = await lastFullyFilled(chain, auction, bid.maxPrice, bid.startBlock);
        if (hint === null) throw new Error(`bid ${id} has no last fully filled checkpoint`);
        const outbid = final.clearingPrice === bid.maxPrice ? 0n : await outbidBlock(chain, auction, hint, bid.maxPrice);
        await chain.exitPartiallyFilledBid(auction, id, hint, outbid);
      }
      done.exited.push(id);
      bid = await chain.bid(auction, id);
    }
    if (graduated && claims && bid.exitedBlock !== 0n && bid.tokensFilled !== 0n) {
      await chain.claimTokens(auction, id);
      done.claimed.push(id);
    }
  };
  // one bid that cannot be brought to its end must not keep the others from it
  const failures: unknown[] = [];
  for (let id = 0n; id < count; id++) {
    try {
      await finishBid(id);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
  if (!claims) return done;

  const epoch = await chain.epoch();
  if ((await chain.awardedEpoch(intent)) !== epoch) {
    await chain.award(intent);
    done.awarded = true;
  }
  if (graduated && !(await chain.swept(auction))) {
    await chain.sweep(intent, epoch);
    done.swept = true;
  }
  await chain.syncFeatured(`featured.${intent}`);
  done.synced = true;
  return done;
}

export type SaleSchedule = {
  attempts: number;
  pause(): Promise<void>;
  report(intent: string, tick: SaleTick | undefined, error?: unknown): void;
};

/**
 * Passes over each intent's sale, until its award is written and synced or the attempts are used:
 * claims open some blocks after the end, and the title is only written while its epoch lasts.
 * An intent with no sale this epoch is done. Returns whether every intent was.
 */
export async function runSales(chain: SaleChain, intents: readonly string[], schedule: SaleSchedule): Promise<boolean> {
  const left = new Set(intents);
  for (let attempt = 1; left.size > 0; attempt++) {
    for (const intent of [...left]) {
      try {
        if (!(await chain.auction(intent))) {
          left.delete(intent);
          continue;
        }
        const tick = await finishSale(chain, intent);
        schedule.report(intent, tick);
        if (tick.synced) left.delete(intent);
      } catch (error) {
        schedule.report(intent, undefined, error);
      }
    }
    if (left.size === 0 || attempt >= schedule.attempts) break;
    await schedule.pause();
  }
  return left.size === 0;
}
