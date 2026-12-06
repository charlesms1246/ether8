// Replays RouteHook's history:  npm run replay -- --from <the hook's deployment block>
// Environment: SEPOLIA_RPC_URL, ROUTE_HOOK, ORGANIC_RANKER_ADDRESS. Exits 1 on any difference.
import { parseArgs } from "node:util";
import { type Address, createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { readEvents, settledHead } from "./read.ts";
import { replay } from "./replay.ts";

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const { values } = parseArgs({ options: { from: { type: "string" }, to: { type: "string" } } });
if (!values.from) throw new Error("--from is required: the hook's deployment block");

const client = createPublicClient({ chain: sepolia, transport: http(env("SEPOLIA_RPC_URL")), ccipRead: false });
const to = values.to ? BigInt(values.to) : await settledHead(client);
const contracts = { hook: env("ROUTE_HOOK") as Address, ranker: env("ORGANIC_RANKER_ADDRESS") as Address };
const result = replay(await readEvents(client, contracts, BigInt(values.from), to));

for (const { block, what } of result.mismatches) console.log(`block ${block}: ${what}`);
console.log(
  `blocks ${values.from}-${to}: ${result.syncs} snapshots and ${result.orders} assignments replayed, ` +
    `${result.mismatches.length} differences` +
    (result.unchecked ? ` (${result.unchecked} sponsored snapshots, whose members are not checked against a ranking)` : ""),
);
process.exitCode = result.mismatches.length === 0 ? 0 : 1;
