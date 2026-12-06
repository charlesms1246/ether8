// The connector keeps its own copy of the auction's exit hints (it is deployed without this package).
// This runs both on the same checkpoint chains, so that they cannot drift apart.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Address } from "viem";
import * as connector from "../../connector/src/hints.ts";
import * as agents from "../src/sponsored.ts";

const AUCTION: Address = "0x00000000000000000000000000000000000000b1";

/** A chain of checkpoints at blocks 100, 110, … whose clearing prices never fall, linked both ways. */
function chain(prices: bigint[]) {
  const blocks = prices.map((_, i) => BigInt(100 + i * 10));
  const at = new Map(blocks.map((b, i) => [b, { clearingPrice: prices[i], prev: i === 0 ? 0n : blocks[i - 1], next: i === prices.length - 1 ? 0n : blocks[i + 1] }]));
  return {
    last: blocks[blocks.length - 1],
    reader: { lastCheckpointed: async () => blocks[blocks.length - 1], checkpointAt: async (_a: Address, b: bigint) => at.get(b) ?? { clearingPrice: 0n, prev: 0n, next: 0n } },
  };
}

const outcome = async <T>(run: () => Promise<T>) => run().then((value) => ({ value }), (error: Error) => ({ error: error.message }));

test("both copies find the same hints on 400 checkpoint chains and bids", async () => {
  let seed = 12345;
  const next = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
  for (let i = 0; i < 400; i++) {
    const length = 1 + next(8);
    let price = BigInt(1 + next(5));
    const prices = Array.from({ length }, () => (price += BigInt(next(4))));
    const { reader } = chain(prices);
    const maxPrice = BigInt(next(Number(price) + 3));
    const start = BigInt(90 + next(80));
    const sale = reader as unknown as agents.SaleChain;

    const a = await outcome(() => agents.lastFullyFilled(sale, AUCTION, maxPrice, start));
    const c = await outcome(() => connector.lastFullyFilled(reader, AUCTION, maxPrice, start));
    assert.deepEqual(c, a, `lastFullyFilled, chain ${prices}, bid ${maxPrice} from ${start}`);
    if ("value" in a && a.value !== null) {
      const ao = await outcome(() => agents.outbidBlock(sale, AUCTION, a.value as bigint, maxPrice));
      const co = await outcome(() => connector.outbidBlock(reader, AUCTION, a.value as bigint, maxPrice));
      assert.deepEqual(co, ao, `outbidBlock, chain ${prices}, bid ${maxPrice}`);
    }
  }
});
