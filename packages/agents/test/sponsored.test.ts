// A sale's end, against an auction that applies the real contract's checks to every exit.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Address } from "viem";
import { type Bid, type Checkpoint, type SaleChain, finishSale, lastFullyFilled, outbidBlock, runSales } from "../src/sponsored.ts";

const auction: Address = "0x1111111111111111111111111111111111111111";

/** Checkpoints at blocks 10, 20, 30 (the end): the price rises from 100 to 150 to 200. */
function sale(prices: [bigint, bigint, bigint] = [100n, 150n, 200n], graduated = true) {
  const state = {
    block: 35n,
    end: 30n,
    claim: 31n,
    bids: [] as Bid[],
    checkpoints: new Map<bigint, Checkpoint>([
      [10n, { clearingPrice: prices[0], prev: 0n, next: 20n }],
      [20n, { clearingPrice: prices[1], prev: 10n, next: 30n }],
      [30n, { clearingPrice: prices[2], prev: 20n, next: 0n }],
    ]),
    awarded: 0n,
    swept: false,
    calls: [] as string[],
    pending: false,
  };
  const final = () => state.checkpoints.get(30n)!;
  const chain: SaleChain = {
    block: async () => state.block,
    auction: async () => auction,
    endBlock: async () => state.end,
    claimBlock: async () => state.claim,
    checkpoint: async () => void state.calls.push("checkpoint"),
    graduated: async () => graduated,
    bidCount: async () => BigInt(state.bids.length),
    bid: async (_, id) => ({ ...state.bids[Number(id)] }),
    lastCheckpointed: async () => 30n,
    checkpointAt: async (_, block) => state.checkpoints.get(block) ?? { clearingPrice: 0n, prev: 0n, next: 0n },
    exitBid: async (_, id) => {
      const bid = state.bids[Number(id)];
      // the contract: only a bid strictly above the final price exits here, unless nothing graduated
      if (graduated && bid.maxPrice <= final().clearingPrice) throw new Error("CannotExitBid");
      bid.exitedBlock = state.block;
      bid.tokensFilled = graduated ? 5n : 0n;
      state.calls.push(`exit ${id}`);
    },
    exitPartiallyFilledBid: async (_, id, hint, outbid) => {
      const bid = state.bids[Number(id)];
      const at = state.checkpoints.get(hint);
      // the contract's hint checks
      if (!at || at.clearingPrice >= bid.maxPrice || (state.checkpoints.get(at.next)?.clearingPrice ?? 0n) < bid.maxPrice || hint < bid.startBlock) {
        throw new Error("InvalidLastFullyFilledCheckpointHint");
      }
      // and its rule for the outbid block: none only for a bid the final price merely reached
      if (outbid === 0n) {
        if (final().clearingPrice !== bid.maxPrice) throw new Error("CannotExitBid");
      } else {
        const upper = state.checkpoints.get(outbid);
        const before = upper && state.checkpoints.get(upper.prev);
        if (!upper || !before || upper.clearingPrice <= bid.maxPrice || before.clearingPrice > bid.maxPrice) {
          throw new Error("InvalidOutbidBlockCheckpointHint");
        }
      }
      bid.exitedBlock = state.block;
      bid.tokensFilled = 2n;
      state.calls.push(`partial ${id} ${hint} ${outbid}`);
    },
    claimTokens: async (_, id) => {
      state.bids[Number(id)].tokensFilled = 0n;
      state.calls.push(`claim ${id}`);
    },
    awardedEpoch: async () => state.awarded,
    epoch: async () => 7n,
    award: async () => {
      if (state.pending) throw new Error("ClaimsPending");
      state.awarded = 7n;
      state.calls.push("award");
    },
    swept: async () => state.swept,
    sweep: async () => {
      state.swept = true;
      state.calls.push("sweep");
    },
    syncFeatured: async (intent) => void state.calls.push(`sync ${intent}`),
  };
  const bid = (maxPrice: bigint, startBlock: bigint): Bid => ({ maxPrice, startBlock, exitedBlock: 0n, tokensFilled: 0n });
  return { state, chain, bid };
}

test("the hint is the last checkpoint below the bid's price, found from the end", async () => {
  const { chain } = sale();
  assert.equal(await lastFullyFilled(chain, auction, 200n, 10n), 20n);
  assert.equal(await lastFullyFilled(chain, auction, 150n, 10n), 10n);
  assert.equal(await lastFullyFilled(chain, auction, 100n, 10n), null);
  // never looked for before the bid was made
  assert.equal(await lastFullyFilled(chain, auction, 200n, 25n), null);
});

test("each bid exits the way its price allows, is claimed, then the sale is awarded, swept and synced", async () => {
  const { state, chain, bid } = sale();
  state.bids.push(bid(300n, 10n), bid(200n, 10n), bid(200n, 20n));
  const done = await finishSale(chain, "swap-eth-usd");
  assert.deepEqual(state.calls, [
    "checkpoint", "exit 0", "claim 0", "partial 1 20 0", "claim 1", "partial 2 20 0", "claim 2", "award", "sweep", "sync featured.swap-eth-usd",
  ]);
  assert.deepEqual([done.exited, done.claimed, done.awarded, done.swept, done.synced], [[0n, 1n, 2n], [0n, 1n, 2n], true, true, true]);
  // a second pass has only the idempotent parts left
  state.calls.length = 0;
  const again = await finishSale(chain, "swap-eth-usd");
  assert.deepEqual(state.calls, ["checkpoint", "sync featured.swap-eth-usd"]);
  assert.deepEqual([again.exited, again.claimed, again.awarded, again.swept], [[], [], false, false]);
});

test("nothing is done before the auction ends, and nothing is claimed before claims open", async () => {
  const early = sale();
  early.state.bids.push(early.bid(300n, 10n));
  early.state.block = 29n;
  assert.deepEqual(await finishSale(early.chain, "swap-eth-usd"), { exited: [], claimed: [], awarded: false, swept: false, synced: false });
  assert.deepEqual(early.state.calls, []);

  const waiting = sale();
  waiting.state.bids.push(waiting.bid(300n, 10n));
  waiting.state.block = 30n;
  const done = await finishSale(waiting.chain, "swap-eth-usd");
  assert.deepEqual([done.exited, done.claimed, done.awarded], [[0n], [], false]);
});

test("a sale that did not graduate refunds every bid and is not swept", async () => {
  const { state, chain, bid } = sale([100n, 150n, 200n], false);
  state.bids.push(bid(200n, 10n), bid(300n, 10n));
  const done = await finishSale(chain, "swap-eth-usd");
  assert.deepEqual(state.calls, ["checkpoint", "exit 0", "exit 1", "award", "sync featured.swap-eth-usd"]);
  assert.deepEqual([done.claimed, done.swept], [[], false]);
});

test("claims still pending stop the award, and a bid someone else exited is left alone", async () => {
  const { state, chain, bid } = sale();
  state.bids.push(bid(300n, 10n), { ...bid(300n, 10n), exitedBlock: 33n, tokensFilled: 5n });
  state.pending = true;
  await assert.rejects(finishSale(chain, "swap-eth-usd"), /ClaimsPending/);
  assert.deepEqual(state.calls, ["checkpoint", "exit 0", "claim 0", "claim 1"]);
});

test("sales are passed over until the award is synced; an intent with no sale is done", async () => {
  const { state, chain, bid } = sale();
  state.bids.push(bid(300n, 10n));
  state.block = 30n; // claims open at 31: the first pass can only exit
  const seen: string[] = [];
  const schedule = {
    attempts: 4,
    pause: async () => void (state.block += 1n),
    report: (intent: string, tick: unknown, error?: unknown) => void seen.push(`${intent} ${tick ? "ok" : String(error)}`),
  };
  const none = { ...chain, auction: async (intent: string) => (intent === "x" ? null : auction) };
  assert.equal(await runSales(none, ["x", "swap-eth-usd"], schedule), true);
  assert.deepEqual(seen, ["swap-eth-usd ok", "swap-eth-usd ok"]);
  assert.equal(state.awarded, 7n);

  // claims that never finish use the attempts up
  const stuck = sale();
  stuck.state.bids.push(stuck.bid(300n, 10n));
  stuck.state.pending = true;
  seen.length = 0;
  assert.equal(await runSales(stuck.chain, ["swap-eth-usd"], { ...schedule, attempts: 2, pause: async () => {} }), false);
  assert.equal(seen.length, 2);
  assert.match(seen[1], /ClaimsPending/);
});

test("a bid the price rose past exits with the block it was passed, and one failing bid stops no other", async () => {
  const { state, chain, bid } = sale();
  // prices 100, 150, 200: 120 was passed at block 20, 150 only at the end
  state.bids.push(bid(120n, 10n), bid(150n, 10n), bid(300n, 10n));
  assert.equal(await outbidBlock(chain, auction, 10n, 120n), 20n);
  assert.equal(await outbidBlock(chain, auction, 10n, 150n), 30n);
  await finishSale(chain, "swap-eth-usd");
  assert.deepEqual(state.calls.filter((c) => c.startsWith("partial")), ["partial 0 10 20", "partial 1 10 30"]);

  const broken = sale();
  broken.state.bids.push(broken.bid(120n, 10n), broken.bid(300n, 10n));
  // the first bid cannot be exited whatever is passed
  const exit = broken.chain.exitPartiallyFilledBid;
  broken.chain.exitPartiallyFilledBid = async (a, id, ...rest) => {
    if (id === 0n) throw new Error("boom");
    await exit(a, id, ...rest);
  };
  await assert.rejects(finishSale(broken.chain, "swap-eth-usd"), /boom/);
  // the second was still exited and claimed
  assert.deepEqual(broken.state.calls, ["checkpoint", "exit 1", "claim 1"]);
});
