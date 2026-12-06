// The seed service: what an exact amount of ETH buys in USDC, read live from Uniswap v4.
import { type Address, type ContractFunctionParameters, type PublicClient, parseAbi, zeroAddress } from "viem";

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

const multicallAbi = parseAbi(["function getBlockNumber() view returns (uint256)"]);

/** Every tier was asked and none could answer. */
export class NoQuote extends Error {
  constructor() {
    super("no pool can quote this amount");
  }
}

export function quoter(client: PublicClient, quoterAddress: Address, usdc: Address) {
  const multicall = client.chain!.contracts!.multicall3!.address;
    /** As of `blockNumber`, or the latest block. */
  return async function quote(amountIn: bigint, blockNumber?: bigint): Promise<Quote> {
    const contracts: ContractFunctionParameters[] = [
      { address: multicall, abi: multicallAbi, functionName: "getBlockNumber" },
      ...TIERS.map(([fee, tickSpacing]) => ({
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
      })),
    ];
    // One round trip for the block and every tier. A batch size of 0 turns splitting off.
    const [block, ...results] = await client.multicall({ contracts, batchSize: 0, blockNumber });
    if (block.status !== "success") throw new Error("no block number");
    // A tier with no pool reverts; none answering means there is no quote.
    const quotes = TIERS.flatMap(([fee], i) => {
      const result = results[i];
      return result.status === "success" ? [{ fee, amountOut: (result.result as readonly bigint[])[0] }] : [];
    });
    if (quotes.length === 0) throw new NoQuote();
    const best = quotes.reduce((a, b) => (b.amountOut > a.amountOut ? b : a));
    return {
      tokenIn: "ETH",
      tokenOut: usdc,
      amountInWei: String(amountIn),
      amountOut: String(best.amountOut),
      poolFee: best.fee,
      blockNumber: String(block.result),
    };
  };
}
