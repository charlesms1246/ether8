import assert from "node:assert/strict";
import { test } from "node:test";
import { dictionaryHash } from "../src/hash.ts";
import { DICTIONARY, type Dictionary, parseName } from "../src/tokenizer.ts";

const at = (labels: string) => `${labels}.ether8.eth`;
const result = (input: string, dict?: Dictionary) => {
  const parsed = parseName(input, dict);
  return parsed.match ? parsed.name : parsed.reason;
};

// query below the root -> canonical name below the root, or the reason for no match
const TABLE: [string, string][] = [
  ["best.swap-eth-usd", "best.swap-eth-usd"],
  ["1st.swap-eth-usd", "best.swap-eth-usd"],
  ["no1.ethtousdswap", "best.swap-eth-usd"],
  ["top.swapethusd", "best.swap-eth-usd"],
  ["ethtousdswap", "best.swap-eth-usd"],
  ["swap-eth-usd", "best.swap-eth-usd"],
  ["eth-to-usd-exchange", "best.swap-eth-usd"],
  ["BEST.Swap-ETH-USD", "best.swap-eth-usd"],
  ["usdtoethswap", "best.swap-usd-eth"],
  ["usdttousdcswap", "best.swap-usdt-usdc"],
  ["wethswap", "best.swap-weth"],
  ["lowgasethswap", "best.swap-eth-lowgas"],
  ["best.swap-eth-usd-lowgas-private", "best.swap-eth-usd-lowgas-private"],
  ["best.privatelowgasswapethusd", "best.swap-eth-usd-lowgas-private"],
  // dictionary order, whatever the query order
  ["swap-eth-private-cheap-lowrisk", "best.swap-eth-lowrisk-cheap-private"],
  ["best.btcrisksignal", "best.signal-btc-risk"],
  ["lowrisk.perpmarket", "lowrisk.perp"],
  ["safest.perps", "lowrisk.perp"],
  ["second.swap-eth-usd", "second.swap-eth-usd"],
  ["no2.ethtousdswap", "second.swap-eth-usd"],
  ["2nd.swap-eth-usd", "second.swap-eth-usd"],
  ["btcmarket", "best.market-btc"],
  ["best.market-eth-usd", "best.market-eth-usd"],
  ["cheapest.swap-eth-usd", "cheapest.swap-eth-usd"],
  ["featured.swap-eth-usd", "featured.swap-eth-usd"],
  ["sponsored.swap-eth-usd", "featured.swap-eth-usd"],
  ["promoted.swap-eth-usd", "featured.swap-eth-usd"],
  // unknown or misspelt qualifiers fall to the organic default, never to sponsored
  ["bset.swap-eth-usd", "best.swap-eth-usd"],
  ["sponsred.swap-eth-usd", "best.swap-eth-usd"],
  ["alpha.swap-eth-usd", "best.swap-eth-usd"],

  ["swp-eth-usd", "unknown_intent"],
  ["ethusd", "unknown_intent"],
  ["swap", "unknown_intent"],
  ["swap-eth-eth", "unknown_intent"],
  ["swap-eth-usd-btc", "unknown_intent"],
  ["swap-bridge-eth", "unknown_intent"],
  // "perpmarket" is one word; written apart it names two actions
  ["perp-market", "unknown_intent"],
  ["swap-to-eth-usd", "unknown_intent"],
  ["ethswapto", "unknown_intent"],
  ["lowgaslowgasethswap", "unknown_intent"],
  ["swap--eth", "unknown_intent"],
  ["-swap-eth", "unknown_intent"],
  ["swap-eth-", "unknown_intent"],
  ["s-wap-eth", "unknown_intent"],
  ["providers", "unknown_intent"],
  [`swap-eth-${"x".repeat(80)}`, "unknown_intent"],
  ["a.best.swap-eth-usd", "invalid_name"],
  ["best..swap-eth-usd", "invalid_name"],
  ["best.swap_eth", "invalid_name"],
  ["_best.swap-eth", "disallowed_characters"],
  ["best.xn--swap", "invalid_name"],
  ["best.swap eth", "invalid_name"],
];

test("query table", () => {
  for (const [query, expected] of TABLE) {
    const want = expected.includes("_") ? expected : at(expected);
    assert.equal(result(at(query)), want, query);
  }
});

test("family follows the qualifier", () => {
  const family = (q: string) => {
    const parsed = parseName(at(`${q}.swap-eth-usd`));
    assert.ok(parsed.match);
    return parsed.family;
  };
  assert.equal(family("featured"), "sponsored");
  for (const q of ["best", "second", "no2", "cheapest", "lowgas", "anything", "featurd"]) {
    assert.equal(family(q), "organic");
  }
});

test("root pinning", () => {
  for (const name of [
    "best.swap-eth-usd.ether9.eth",
    "best.swap-eth-usd.ether8-.eth",
    "best.swap-eth-usd.ether8.xyz",
    "best.swap-eth-usd.ether8.eth.evil.eth",
    "best.swap-eth-usd.xether8.eth",
    "best.swap-eth-usd",
  ]) {
    assert.equal(result(name), "untrusted_root", name);
  }
  assert.equal(result("ether8.eth"), "invalid_name");
  assert.equal(result("best.swap-eth-usd.ether8.eth."), "invalid_name");
});

// Characters that look like ASCII ones and stay distinct after normalisation, or are refused by it.
const CONFUSABLES: Record<string, string> = {
  a: "\u0430\u03b1\u0251", // Cyrillic, Greek, Latin alpha
  e: "\u0435\u0451\u04bd",
  h: "\u04bb\u0570",
  o: "\u043e\u03bf\u0585\u0966",
  p: "\u0440\u03c1",
  s: "\u0455\ua731",
  t: "\u0442\u03c4",
  u: "\u03c5\u057d",
  w: "\u0461\u0561\u051d",
  d: "\u0501",
  b: "\u044c\u0184",
  "-": "\u30fc\u02d7",
  "8": "\u09ea\u0223",
  r: "\u0433",
};

test("homoglyph corpus never matches, at any position", () => {
  const name = at("best.swap-eth-usd");
  let tried = 0;
  for (const [ascii, lookalikes] of Object.entries(CONFUSABLES)) {
    for (const lookalike of lookalikes) {
      for (let i = name.indexOf(ascii); i >= 0; i = name.indexOf(ascii, i + 1)) {
        const spoof = name.slice(0, i) + lookalike + name.slice(i + 1);
        assert.equal(parseName(spoof).match, false, `U+${lookalike.codePointAt(0)!.toString(16)} at ${i}`);
        tried++;
      }
    }
  }
  assert.ok(tried > 50);
  for (const invisible of ["\u200c", "\u200d", "\u034f"]) {
    assert.equal(parseName(at(`best.sw${invisible}ap-eth-usd`)).match, false);
  }
});

test("forms that ENSIP-15 maps to ASCII are the same name", () => {
  // fullwidth letters, every dash and ignored invisible characters normalise away
  assert.equal(result(at("best.\uff53wap-eth-usd")), at("best.swap-eth-usd"));
  assert.equal(result(at("best.sw\u00adap-eth-usd")), at("best.swap-eth-usd"));
  for (const ignored of ["\u200b", "\u2060", "\ufeff"]) {
    assert.equal(result(at(`best.sw${ignored}ap-eth-usd`)), at("best.swap-eth-usd"));
  }
  for (const dash of "\u2010\u2012\u2013\u2014\u2043\u2212\uff0d") {
    assert.equal(result(at(`best.swap${dash}eth-usd`)), at("best.swap-eth-usd"));
  }
});

test("two readings are no match", () => {
  const dict: Dictionary = {
    ...DICTIONARY,
    assets: { ...DICTIONARY.assets, ab: [], abc: [], cd: [], d: [] },
  };
  assert.equal(result(at("swapabcd"), dict), "ambiguous_intent");
  // a hyphen settles it
  assert.equal(result(at("swap-ab-cd"), dict), at("best.swap-ab-cd"));
});

test("dictionary words have one meaning each, in the served alphabet", () => {
  const words = [
    ...Object.entries(DICTIONARY.actions).flatMap(([k, v]) => [k, ...v.synonyms]),
    ...Object.entries(DICTIONARY.assets).flatMap(([k, v]) => [k, ...v]),
    ...Object.entries(DICTIONARY.attributes).flatMap(([k, v]) => [k, ...v]),
    ...DICTIONARY.connectors,
  ];
  const qualifiers = Object.values(DICTIONARY.qualifiers).flatMap((family) =>
    Object.entries(family).flatMap(([k, v]) => [k, ...v]),
  );
  for (const list of [words, qualifiers]) {
    assert.equal(new Set(list).size, list.length);
    for (const word of list) assert.match(word, /^[a-z0-9]+$/);
  }
});

test("deterministic, and canonical names parse to themselves", () => {
  for (const [query] of TABLE) {
    const first = parseName(at(query));
    assert.deepEqual(parseName(at(query)), first);
    if (first.match) assert.deepEqual(parseName(first.name), first);
  }
});

test("dictionary hash is stable for this version", () => {
  assert.equal(DICTIONARY.version, 2);
  assert.equal(dictionaryHash(), "0xf5809aafab04b3cc3a41d94e0d22aaaccbfb2f4d42aa5d0bb4db2ba7171f7d5b");
});
