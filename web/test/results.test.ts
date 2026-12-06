// The intent results' rules: titles from the dictionary's qualifiers, the main answer left out,
// and the page order. Run with `npm test` (node --test, type stripping).
import assert from "node:assert/strict";
import { test } from "node:test";
import { resultSections } from "../lib/results.ts";

const dict = {
  root: "ether8.eth",
  qualifiers: { organic: { best: ["top"], second: [], cheapest: [] }, sponsored: { featured: ["promoted"] } },
};

test("titles come from the dictionary's qualifiers, in its order, without the main answer", () => {
  const sections = resultSections("swap-eth-usd", "best.swap-eth-usd.ether8.eth", dict);
  assert.deepEqual(
    sections.map((s) => [s.kind, "titles" in s ? s.titles.map((t) => t.name) : []]),
    [
      ["sponsored", ["featured.swap-eth-usd.ether8.eth"]],
      ["ranked", ["second.swap-eth-usd.ether8.eth", "cheapest.swap-eth-usd.ether8.eth"]],
      ["providers", []],
    ],
  );
});

test("a new qualifier in the dictionary shows up with no change here", () => {
  const wider = { ...dict, qualifiers: { ...dict.qualifiers, organic: { ...dict.qualifiers.organic, lowgas: [] } } };
  const ranked = resultSections("swap-eth-usd", "best.swap-eth-usd.ether8.eth", wider).find((s) => s.kind === "ranked");
  assert.ok(ranked && "titles" in ranked);
  assert.equal(ranked.titles.at(-1)?.qualifier, "lowgas");
});

test("when the main answer is the sponsored title, the sponsored section is dropped and best is ranked", () => {
  const sections = resultSections("swap-eth-usd", "featured.swap-eth-usd.ether8.eth", dict);
  assert.deepEqual(sections.map((s) => s.kind), ["ranked", "providers"]);
  const ranked = sections[0];
  assert.ok("titles" in ranked);
  assert.equal(ranked.titles[0].name, "best.swap-eth-usd.ether8.eth");
  assert.equal(ranked.titles[0].family, "organic");
});
