// The search page's scope rules: chains from verified provider accounts, the quick cards, and the
// chain filter on Ask suggestions. Run with `npm test` (node --test, type stripping).
import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveScope, intentsOn, onChain, quickCards } from "../lib/scope.ts";

const ACTIONS = { swap: { synonyms: ["exchange"] }, bridge: { synonyms: [] }, lend: { synonyms: [] } };
const base = { root: "ether8.eth", defaultQualifier: "best", providersNote: null, chainNames: { 11155111: "Sepolia" } };

test("an intent's chains are those where a member provider has a verified account", () => {
  const scope = deriveScope({
    ...base,
    intents: ["swap-eth-usd", "lend-usdc"],
    providers: [
      { intents: ["swap-eth-usd"], verifiedChains: [11155111] },
      { intents: ["lend-usdc"], verifiedChains: [] },
    ],
  });
  assert.ok(scope.ok);
  assert.deepEqual(scope.chains, [{ id: 11155111, name: "Sepolia" }]);
  assert.deepEqual(scope.intents.map((i) => [i.intent, i.action, i.chains]), [
    ["lend-usdc", "lend", []],
    ["swap-eth-usd", "swap", [11155111]],
  ]);
  assert.deepEqual(intentsOn(scope, 11155111)?.map((i) => i.intent), ["swap-eth-usd"]);
  assert.equal(intentsOn(scope, "all")?.length, 2);
});

test("unreadable providers give no chains, never a made-up one", () => {
  const scope = deriveScope({ ...base, intents: ["swap-eth-usd"], providers: null, providersNote: "chain scope unavailable: x" });
  assert.ok(scope.ok);
  assert.deepEqual(scope.chains, []);
  assert.equal(scope.providersNote, "chain scope unavailable: x");
});

test("quick cards: live, not indexed, and not in the dictionary", () => {
  const intents = [{ intent: "swap-eth-usd", action: "swap", chains: [] }];
  assert.deepEqual(quickCards(ACTIONS, intents, "ether8.eth", "best"), [
    { word: "swap", state: "live", intent: "swap-eth-usd", name: "best.swap-eth-usd.ether8.eth" },
    { word: "trade", state: "not_in_dictionary" },
    { word: "bridge", state: "not_indexed" },
  ]);
});

test("Ask suggestions on a chain keep only intents served there", () => {
  const allowed = [{ intent: "swap-eth-usd", action: "swap", chains: [1] }];
  const intentOf = (name: string) => name.split(".")[1] ?? null;
  assert.deepEqual(onChain(["best.swap-eth-usd.ether8.eth", "best.lend-usdc.ether8.eth"], intentOf, allowed), ["best.swap-eth-usd.ether8.eth"]);
  assert.deepEqual(onChain(["best.lend-usdc.ether8.eth"], intentOf, null), ["best.lend-usdc.ether8.eth"]);
});
