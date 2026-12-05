// The seed service: what an exact amount of ETH buys in USDC, read live from Uniswap v4.
import { type Address, type PublicClient, parseAbi, zeroAddress } from "viem";

const abi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }",
  "function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)",
]);

// The standard hookless fee tiers; whichever pays most is the quote.
const TIERS = [
  [100, 1],
  [500, 10],
  [3000, 60],
  [10000, 200],
] as const;

export const MAX_AMOUNT_IN = 10n ** 18n;

export type Quote = {
  tokenIn: "ETH";
  tokenOut: Address;
  amountInWei: string;
  amountOut: string;
  poolFee: number;
  blockNumber: string;
};

export function quoter(client: PublicClient, quoterAddress: Address, usdc: Address) {
  return async function quote(amountIn: bigint): Promise<Quote> {
    const blockNumber = await client.getBlockNumber();
    const results = await Promise.allSettled(
      TIERS.map(async ([fee, tickSpacing]) => {
        const { result } = await client.simulateContract({
          address: quoterAddress,
          abi,
          functionName: "quoteExactInputSingle",
          args: [
            {
              poolKey: { currency0: zeroAddress, currency1: usdc, fee, tickSpacing, hooks: zeroAddress },
              zeroForOne: true,
              exactAmount: amountIn,
              hookData: "0x",
            },
          ],
          blockNumber,
        });
        return { fee, amountOut: result[0] };
      }),
    );
    // A tier with no pool reverts; none answering means there is no quote.
    const quotes = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
    if (quotes.length === 0) throw new Error("no pool can quote this amount");
    const best = quotes.reduce((a, b) => (b.amountOut > a.amountOut ? b : a));
    return {
      tokenIn: "ETH",
      tokenOut: usdc,
      amountInWei: String(amountIn),
      amountOut: String(best.amountOut),
      poolFee: best.fee,
      blockNumber: String(blockNumber),
    };
  };
}
