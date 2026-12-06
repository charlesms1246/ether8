// Opt-in (ETHER8_LIVE=1): reads the deployed tree on Sepolia. The root is answered by the search
// resolver: names with a record are read on chain, anything else needs its gateway (CCIP-Read).
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Address, createPublicClient, decodeFunctionResult, encodeFunctionData, http, namehash, parseAbi } from "viem";
import { sepolia } from "viem/chains";
import { OffchainLookupError, readMulticall, resolve } from "../src/resolve.ts";

const canonical = "best.swap-eth-usd.ether8.eth";
const skip = process.env.ETHER8_LIVE !== "1";

test("canonical, on-chain alias and unknown names on Sepolia", { skip }, async () => {
  const rpcUrl = process.env.SEPOLIA_RPC_URL as string;
  const universalResolver = process.env.ENS_UNIVERSAL_RESOLVER as Address;
  const config = { rpcUrl, universalResolver };
  // CCIP-Read off: these reads are chain state only
  const client = createPublicClient({ chain: sepolia, transport: http(rpcUrl), ccipRead: false });
  const abi = parseAbi(["function text(bytes32 node, string key) view returns (string)"]);
  const onChainCanonical = async (name: string) => {
    const parts = await readMulticall(client as never, universalResolver, name, [
      encodeFunctionData({ abi, functionName: "text", args: [namehash(name), "canonical"] }),
    ]);
    return parts ? decodeFunctionResult({ abi, functionName: "text", data: parts[0] }) : null;
  };

  // Between epochs, or before the first award, a title is legitimately pending or expired.
  const answer = await resolve(canonical, config);
  if (answer.state === "refused") assert.equal(answer.reason, "expired");
  else assert.ok(answer.state === "live" || answer.state === "pending", answer.state);

  // The alias names serve the canonical record on chain, not only through the tokenizer.
  for (const [alias, target] of [
    ["1st.swap-eth-usd.ether8.eth", canonical],
    ["top.swap-eth-usd.ether8.eth", canonical],
    ["no2.swap-eth-usd.ether8.eth", "second.swap-eth-usd.ether8.eth"],
  ]) {
    assert.equal(await onChainCanonical(alias), target, alias);
  }

  // A name with no record on chain is only answered off chain: unresolved, never an error.
  await assert.rejects(onChainCanonical("swpa-ethh.ether8.eth"), OffchainLookupError);
  const bridge = await resolve("best.bridge-btc.ether8.eth", config);
  assert.deepEqual(bridge, { state: "unresolved", name: "best.bridge-btc.ether8.eth", reason: "offchain" });
});

test("search follows the gateway to a canonical name and resolves that name on chain", { skip }, async () => {
  const config = { rpcUrl: process.env.SEPOLIA_RPC_URL as string, universalResolver: process.env.ENS_UNIVERSAL_RESOLVER as Address };
  // the tokenizer has no reading of this misspelling; without search nothing is looked up
  assert.equal((await resolve("swpa-eth-usd.ether8.eth", config)).state, "no_match");
  const found = await resolve("swpa-eth-usd.ether8.eth", { ...config, search: true });
  // the answer is the on-chain read of the canonical name, never the gateway's own record
  const direct = await resolve(canonical, config);
  assert.equal(found.state, direct.state);
  if (found.state === "live") {
    assert.equal(found.name, canonical);
    assert.deepEqual(found.matched, { query: "swpa-eth-usd.ether8.eth", canonical, intent: "swap-eth-usd" });
  } else {
    assert.equal("name" in found && found.name, canonical);
  }

  // an alias that is no longer linked on chain is found through search too
  const old = await resolve("ethtousdswap.ether8.eth", { ...config, search: true });
  assert.equal("name" in old && old.name, canonical);

  // no match from the gateway, and an unreserved canonical name, stay unresolved
  const none = await resolve("best.bridge-btc.ether8.eth", { ...config, search: true });
  assert.equal(none.state, "unresolved");
  assert.equal(none.state === "unresolved" && none.reason, "no_search_match");
});
