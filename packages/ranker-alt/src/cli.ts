// The competing ranker, from the command line. Environment: SEPOLIA_RPC_URL, ORGANIC_RANKER_ADDRESS,
// and optionally INDEX_ROOT (the search index's commits), ROUTE_HOOK (intent names), ETHER8_FROM_BLOCK.
//   npm run -s rank -- [--from <block>] [--to <block>] [--last <epochs>] [--floor <bps>] [--record <file>]
// Prints JSON: per intent and epoch, the published organic ranking, the same recomputed, and the
// latency-first ranking. `--record` also saves the raw inputs of those epochs for offline replays.
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { type Address, createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { compare } from "./compare.ts";
import { readInputs, toJson, toPlainJson, window } from "./inputs.ts";

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const optional = (name: string) => process.env[name]?.trim() || undefined;

const { values } = parseArgs({
  options: { from: { type: "string" }, to: { type: "string" }, last: { type: "string" }, floor: { type: "string" }, record: { type: "string" } },
});

const client = createPublicClient({ chain: sepolia, transport: http(env("SEPOLIA_RPC_URL")), ccipRead: false });
// a head every node behind a load-balanced RPC has reached
const to = values.to ? BigInt(values.to) : (await client.getBlockNumber()) - 3n;
const from = BigInt(values.from ?? env("ETHER8_FROM_BLOCK"));
const inputs = await readInputs(
  client,
  {
    ranker: env("ORGANIC_RANKER_ADDRESS") as Address,
    indexRoot: optional("INDEX_ROOT") as Address | undefined,
    hook: optional("ROUTE_HOOK") as Address | undefined,
  },
  from,
  to,
);

const last = values.last ? BigInt(values.last) : undefined;
const newest = inputs.published.reduce((n, p) => (p.epoch > n ? p.epoch : n), 0n);
const epochs = last === undefined ? undefined : { from: newest - last + 1n };
const comparisons = compare(inputs, { availabilityFloorBps: values.floor ? Number(values.floor) : undefined, epochs });

if (values.record) {
  if (last === undefined) throw new Error("--record needs --last");
  await writeFile(values.record, toJson(window(inputs, newest - last + 1n, newest), 1) + "\n");
}

const judged = comparisons.filter((c) => c.organic.published.length > 0);
console.log(
  toPlainJson(
    {
      ranker: inputs.ranker,
      scoreBook: inputs.scoreBook,
      providerBook: inputs.providerBook,
      floor: inputs.floor,
      sharpness: inputs.sharpness,
      blocks: { from, to },
      indexCommits: inputs.roots,
      summary: {
        epochs: comparisons.length,
        withProviders: judged.length,
        reproduced: comparisons.filter((c) => c.organic.reproduced).length,
        sameTop: judged.filter((c) => c.sameTop === true).length,
        differentTop: judged.filter((c) => c.sameTop === false).length,
      },
      comparisons,
    },
    2,
  ),
);
