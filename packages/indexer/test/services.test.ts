import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { getAddress } from "viem";
import { getTextGuarded } from "../src/http.ts";
import { normaliseOnchain, onchainItems } from "../src/sources/onchain.ts";
import {
  ADAPTER_HOST,
  type ServiceReader,
  type Traits,
  adapterAddresses,
  adapterUrl,
  addressesIn,
  basisOf,
  readServices,
  serviceKind,
} from "../src/sources/services.ts";
import { addOnchain, newOnchainStats } from "../src/stats.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const TOKEN = "0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9";
const POOL = "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640";
const ROUTER = "0xE592427A0AEce92De3Edee1F18E0157C05861564";
const VAULT = "0x1111111254EEB25477B68fb85Ed929f73A960582";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const QUIET = "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599";
const NOCODE = "0x6B175474E89094C44Da98b954EedeAC495271d0F";

test("addresses in an adapter file: distinct, checksummed, without the zero, dead and repeated-digit ones", () => {
  const text = `
    const factory = '${POOL.toLowerCase()}'; // again: ${POOL}
    const dead = '0x000000000000000000000000000000000000dEaD'; const zero = '0x${"0".repeat(40)}';
    const sevens = '0x${"7".repeat(40)}'; const long = '0x${"a".repeat(41)}'; const router = "${ROUTER}";`;
  assert.deepEqual(addressesIn(text), [POOL, ROUTER]);
  assert.deepEqual(addressesIn("nothing here"), []);
  assert.equal(addressesIn(Array.from({ length: 20 }, (_, i) => `0x${i.toString(16).padStart(40, "a")}`).join(" "), 5).length, 5);
});

test("an adapter that cannot be read gives no addresses", async () => {
  assert.deepEqual(await adapterAddresses("x/index.js", async () => null), []);
  assert.deepEqual(await adapterAddresses("x/index.js", async (url) => (url === adapterUrl("x/index.js") ? `a ${POOL}` : null)), [POOL]);
  assert.equal(adapterUrl("aave-v3/index.js"), `https://${ADAPTER_HOST}/DefiLlama/DefiLlama-Adapters/main/projects/aave-v3/index.js`);
  // a module is a plain path: nothing that leaves the projects directory or adds a query
  for (const bad of ["../x.js", "a/../b.js", "a b/c.js", "a?b=1", "/etc/passwd", "a//b.js", "a/b/c/d/e.js", "..", ""]) assert.equal(adapterUrl(bad), null, bad);
  assert.deepEqual(await adapterAddresses("../x.js", async () => `a ${POOL}`), []);
});

test("a plain token is not a service; a pool or a vault that is also a token is", () => {
  assert.equal(serviceKind({ erc20: true, vault: false, pool: false }), null);
  assert.equal(serviceKind({ erc20: true, vault: false, pool: true }), "pool");
  assert.equal(serviceKind({ erc20: true, vault: true, pool: false }), "vault");
  assert.equal(serviceKind({ erc20: false, vault: false, pool: false }), "contract");
});

/** A chain where POOL is called, VAULT only emits, ROUTER is idle, USDC is a busy token and NOCODE is no contract. */
function fakeReader(): ServiceReader {
  const traits: Record<string, Traits> = {
    [POOL]: { erc20: false, vault: false, pool: true },
    [VAULT]: { erc20: true, vault: true, pool: false },
    [ROUTER]: { erc20: false, vault: false, pool: false },
    [USDC]: { erc20: true, vault: false, pool: false },
    [QUIET]: { erc20: false, vault: false, pool: false },
  };
  const logs: Record<string, number> = { [TOKEN]: 3, [POOL]: 4, [VAULT]: 9, [ROUTER]: 0, [USDC]: 5000, [QUIET]: 0 };
  return {
    head: async () => 9000,
    hasCode: async (_c, addresses) => new Set(addresses.filter((a) => a !== NOCODE)),
    logCounts: async (_c, addresses) => new Map(addresses.map((a) => [a, logs[a] ?? 0] as [string, number])),
    traits: async (_c, addresses) => new Map(addresses.map((a) => [a, traits[a]] as [string, Traits])),
    txCounts: async (_c, targets, blocks) => {
      assert.ok(!targets.has(USDC) && !targets.has(NOCODE), "only candidate services are scanned for transactions");
      return { counts: new Map([[POOL.toLowerCase(), 12]]), toBlock: 9000 + blocks * 0 };
    },
  };
}

test("readServices keeps contracts in use, with transactions first, and drops tokens, empty and idle ones", async () => {
  const { services, txBlocks, toBlock } = await readServices(fakeReader(), 1, [POOL, VAULT, ROUTER, USDC, QUIET, NOCODE]);
  assert.deepEqual([...services.keys()].sort(), [POOL, VAULT].sort());
  assert.deepEqual(services.get(POOL), { address: POOL, kind: "pool", txs: 12, logs: 4, logBlocks: 10 });
  assert.deepEqual(services.get(VAULT), { address: VAULT, kind: "vault", txs: 0, logs: 9, logBlocks: 10 });
  assert.equal(txBlocks, 30);
  assert.equal(toBlock, 9000);
  assert.deepEqual((await readServices(fakeReader(), 1, [])).services.size, 0);
});

test("the basis is the strongest thing measured on a service", () => {
  assert.equal(basisOf([]), "none");
  assert.equal(basisOf([{ address: VAULT, kind: "vault", txs: 0, logs: 9, logBlocks: 10 }]), "service-logs");
  assert.equal(basisOf([{ address: VAULT, kind: "vault", txs: 0, logs: 9, logBlocks: 10 }, { address: POOL, kind: "pool", txs: 1, logs: 0, logBlocks: 10 }]), "service-transactions");
});

test("the adapter file is read from its host only, over https, within a size cap, without redirects", async () => {
  const calls: string[] = [];
  const get = (async (url: string, init?: RequestInit) => {
    calls.push(`${url}|${init?.redirect}`);
    if (url.endsWith("redirect.js")) return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
    if (url.endsWith("big.js")) return new Response("x".repeat(2000));
    return new Response("module.exports = {}");
  }) as unknown as typeof fetch;
  const resolve = async () => ["185.199.108.133"];
  const url = (name: string) => `https://${ADAPTER_HOST}/p/${name}`;
  assert.equal(await getTextGuarded(url("ok.js"), [ADAPTER_HOST], 1000, resolve, get), "module.exports = {}");
  assert.equal(await getTextGuarded(url("big.js"), [ADAPTER_HOST], 1000, resolve, get), null);
  assert.equal(await getTextGuarded(url("redirect.js"), [ADAPTER_HOST], 1000, resolve, get), null);
  assert.equal(await getTextGuarded("https://evil.example/ok.js", [ADAPTER_HOST], 1000, resolve, get), null);
  assert.equal(await getTextGuarded("http://raw.githubusercontent.com/ok.js", [ADAPTER_HOST], 1000, resolve, get), null);
  assert.equal(await getTextGuarded(url("ok.js"), [ADAPTER_HOST], 1000, async () => ["10.0.0.1"], get), null);
  assert.ok(calls.every((c) => c.endsWith("|manual")));
});

const protocols = [
  { slug: "uni", name: "Uniswap", category: "Dexs", description: "Swap tokens.", chains: ["Ethereum"], address: USDC, chainTvls: { Ethereum: 5e9 } },
  { slug: "vaulty", name: "Vaulty", category: "Yield", description: "Earn.", chains: ["Ethereum"], address: TOKEN, chainTvls: { Ethereum: 4e9 } },
  { slug: "noadapter", name: "No Adapter", category: "Lending", description: "Lend.", chains: ["Ethereum"], address: TOKEN, chainTvls: { Ethereum: 3e9 } },
  { slug: "beyond", name: "Beyond", category: "Dexs", description: "Swap.", chains: ["Ethereum"], address: null, chainTvls: { Ethereum: 1e3 } },
];
const pools = { status: "success", data: [{ chain: "Ethereum", project: "uni", symbol: "WETH-USDC", tvlUsd: 9e8, pool: "p1" }] };

test("services are attached to the largest protocols and their pools, and decide status and basis", async () => {
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url === "https://api.llama.fi/protocols") return Response.json(protocols);
    if (url === "https://yields.llama.fi/pools") return Response.json(pools);
    return new Response("n/a", { status: 402 });
  }) as typeof fetch;
  const adapters: Record<string, string> = { "uni/index.js": `${POOL} ${ROUTER} ${USDC} ${NOCODE}`, "vaulty/index.js": `${VAULT} ${QUIET}` };
// two protocols naming the same busy contract: neither may count it
const BORROWED = "0x514910771AF9Ca656af840dff83E8264EcF986CA";
  const reader = fakeReader();
  const items = await onchainItems(100, {
    reader: () => reader,
    services: { reader: () => reader, fetchText: async (u) => adapters[u.split("/projects/")[1]] ?? null, top: 3 },
  });
  const entries = items.map((i) => normaliseOnchain(i)!);
  const [uni, vaulty, noAdapter, beyond, pool] = entries;

  // the pool and the vault of Uniswap in use; its own token (USDC) is not a service, the idle router is not listed
  assert.deepEqual(uni.services?.map((s) => s.address), [POOL]);
  assert.equal(uni.livenessBasis, "service-transactions");
  assert.equal(uni.status, "live");
  assert.equal(uni.activity?.scope, "service");
  assert.deepEqual(uni.livenessWindow, { txBlocks: 30, toBlock: 9000 });
  assert.ok(uni.activityScore! > 0);

  assert.deepEqual(vaulty.services?.map((s) => s.address), [VAULT]);
  assert.equal(vaulty.livenessBasis, "service-logs");
  assert.equal(vaulty.status, "live");

  // a protocol with no adapter file: only its token was read, and that is not "live"
  assert.equal(noAdapter.services, undefined);
  assert.equal(noAdapter.livenessBasis, "token-logs");
  assert.equal(noAdapter.status, "listed");

  // beyond the top 3, not looked for
  assert.equal(beyond.services, undefined);
  assert.equal(beyond.livenessBasis, "none");

  // a pool shows its venue's basis, labelled as the venue's, and stays listed
  assert.equal(pool.livenessBasis, "service-transactions");
  assert.equal(pool.livenessScope, "venue");
  assert.equal(pool.status, "listed");

  const stats = newOnchainStats();
  for (const e of entries) addOnchain(stats, e);
  assert.deepEqual(stats.bases["1"].counts, { "service-transactions": 2, "service-logs": 1, "token-logs": 1, none: 1 });
  assert.equal(stats.bases["1"].withServices, 2);
  assert.equal(stats.perChain["1"].live, 2);
});

test("without the services option nothing changes except that the basis says what the token showed", async () => {
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url === "https://api.llama.fi/protocols") return Response.json(protocols);
    if (url === "https://yields.llama.fi/pools") return Response.json(pools);
    return new Response("n/a", { status: 402 });
  }) as typeof fetch;
  const reader = fakeReader();
  const items = await onchainItems(100, { reader: () => reader });
  const [uni] = items.map((i) => normaliseOnchain(i)!);
  assert.equal(uni.services, undefined);
  assert.equal(uni.status, "listed");
  assert.equal(uni.livenessBasis, "token-logs");
});

test("an address two protocols both name counts for neither, and a protocol keeps its ten busiest", async () => {
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url === "https://api.llama.fi/protocols") return Response.json(protocols);
    if (url === "https://yields.llama.fi/pools") return Response.json(pools);
    return new Response("n/a", { status: 402 });
  }) as typeof fetch;
  // two protocols naming the same busy contract: neither may count it
  const BORROWED = "0x514910771AF9Ca656af840dff83E8264EcF986CA";
  const many = Array.from({ length: 14 }, (_, i) => getAddress(`0x${(i + 1).toString(16).padStart(40, "c")}` as `0x${string}`));
  const base = fakeReader();
  const reader: ServiceReader = {
    ...base,
    logCounts: async (_c, addresses) => new Map(addresses.map((a) => [a, many.includes(a as `0x${string}`) ? 2 + many.indexOf(a as `0x${string}`) : 4] as [string, number])),
    traits: async (_c, addresses) => new Map(addresses.map((a) => [a, { erc20: false, vault: false, pool: true }] as [string, Traits])),
    txCounts: async () => ({ counts: new Map(), toBlock: 9000 }),
  };
  const files: Record<string, string> = {
    "uni/index.js": `${POOL} ${BORROWED} ${many.join(" ")}`,
    "vaulty/index.js": `${VAULT} ${BORROWED}`,
  };
  const items = await onchainItems(100, {
    reader: () => reader,
    services: { reader: () => reader, fetchText: async (u) => files[u.split("/projects/")[1]] ?? null, top: 3 },
  });
  const [uni, vaulty] = items;
  const addresses = (i: typeof uni) => (i.kind === "protocol" ? (i.services ?? []).map((s) => s.address) : []);
  assert.ok(!addresses(uni).includes(BORROWED) && !addresses(vaulty).includes(BORROWED));
  assert.ok(uni.kind === "protocol" && (uni.services?.length ?? 0) <= 10);
  assert.ok(uni.kind === "protocol" && uni.services!.length === 10, "the ten busiest of the fifteen");
});

