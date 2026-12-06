// W10 offline evaluation:  npm run -s eval -- --from <block> [--to <block>]  (-s keeps npm's header out of the JSON)
// Start --from at the hook's deployment block, or settlements of orders routed earlier are counted
// without their routing.
// Environment: SEPOLIA_RPC_URL, ROUTE_HOOK, ORGANIC_RANKER_ADDRESS, SCOREBOOK_ADDRESS. Prints JSON.
import { parseArgs } from "node:util";
import { type Address, createPublicClient, http, parseAbi, parseEventLogs } from "viem";
import { sepolia } from "viem/chains";
import { evaluate } from "./evaluate.ts";
import { readEvents, settledHead } from "./read.ts";
import type { Event } from "./replay.ts";

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const { values } = parseArgs({ options: { from: { type: "string" }, to: { type: "string" } } });
if (!values.from) throw new Error("--from is required");

const client = createPublicClient({ chain: sepolia, transport: http(env("SEPOLIA_RPC_URL")), ccipRead: false });
const from = BigInt(values.from);
const to = values.to ? BigInt(values.to) : await settledHead(client);
const hook = env("ROUTE_HOOK") as Address;
const ranker = env("ORGANIC_RANKER_ADDRESS") as Address;

const all = await readEvents(client, { hook, ranker }, from, to);
const scoredAbi = parseAbi(["event Scored(uint64 indexed epoch, address indexed provider, uint16 score, uint256 reveals)"]);
const scores: Event[] = [];
// Blocks asked for at once: public nodes refuse long ranges.
for (let start = from; start <= to; start += 10_000n) {
  const end = start + 9_999n < to ? start + 9_999n : to;
  const logs = await client.getLogs({ address: env("SCOREBOOK_ADDRESS") as Address, event: scoredAbi[0], fromBlock: start, toBlock: end });
  for (const l of parseEventLogs({ abi: scoredAbi, logs }))
    scores.push({ name: l.eventName, args: l.args, block: l.blockNumber, logIndex: l.logIndex });
}

const result = evaluate(
  all.filter((e) => e.name === "Published"),
  scores,
  all.filter((e) => e.name !== "Published"),
);
// Intent names, from the hook's pools: a pool's key is the same keccak of the name the ranker uses.
const names = new Map(all.filter((e) => e.name === "PoolCreated").map((e) => [e.args.intent as string, e.args.name as string]));
for (const e of result.epochs) e.intent = names.get(e.intent) ?? e.intent;

const judged = result.epochs.filter((e) => e.top !== null || e.pairwise !== null);
const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
const summary = {
  // Orders routed before `from` are not in the latency figures, though their settlement still counts.
  blocks: `${from}-${to}`,
  epochs: result.epochs.length,
  judged: judged.length,
  // An equal-weight ranking orders nothing: it has neither a pairwise figure nor a top call.
  meanPairwise: mean(judged.filter((e) => e.pairwise !== null).map((e) => e.pairwise!)),
  chancePairwise: 0.5,
  meanRegret: mean(judged.map((e) => e.regret!)),
  top: { held: judged.filter((e) => e.top === "held").length, tied: judged.filter((e) => e.top === "tied").length, missed: judged.filter((e) => e.top === "missed").length },
  epochsWithUnscored: result.epochs.filter((e) => e.unscored > 0).length,
};
console.log(JSON.stringify({ summary, ...result }, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
