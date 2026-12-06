import assert from "node:assert/strict";
import { test } from "node:test";
import { DICTIONARY } from "@ether8/names";
import { MAX_EDITS, MIN_CONFIDENCE, editDistance, matchName } from "../src/match.ts";

const ok = (query: string, name: string, kind: "exact" | "fuzzy") => {
  const r = matchName(query);
  assert.ok(r.match, `${query}: ${JSON.stringify(r)}`);
  assert.equal(r.name, name);
  assert.equal(r.kind, kind);
  assert.ok(r.confidence >= MIN_CONFIDENCE && r.edits <= MAX_EDITS);
};
const none = (query: string, reason: string) => assert.deepEqual(matchName(query), { match: false, reason });

test("edit distance counts an adjacent swap as one edit", () => {
  assert.equal(editDistance("bset", "best"), 1);
  assert.equal(editDistance("swp", "swap"), 1);
  assert.equal(editDistance("kitten", "sitting"), 3);
  assert.equal(editDistance("", "abc"), 3);
});

test("exact readings are the tokenizer's", () => {
  ok("best.swap-eth-usd.ether8.eth", "best.swap-eth-usd.ether8.eth", "exact");
  ok("top.ethtousdswap.ether8.eth", "best.swap-eth-usd.ether8.eth", "exact");
  ok("swap-eth-usd.ether8.eth", "best.swap-eth-usd.ether8.eth", "exact");
  ok("best.perpmarket.ether8.eth", "best.perp.ether8.eth", "exact");
});

test("misspelt intents are corrected to one canonical name", () => {
  ok("best.swpethusd.ether8.eth", "best.swap-eth-usd.ether8.eth", "fuzzy");
  ok("swp-eth-usd.ether8.eth", "best.swap-eth-usd.ether8.eth", "fuzzy");
  ok("fastest.ethusdcswp.ether8.eth", "fastest.swap-eth-usdc.ether8.eth", "fuzzy");
  ok("best.brigde-eth.ether8.eth", "best.bridge-eth.ether8.eth", "fuzzy");
  ok("best.lendig-usdc.ether8.eth", "best.lend-usdc.ether8.eth", "fuzzy");
});

test("misspelt organic qualifiers are corrected; sponsored ones never are", () => {
  ok("bset.swap-eth-usd.ether8.eth", "best.swap-eth-usd.ether8.eth", "fuzzy");
  ok("fastst.swap-eth-usd.ether8.eth", "fastest.swap-eth-usd.ether8.eth", "fuzzy");
  ok("no2.swapp-btc.ether8.eth", "second.swap-btc.ether8.eth", "fuzzy");
  ok("featured.swap-eth-usd.ether8.eth", "featured.swap-eth-usd.ether8.eth", "exact");
});

test("only an absent qualifier means the default; an unknown one is no match", () => {
  ok("swap-eth-usd.ether8.eth", "best.swap-eth-usd.ether8.eth", "exact");
  ok("swpethusd.ether8.eth", "best.swap-eth-usd.ether8.eth", "fuzzy");
  none("xyz.swap-eth-usd.ether8.eth", "unknown_qualifier");
  // close to the sponsored qualifier only, which correction never reaches
  none("featurd.swap-eth-usd.ether8.eth", "unknown_qualifier");
  none("zzzz.swpethusd.ether8.eth", "unknown_qualifier");
});

test("asset words are never corrected: a near miss is often another token", () => {
  for (const name of ["swap-reth-usd", "swap-ceth-usd", "swap-eeth-usd", "swap-meth-usd", "swap-eth-usc", "swap-usc-usd"]) {
    none(`best.${name}.ether8.eth`, "unknown_intent");
    none(`${name}.ether8.eth`, "unknown_intent");
  }
  // attributes are spelt exactly too
  none("best.swap-eth-usd-lowgass.ether8.eth", "unknown_intent");
});

test("in a glued spelling, an action's edit can't eat the token next to it", () => {
  for (const name of ["swapreth-usd", "swaprethusd", "lendsusd", "exchangecbeth-usd", "bridgereth"]) {
    const result = matchName(`best.${name}.ether8.eth`);
    assert.equal(result.match, false, name);
  }
  // a misspelt action that keeps its own letters still matches, glued or not
  assert.equal(matchName("best.swp-eth-usd.ether8.eth").match, true);
  assert.equal(matchName("best.swpethusd.ether8.eth").match, true);
});

test("a label over 64 characters is refused before any correction", () => {
  const started = performance.now();
  for (let i = 0; i < 20; i++) none(`best.swp${"x".repeat(247)}.ether8.eth`, "unknown_intent");
  none(`${"b".repeat(70)}.swpethusd.ether8.eth`, "unknown_intent");
  assert.ok(performance.now() - started < 500, `${performance.now() - started} ms`);
});

test("short words must be spelt exactly", () => {
  none("best.swap-et-usd.ether8.eth", "unknown_intent");
  none("best.swap-eth-usx.ether8.eth", "unknown_intent");
});

test("low confidence is no match", () => {
  // one edit in four letters
  none("audt.ether8.eth", "low_confidence");
  // two edits in thirteen letters
  none("bset.swpethusd.ether8.eth", "low_confidence");
  none("lnd-eth.ether8.eth", "low_confidence");
});

test("two equally close intents are no match", () => {
  // No such pair exists in dictionary v2 now that assets are never corrected (searched every
  // one-edit variant of every action), so a test dictionary adds an action next to swap.
  const dict = { ...DICTIONARY, actions: { ...DICTIONARY.actions, swop: { synonyms: [], minAssets: 1, maxAssets: 2 } } };
  assert.deepEqual(matchName("best.swep-eth.ether8.eth", dict), { match: false, reason: "ambiguous_intent" });
  assert.equal(matchName("best.swup-eth.ether8.eth", DICTIONARY).match, true);
});

test("structural failures are not corrected", () => {
  none("best.xyzzy.ether8.eth", "unknown_intent");
  none("best.swap-eth-usd.evil.eth", "untrusted_root");
  none("a.best.swap-eth-usd.ether8.eth", "invalid_name");
  none("best.swap_eth.ether8.eth", "invalid_name");
});

test("hostile labels stay bounded", () => {
  const started = performance.now();
  for (const label of ["a".repeat(63), "eth".repeat(21), "swap".repeat(15), "to".repeat(31)]) {
    const r = matchName(`best.${label}.ether8.eth`);
    assert.equal(r.match, false);
  }
  assert.ok(performance.now() - started < 5000);
});
