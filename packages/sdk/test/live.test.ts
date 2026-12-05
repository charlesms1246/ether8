// Opt-in (ETHER8_LIVE=1): reads the deployed tree on Sepolia.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Address, createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { resolve } from "../src/resolve.ts";

const canonical = "best.swap-eth-usd.ether8.eth";

test("canonical, alias and unknown names on Sepolia", { skip: process.env.ETHER8_LIVE !== "1" }, async () => {
  const rpcUrl = process.env.SEPOLIA_RPC_URL as string;
  const universalResolver = process.env.ENS_UNIVERSAL_RESOLVER as Address;
  const config = { rpcUrl, universalResolver };
  const client = createPublicClient({ chain: sepolia, transport: http(rpcUrl) });
  const text = (name: string, key: string) =>
    client.getEnsText({ name, key, universalResolverAddress: universalResolver });

  // Between epochs a title is legitimately pending or expired.
  const answer = await resolve(canonical, config);
  if (answer.state === "refused") assert.equal(answer.reason, "expired");
  else assert.ok(answer.state === "live" || answer.state === "pending", answer.state);

  // The alias names serve the canonical record on chain, not only through the tokenizer.
  for (const alias of ["1st.swap-eth-usd.ether8.eth", "ethtousdswap.ether8.eth"]) {
    assert.equal(await text(alias, "canonical"), canonical, alias);
  }

  const unknown = "swpa-ethh.ether8.eth";
  assert.equal(await text(unknown, "status"), "unresolved");
  assert.equal(await client.getEnsAddress({ name: unknown, universalResolverAddress: universalResolver }), null);
  assert.equal((await resolve("best.bridge-btc.ether8.eth", config)).state, "unresolved");
});
