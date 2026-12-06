// Which node an order names, for the organic and the sponsored title. No chain.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Address, type PublicClient } from "viem";
import { namehash } from "viem/ens";
import { intentNode, poolIntent } from "../src/buy.ts";

const hook: Address = "0x5555555555555555555555555555555555555555";
const aliases: Address = "0x6666666666666666666666666666666666666666";
// a hook whose alias manager's root is ether8.eth
const client = {
  readContract: async ({ address, functionName }: { address: Address; functionName: string }) =>
    address === hook && functionName === "ALIASES" ? aliases : namehash("ether8.eth"),
} as unknown as PublicClient;

test("the order names best.<intent> or featured.<intent> under the root, label by label", async () => {
  assert.equal(await intentNode(client, hook, "swap-eth-usd"), namehash("best.swap-eth-usd.ether8.eth"));
  assert.equal(await intentNode(client, hook, "swap-eth-usd", "best"), namehash("best.swap-eth-usd.ether8.eth"));
  assert.equal(await intentNode(client, hook, "swap-eth-usd", "featured"), namehash("featured.swap-eth-usd.ether8.eth"));
});

test("the sponsored pool is the hook's `featured.<intent>`", () => {
  assert.equal(poolIntent("swap-eth-usd"), "swap-eth-usd");
  assert.equal(poolIntent("swap-eth-usd", "featured"), "featured.swap-eth-usd");
});

test("any other qualifier is refused before an order is signed", async () => {
  assert.throws(() => poolIntent("swap-eth-usd", "foo" as never), /best or featured/);
  await assert.rejects(intentNode(client, hook, "swap-eth-usd", "foo" as never), /best or featured/);
});
