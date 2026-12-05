// Run the keeper:  INTENTS=swap-eth-usd npm run keeper
// With PORT set it also answers /health, as a hosted service must: 503 once nothing has succeeded
// for a while.
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { createPublicClient, http, keccak256, parseAbi, toHex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { type KeeperChain, liveness, tick } from "./keeper.ts";
import { contractSender } from "./wallet.ts";

const scoreAbi = parseAbi([
  "function currentEpoch() view returns (uint64)",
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

// about one block
const TICK_MS = 12_000;
const STALE_MS = 120_000;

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
const transport = http(env("SEPOLIA_RPC_URL"));
const client = createPublicClient({ chain: sepolia, transport, ccipRead: false });
const send = contractSender(client, transport, sepolia, account);

const score = { address: scoreBook, abi: scoreAbi } as const;
const health = liveness(Date.now, STALE_MS);
const chain: KeeperChain = {
  now: () => client.getBlock().then((block) => Number(block.timestamp)),
  currentEpoch: () => client.readContract({ ...score, functionName: "currentEpoch" }),
  lastClosed: () => client.readContract({ ...score, functionName: "lastClosed" }),
  revealDeadline: (epoch) =>
    client.readContract({ ...score, functionName: "revealDeadline", args: [epoch] }).then(Number),
  close: async (epoch) => {
    await send({ ...score, functionName: "close", args: [epoch] });
    // a long catch-up is progress, though its tick has not finished
    health.beat();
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
};

if (process.env.PORT) {
  createServer((request, response) => {
    response.writeHead(request.url !== "/health" ? 404 : health.alive() ? 200 : 503).end();
  }).listen(Number(process.env.PORT));
}

console.log(`keeper ${account.address} for ${intents.join(", ")}`);
for (;;) {
  try {
    const done = await tick(chain, intents);
    for (const epoch of done.closed) console.log(`closed ${epoch}`);
    for (const intent of done.published) console.log(`published ${intent}`);
    for (const { intent, error } of done.failed) console.error(`${intent}: ${error}`);
    if (done.failed.length === 0) health.beat();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
  }
  await delay(TICK_MS);
}
