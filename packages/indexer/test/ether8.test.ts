import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Address } from "viem";
import { entryKey } from "../src/entry.ts";
import { type Ether8Reader, dictionaryIntents, ether8, ether8Source, memberships, normaliseMembership } from "../src/sources/ether8.ts";

const ALPHA = "0x66AB601416C1160B4f2e2798514Fcb62AcC6F04b" as Address;
const BETA = "0x66F754Db3C1Cb5A9354f7a4ccFd15AA9BE789412" as Address;
const LISTED = "0x00000000000000000000000000000000000000a1" as Address;
const MOVED = "0x00000000000000000000000000000000000000b2" as Address;

const reader: Ether8Reader = {
  members: async (intents) =>
    new Map(intents.map((i) => [i, i === "swap-eth-usd" ? [ALPHA, BETA, LISTED, MOVED] : i === "bridge-eth" ? [ALPHA] : []])),
  labels: async () => new Map([[ALPHA, "alpha"], [BETA, "beta"], [MOVED, "moved"]]),
  records: async (label) =>
    label === "alpha"
      ? { addr: ALPHA, endpoint: "https://agents.example/agents/alpha/mcp" }
      : label === "beta"
        ? { addr: BETA, endpoint: "http://agents.example/agents/beta/mcp" }
        : { addr: ALPHA, endpoint: "https://agents.example/agents/moved/mcp" },
};

test("the dictionary's intents without attributes, plus valid extras", () => {
  const intents = dictionaryIntents(["swap-eth-usd-lowgas", "not-an-intent", "lowgas-swap-eth-usd"]);
  for (const i of ["swap-eth-usd", "swap-usd-eth", "bridge-eth", "lend-dai", "perp", "audit", "signal-btc", "swap-eth-usd-lowgas"]) {
    assert.ok(intents.includes(i), i);
  }
  assert.ok(!intents.includes("not-an-intent"));
  assert.ok(!intents.includes("swap-eth-eth"));
  assert.equal(new Set(intents).size, intents.length);
});

test("claimed members with an https endpoint on their own name are indexed, one entry per intent", async () => {
  const list = await memberships(reader, ["swap-eth-usd", "bridge-eth", "lend-dai"]);
  assert.equal(list.length, 5);
  const entries = list.map(normaliseMembership).filter((e) => e !== null);
  // beta serves plain http, the listed one has no name, moved's name points at alpha
  assert.equal(entries.length, 2);
  for (const e of entries) {
    assert.equal(e.source, "ether8");
    assert.equal(e.payTo, ALPHA);
    assert.equal(e.endpoint, "https://agents.example/agents/alpha/mcp");
    assert.deepEqual(e.networks, ["eip155:11155111"]);
    assert.equal(e.status, "listed");
  }
  assert.deepEqual(entries.map((e) => e.intent).sort(), ["bridge-eth", "swap-eth-usd"]);
  assert.notEqual(entryKey(entries[0]), entryKey(entries[1]));
});

test("the source yields memberships as one page", async () => {
  const source = ether8Source(() => reader, () => ["swap-eth-usd"]);
  const pages: unknown[][] = [];
  for await (const page of source.pages(1)) pages.push(page);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].length, 4);
});

test("a crawl of our tree without its configuration is incomplete", () => {
  const out = mkdtempSync(join(tmpdir(), "indexer-"));
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const run = spawnSync(process.execPath, [cli, "crawl", "--sources", "ether8", "--out", out], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.equal(run.status, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(out, "root.json"), "utf8")).failedSources, ["ether8"]);
});

const live = Boolean(process.env.SEPOLIA_RPC_URL && process.env.PROVIDERBOOK_ADDRESS && process.env.ENS_UNIVERSAL_RESOLVER);

test("the live Sepolia tree lists its swap-eth-usd providers", { skip: !live }, async () => {
  const source = ether8;
  const items: unknown[] = [];
  process.env.ETHER8_INTENTS = "";
  for await (const page of source.pages(1)) items.push(...page);
  const entries = items.map((i) => source.normalise(i)).filter((e) => e !== null);
  const swap = entries.filter((e) => e.intent === "swap-eth-usd");
  assert.ok(swap.length >= 1, JSON.stringify(items));
  for (const e of swap) assert.match(e.endpoint, /^https:\/\//);
});
