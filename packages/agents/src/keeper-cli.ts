// One keeper run, made to be scheduled once an epoch:  INTENTS=swap-eth-usd npm run keeper
// It closes what is due, publishes every intent, syncs each into ROUTE_HOOK when that is set, and
// exits: 1 if any of that is left undone.
import { setTimeout as delay } from "node:timers/promises";
import { createPublicClient, http, keccak256, parseAbi, toHex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { type KeeperChain, run } from "./keeper.ts";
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
