// Against the live Sepolia chain: every ranking the ranker has published is recomputed from the
// public inputs and must come out the same. Skipped without SEPOLIA_RPC_URL, ORGANIC_RANKER_ADDRESS
// and ETHER8_FROM_BLOCK (the start of the current tree).
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Address, createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { compare, readInputs } from "../src/index.ts";

const { SEPOLIA_RPC_URL, ORGANIC_RANKER_ADDRESS, ETHER8_FROM_BLOCK, INDEX_ROOT, ROUTE_HOOK } = process.env;
const live = Boolean(SEPOLIA_RPC_URL && ORGANIC_RANKER_ADDRESS && ETHER8_FROM_BLOCK);

test("every published epoch is reproduced from events and views alone", { skip: !live, timeout: 120_000 }, async () => {
  const client = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC_URL), ccipRead: false });
  const to = (await client.getBlockNumber()) - 3n;
  const inputs = await readInputs(
    client,
    { ranker: ORGANIC_RANKER_ADDRESS as Address, indexRoot: INDEX_ROOT as Address | undefined, hook: ROUTE_HOOK as Address | undefined },
    BigInt(ETHER8_FROM_BLOCK!),
    to,
  );
  const rows = compare(inputs);
  const ranked = rows.filter((r) => r.organic.published.length > 0);
  assert.ok(ranked.length >= 3, `at least three epochs with providers (found ${ranked.length})`);
  const wrong = rows.filter((r) => !r.organic.reproduced).map((r) => String(r.epoch));
  assert.deepEqual(wrong, [], "epochs whose published weights the rule does not give");
  // the competing ranking is made for each of them from the same probes
  assert.ok(ranked.every((r) => r.latencyFirst.ranking.length + r.latencyFirst.skipped.length === r.members.length));
});
