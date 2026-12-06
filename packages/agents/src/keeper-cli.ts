// One keeper run, made to be scheduled once an epoch:  INTENTS=swap-eth-usd npm run keeper
// It closes what is due, publishes every intent, syncs each into ROUTE_HOOK when that is set, and
// exits: 1 if any of that is left undone.
import { setTimeout as delay } from "node:timers/promises";
import { createPublicClient, http, keccak256, parseAbi, toHex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { type KeeperChain, revertName, run } from "./keeper.ts";
import { type SaleChain, runSales } from "./sponsored.ts";
import { contractSender } from "./wallet.ts";

const scoreAbi = parseAbi([
  "function currentEpoch() view returns (uint64)",
  "function EPOCH_SECONDS() view returns (uint32)",
  "function lastClosed() view returns (uint64)",
  "function revealDeadline(uint64 epoch) view returns (uint64)",
  "function close(uint64 epoch)",
  "error NotNext(uint64 expected)",
  "error TooEarly()",
]);
const rankerAbi = parseAbi([
  "function publishedEpoch(bytes32 intent) view returns (uint64)",
  "function close(string intent)",
  "error AlreadyPublished()",
  "error ScoresNotReady()",
  "error NotReserved(bytes name)",
]);

// about one block, and enough of them to outlast a few slow ones
const PAUSE_MS = 12_000;
const ATTEMPTS = 15;

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

// Routine transactions are kept off the key that owns the name.
const key = env("DEPLOYER_PRIVATE_KEY_2").trim();
const account = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`);
const intents = env("INTENTS").split(",");
const scoreBook = env("SCOREBOOK_ADDRESS") as Address;
const ranker = env("ORGANIC_RANKER_ADDRESS") as Address;
const routeHook = process.env.ROUTE_HOOK as Address | undefined;
const hookAbi = parseAbi([
  "function sync(string intent)",
  "error AlreadySynced()",
  "error NotPublished()",
  "error UnknownIntent()",
  "error NoRule()",
]);
// Sponsored sales: the market, and the intents sold through it. Opening one is the owner's.
const market = process.env.SPONSORED_MARKET as Address | undefined;
const saleIntents = (process.env.SPONSORED_INTENTS ?? "").split(",").filter(Boolean);
const marketAbi = parseAbi([
  "function sales(bytes32 intent, uint64 epoch) view returns (address auction, address units)",
  "function awardedEpoch(bytes32 intent) view returns (uint64)",
  "function award(string intent)",
  "function sweep(string intent, uint64 epoch)",
]);
const auctionAbi = parseAbi([
  "function endBlock() view returns (uint64)",
  "function claimBlock() view returns (uint64)",
  "function checkpoint() returns ((uint256 clearingPrice, uint256 currencyRaisedAtClearingPriceQ96X7, uint256 cumulativeMpsPerPrice, uint24 cumulativeMps, uint64 prev, uint64 next))",
  "function isGraduated() view returns (bool)",
  "function nextBidId() view returns (uint256)",
  "function bids(uint256 bidId) view returns ((uint64 startBlock, uint24 startCumulativeMps, uint64 exitedBlock, uint256 maxPrice, address owner, uint256 amountQ96, uint256 tokensFilled))",
  "function lastCheckpointedBlock() view returns (uint64)",
  "function checkpoints(uint64 blockNumber) view returns ((uint256 clearingPrice, uint256 currencyRaisedAtClearingPriceQ96X7, uint256 cumulativeMpsPerPrice, uint24 cumulativeMps, uint64 prev, uint64 next))",
  "function exitBid(uint256 bidId)",
  "function exitPartiallyFilledBid(uint256 bidId, uint64 lastFullyFilledCheckpointBlock, uint64 outbidBlock)",
  "function claimTokens(uint256 bidId)",
  "function sweepCurrencyBlock() view returns (uint256)",
]);
const transport = http(env("SEPOLIA_RPC_URL"));
const client = createPublicClient({ chain: sepolia, transport, ccipRead: false });
const send = contractSender(client, transport, sepolia, account);

const score = { address: scoreBook, abi: scoreAbi } as const;
const chain: KeeperChain = {
  now: () => client.getBlock().then((block) => Number(block.timestamp)),
  currentEpoch: () => client.readContract({ ...score, functionName: "currentEpoch" }),
  lastClosed: () => client.readContract({ ...score, functionName: "lastClosed" }),
  revealDeadline: (epoch) =>
    client.readContract({ ...score, functionName: "revealDeadline", args: [epoch] }).then(Number),
  close: async (epoch) => {
    await send({ ...score, functionName: "close", args: [epoch] });
  },
  publishedEpoch: (intent) =>
    client.readContract({
      address: ranker,
      abi: rankerAbi,
      functionName: "publishedEpoch",
      args: [keccak256(toHex(intent))],
    }),
  publish: async (intent) => {
    await send({ address: ranker, abi: rankerAbi, functionName: "close", args: [intent] });
  },
  sync: routeHook
    ? async (intent) => {
        await send({ address: routeHook, abi: hookAbi, functionName: "sync", args: [intent] });
      }
    : undefined,
};

function saleChain(market: Address): SaleChain {
  const read = <T>(address: Address, name: string, args: readonly unknown[] = []): Promise<T> =>
    client.readContract({ address, abi: auctionAbi, functionName: name, args } as never) as Promise<T>;
  const write = async (address: Address, name: string, args: readonly unknown[] = []) => {
    await send({ address, abi: auctionAbi, functionName: name, args } as never);
  };
  const marketWrite = async (name: string, args: readonly unknown[]) => {
    await send({ address: market, abi: marketAbi, functionName: name, args } as never);
  };
  return {
    block: () => client.getBlockNumber({ cacheTime: 0 }),
    auction: async (intent) => {
      const epoch = await client.readContract({ ...score, functionName: "currentEpoch" });
      const [found] = await client.readContract({ address: market, abi: marketAbi, functionName: "sales", args: [keccak256(toHex(intent)), epoch] });
      return /^0x0*$/.test(found) ? null : found;
    },
    endBlock: (auction) => read(auction, "endBlock"),
    claimBlock: (auction) => read(auction, "claimBlock"),
    checkpoint: (auction) => write(auction, "checkpoint"),
    graduated: (auction) => read(auction, "isGraduated"),
    bidCount: (auction) => read(auction, "nextBidId"),
    bid: (auction, id) => read(auction, "bids", [id]),
    lastCheckpointed: (auction) => read(auction, "lastCheckpointedBlock"),
    checkpointAt: (auction, block) => read(auction, "checkpoints", [block]),
    exitBid: (auction, id) => write(auction, "exitBid", [id]),
    exitPartiallyFilledBid: (auction, id, hint, outbid) => write(auction, "exitPartiallyFilledBid", [id, hint, outbid]),
    claimTokens: (auction, id) => write(auction, "claimTokens", [id]),
    awardedEpoch: (intent) =>
      client.readContract({ address: market, abi: marketAbi, functionName: "awardedEpoch", args: [keccak256(toHex(intent))] }),
    epoch: () => client.readContract({ ...score, functionName: "currentEpoch" }),
    award: (intent) => marketWrite("award", [intent]),
    swept: async (auction) => (await read<bigint>(auction, "sweepCurrencyBlock")) !== 0n,
    sweep: (intent, epoch) => marketWrite("sweep", [intent, epoch]),
    syncFeatured: async (pool) => {
      if (!routeHook) return;
      try {
        await send({ address: routeHook, abi: hookAbi, functionName: "sync", args: [pool] });
      } catch (error) {
        if (revertName(error) !== "AlreadySynced") throw error;
      }
    },
  };
}

// by this machine's clock, so that a run started on the boundary does not settle for the old epoch
const epochSeconds = await client.readContract({ ...score, functionName: "EPOCH_SECONDS" });
const epoch = BigInt(Math.floor(Date.now() / 1000 / epochSeconds));

console.log(`keeper ${account.address}: epoch ${epoch}, ${intents.join(", ")}`);
const done = await run(chain, intents, {
  epoch,
  attempts: ATTEMPTS,
  pause: () => delay(PAUSE_MS),
  report: (result, error) => {
    if (!result) return console.error(error instanceof Error ? error.message : error);
    for (const closed of result.closed) console.log(`closed ${closed}`);
    for (const intent of result.published) console.log(`published ${intent}`);
    for (const intent of result.synced) console.log(`synced ${intent}`);
    for (const { intent, error } of result.failed) console.error(`${intent}: ${error}`);
  },
});
if (!done) {
  console.error(`epoch ${epoch} left undone`);
  process.exitCode = 1;
}
if (market && saleIntents.length > 0) {
  const sold = await runSales(saleChain(market), saleIntents, {
    attempts: ATTEMPTS,
    pause: () => delay(PAUSE_MS),
    report: (intent, tick, error) => {
      if (tick) console.log(`sale ${intent}: exited ${tick.exited.length}, claimed ${tick.claimed.length}${tick.awarded ? ", awarded" : ""}${tick.swept ? ", swept" : ""}${tick.synced ? ", synced" : ""}`);
      else console.error(`sale ${intent}: ${revertName(error) ?? (error instanceof Error ? error.message.split("\n")[0] : error)}`);
    },
  });
  if (!sold) {
    console.error("a sponsored sale was left unfinished");
    process.exitCode = 1;
  }
}
