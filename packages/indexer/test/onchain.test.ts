import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { entryKey } from "../src/entry.ts";
import { entryHash, leafHash } from "../src/merkle.ts";
import {
  type ChainReader,
  activityScore,
  normaliseOnchain,
  onchainItems,
  onchainSource,
  parseLlamaAddress,
  readActivity,
  rpcReader,
  symbolAssets,
} from "../src/sources/onchain.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const AAVE = "0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9";
const AERO = "0x940181a94A35A4569E4529A3CDfB74e38FD98631";
const DEAD = "0x000000000000000000000000000000000000dEaD";

const protocols = [
  { slug: "aave-v3", name: "Aave V3", category: "Lending", description: "Earn interest, borrow assets.", url: "https://aave.com", chains: ["Ethereum", "Base", "Arbitrum"], address: AAVE.toLowerCase(), chainTvls: { Ethereum: 1e10, Base: 3e8, "Ethereum-borrowed": 7e9 } },
  { slug: "aerodrome-slipstream", name: "Aerodrome Slipstream", category: "Dexs", description: "Concentrated liquidity on Base.", url: "https://aerodrome.finance", chains: ["Base"], address: `base:${AERO}`, chainTvls: { Base: 2e8 } },
  { slug: "quiet-bridge", name: "Quiet Bridge", category: "Bridge", description: "Bridge ETH.", url: "https://q.example", chains: ["Ethereum"], address: DEAD, chainTvls: { Ethereum: 1e6 } },
  { slug: "gone", name: "Gone", category: "Dexs", description: "", chains: ["Ethereum"], address: null, deadUrl: true, chainTvls: { Ethereum: 5 } },
  { slug: "arb-only", name: "Arb only", category: "Dexs", description: "", chains: ["Arbitrum"], address: "arbitrum:0x912ce59144191c1204e64559fe8253a0e49e6548", chainTvls: {} },
];
const pools = {
  status: "success",
  data: [
    { chain: "Ethereum", project: "aave-v3", symbol: "USDC", tvlUsd: 2e9, apy: 4.1, pool: "p-usdc" },
    { chain: "Base", project: "aerodrome-slipstream", symbol: "WETH-USDC", tvlUsd: 5e7, apy: 20, pool: "p-weth-usdc", volumeUsd1d: 1e8 },
    { chain: "Base", project: "aerodrome-slipstream", symbol: "WETH-PEPE", tvlUsd: 1e6, apy: 80, pool: "p-pepe" },
    { chain: "Solana", project: "kamino", symbol: "USDC", tvlUsd: 1e9, pool: "p-sol" },
    { chain: "Ethereum", project: "aave-v3", symbol: "DAI", tvlUsd: 0, pool: "p-empty" },
  ],
};

/** Stub of DefiLlama and of both RPCs: AAVE and AERO are busy, DEAD is quiet, nothing else has code. */
function stubFetch(opts: { protocols?: unknown } = {}) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://api.llama.fi/protocols") return Response.json(opts.protocols ?? protocols);
    if (url === "https://yields.llama.fi/pools") return Response.json(pools);
    if (url.startsWith("https://api.llama.fi/overview/dexs/base")) return Response.json({ protocols: [{ slug: "aerodrome-slipstream", total24h: 3e8 }] });
    if (url.startsWith("https://api.llama.fi/overview/dexs/")) return new Response("Upgrade", { status: 402 });
    const body = JSON.parse(String(init?.body));
    return Response.json(
      body.map((call: { id: number; method: string; params: any[] }) => {
        calls.push(`${url}|${call.method}`);
        const result = (() => {
          if (call.method === "eth_blockNumber") return "0x3e8";
          if (call.method === "eth_getCode") return [AAVE, AERO, DEAD].includes(call.params[0]) ? "0x6080" : "0x";
          if (call.method === "eth_getLogs") {
            const { address, fromBlock, toBlock } = call.params[0];
            const span = Number(toBlock) - Number(fromBlock) + 1;
            if (address === DEAD) return [];
            return Array.from({ length: span === 10 ? 25 : 0 }, () => ({}));
          }
        })();
        return { jsonrpc: "2.0", id: call.id, result };
      }),
    );
  }) as typeof fetch;
  return calls;
}

test("DefiLlama addresses: plain is Ethereum, a chain prefix picks the chain, others are dropped", () => {
  assert.deepEqual(parseLlamaAddress(AAVE.toLowerCase()), { chainId: 1, address: AAVE });
  assert.deepEqual(parseLlamaAddress(`base:${AERO}`), { chainId: 8453, address: AERO });
  assert.deepEqual(parseLlamaAddress(`eth:${AAVE}`), { chainId: 1, address: AAVE });
  assert.equal(parseLlamaAddress("arbitrum:0x912ce59144191c1204e64559fe8253a0e49e6548"), null);
  assert.equal(parseLlamaAddress("null"), null);
  assert.equal(parseLlamaAddress(null), null);
  assert.equal(parseLlamaAddress("solana:85VBFQZC9TZkfaptBWjvUw7YbZjy52A6mjtPGjstQAmQ"), null);
});

test("pool symbols map to assets only when every part is a dictionary asset", () => {
  assert.deepEqual(symbolAssets("WETH-USDC"), ["weth", "usdc"]);
  assert.deepEqual(symbolAssets("USDC"), ["usdc"]);
  assert.equal(symbolAssets("WETH-PEPE"), null);
  assert.equal(symbolAssets("USDC-USDC"), null);
  assert.equal(symbolAssets(""), null);
});

test("activityScore is zero without activity and grows with size and log rate", () => {
  assert.equal(activityScore({ tvlUsd: 1e10 }, undefined), 0);
  assert.equal(activityScore({ tvlUsd: 1e10 }, { blocks: 1000, logs: 0, toBlock: 1 }), 0);
  const small = activityScore({ tvlUsd: 1e3 }, { blocks: 1000, logs: 1, toBlock: 1 });
  const big = activityScore({ tvlUsd: 1e10 }, { blocks: 1000, logs: 1, toBlock: 1 });
  const busy = activityScore({ tvlUsd: 1e10 }, { blocks: 10, logs: 1000, toBlock: 1 });
  assert.ok(0 < small && small < big && big < busy && busy <= 10000, `${small} ${big} ${busy}`);
  assert.equal(activityScore({ tvlUsd: 1e12, volume24h: 1e12 }, { blocks: 1, logs: 1e6, toBlock: 1 }), 10000);
});

test("readActivity: no code is null, a busy address stops at 10 blocks, a quiet one is read over 1,000", async () => {
  const windows: number[] = [];
  const reader: ChainReader = {
    head: async () => 5000,
    hasCode: async (_chain, addresses) => new Set(addresses.filter((a) => a !== "0xnocode")),
    logCounts: async (_chain, addresses, from, to) => {
      windows.push(to - from + 1);
      return new Map(addresses.flatMap((a) => (a === "0xfails" ? [] : [[a, a === "0xbusy" && to - from === 9 ? 7 : 0] as [string, number]])));
    },
  };
  const read = await readActivity(reader, 1, ["0xbusy", "0xquiet", "0xnocode", "0xfails"]);
  assert.deepEqual(read.get("0xbusy"), { blocks: 10, logs: 7, toBlock: 5000 });
  assert.deepEqual(read.get("0xquiet"), { blocks: 1000, logs: 0, toBlock: 5000 });
  assert.equal(read.get("0xnocode"), null);
  assert.equal(read.has("0xfails"), false);
  assert.deepEqual(windows, [10, 1000]);
});

test("onchain items: protocols per chain then pools, largest first, with activity from the RPC", async () => {
  const calls = stubFetch();
  const items = await onchainItems(100, { reader: rpcReader });
  const keys = items.map((i) => (i.kind === "protocol" ? `${i.slug}@${i.chainId}` : `${i.pool}@${i.chainId}`));
  // Dead, Arbitrum-only, Solana and zero-TVL items are dropped.
  assert.deepEqual(keys, ["aave-v3@1", "aave-v3@8453", "aerodrome-slipstream@8453", "quiet-bridge@1", "p-usdc@1", "p-weth-usdc@8453", "p-pepe@8453"]);
  const [aaveEth, aaveBase, aero, quiet, usdc, wethUsdc] = items;
  assert.equal(aaveEth.kind === "protocol" && aaveEth.address, AAVE);
  // AAVE's token lives on Ethereum: the Base deployment has no address on Base to read.
  assert.equal(aaveBase.kind === "protocol" && aaveBase.address, undefined);
  assert.equal(aero.kind === "protocol" && aero.volume24h, 3e8);
  assert.deepEqual(quiet.kind === "protocol" && quiet.activity, { blocks: 1000, logs: 0, toBlock: 1000 });
  assert.deepEqual(usdc.kind === "pool" && usdc.venueActivity, { blocks: 10, logs: 25, toBlock: 1000 });
  assert.deepEqual(wethUsdc.kind === "pool" && wethUsdc.venueActivity, { blocks: 10, logs: 25, toBlock: 1000 });
  // Each RPC gets reads only for its own chain's addresses.
  assert.equal(calls.filter((c) => c.startsWith("https://base-rpc") && c.endsWith("eth_getCode")).length, 1);
  assert.equal(calls.filter((c) => c.startsWith("https://ethereum-rpc") && c.endsWith("eth_getCode")).length, 2);
  // The limit bounds the items, and only kept items are read.
  stubFetch();
  assert.equal((await onchainItems(2, { reader: rpcReader })).length, 2);
});

test("onchain entries: CAIP-10 endpoint, venue, metrics, status and intent", async () => {
  stubFetch();
  const entries = (await onchainItems(100, { reader: rpcReader })).map(normaliseOnchain);
  const [aaveEth, aaveBase, aero, quiet, usdc, wethUsdc, pepe] = entries.map((e) => e!);
  assert.equal(aaveEth.endpoint, `eip155:1:${AAVE}`);
  assert.equal(aaveEth.addressKind, "token");
  assert.deepEqual(aaveEth.networks, ["eip155:1"]);
  // A token's logs are evidence, not a probed service contract: listed, with the activity kept.
  assert.equal(aaveEth.status, "listed");
  assert.equal(aaveEth.venue, "aave-v3");
  assert.deepEqual(aaveEth.activity, { blocks: 10, logs: 25, toBlock: 1000, scope: "self" });
  assert.ok(aaveEth.activityScore! > 0);
  assert.equal(aaveBase.endpoint, "defillama:aave-v3");
  assert.equal(aaveBase.status, "listed");
  assert.equal(aaveBase.activityScore, 0);
  assert.equal(aero.metrics!.volume24h, 3e8);
  assert.equal(quiet.status, "listed");
  assert.equal(quiet.activityScore, 0);
  // Pools have no address: listed, scored on the venue's activity on the same chain.
  assert.equal(usdc.endpoint, "defillama-yields:p-usdc");
  assert.equal(usdc.intent, "lend-usdc");
  assert.equal(usdc.status, "listed");
  assert.deepEqual(usdc.metrics, { tvlUsd: 2e9, apy: 4.1, volume24h: undefined });
  assert.equal(usdc.activity!.scope, "venue");
  assert.ok(usdc.activityScore! > 0);
  assert.equal(wethUsdc.intent, "swap-weth-usdc");
  assert.equal(pepe.intent, null);
  // Keys: one per protocol and chain, one per pool; the leaf format is unchanged.
  assert.equal(entryKey(aaveEth), "onchain|eip155:1|aave-v3|");
  assert.equal(entryKey(usdc), "onchain|eip155:1|aave-v3|p-usdc");
  assert.notEqual(entryKey(aaveEth), entryKey(aaveBase));
  assert.match(leafHash(aaveEth), /^0x[0-9a-f]{64}$/);
  assert.notEqual(entryHash(aaveEth), entryHash({ ...aaveEth, activityScore: 1 }));
});

test("a 200 error body fails the onchain source", async () => {
  globalThis.fetch = (async () => Response.json({ error: "rate limited" })) as typeof fetch;
  await assert.rejects(async () => {
    for await (const _ of onchainSource({ reader: rpcReader }).pages(1));
  }, /array/);
});

// End to end through the CLI with a stubbed fetch: stats.json carries per-chain counts and top lists.
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
test("crawl --sources onchain writes per-chain, per-intent and top-5 stats", () => {
  const stub = `data:text/javascript,${encodeURIComponent(`
    const protocols = ${JSON.stringify(protocols)};
    const pools = ${JSON.stringify(pools)};
    const busy = ${JSON.stringify([AAVE, AERO])};
    globalThis.setTimeout = (f) => queueMicrotask(f);
    globalThis.fetch = async (url, init) => {
      url = String(url);
      if (url === "https://api.llama.fi/protocols") return Response.json(protocols);
      if (url === "https://yields.llama.fi/pools") return Response.json(pools);
      if (url.includes("/overview/dexs/")) return Response.json({ protocols: [] });
      return Response.json(JSON.parse(init.body).map((c) => ({ jsonrpc: "2.0", id: c.id,
        result: c.method === "eth_blockNumber" ? "0x3e8" : c.method === "eth_getCode" ? (busy.includes(c.params[0]) ? "0x60" : "0x") : [{}, {}] })));
    };`)}`;
  const out = mkdtempSync(join(tmpdir(), "indexer-onchain-"));
  const run = spawnSync(process.execPath, ["--import", stub, cli, "crawl", "--sources", "onchain", "--out", out], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const stats = JSON.parse(readFileSync(join(out, "stats.json"), "utf8"));
  assert.equal(stats.perSource.onchain.kept, 7);
  assert.deepEqual(stats.onchain.perChain["1"], { listed: 3, live: 0, withIntent: 2, scored: 1 });
  assert.equal(stats.onchain.perIntent["lend-usdc"]["1"], 1);
  assert.equal(stats.onchain.top["lend-usdc@eip155:1"][0].endpoint, "defillama-yields:p-usdc");
  assert.equal(stats.onchain.top["swap-*@eip155:8453"][0].intent, "swap-weth-usdc");
  const lines = readFileSync(join(out, "entries.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(lines.every((l) => l.chainId === 1 || l.chainId === 8453));
});

// Opt-in: ETHER8_LIVE=1 reads DefiLlama and both public RPCs for the 20 largest items.
test("live: the 20 largest on-chain services include an active one, still listed", { skip: process.env.ETHER8_LIVE !== "1" }, async () => {
  globalThis.fetch = realFetch;
  const entries = (await onchainItems(20, { reader: rpcReader })).map(normaliseOnchain);
  assert.equal(entries.length, 20);
  assert.ok(entries.some((e) => e!.activityScore! > 0), "no active entry among the 20 largest");
  assert.ok(entries.every((e) => e!.status === "listed"));
});
