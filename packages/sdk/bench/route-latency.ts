// A full `route` on the deployed tree, in one of two comparisons. Reads only; the "call" is the
// chosen target, so nothing is paid or sent to a provider.
//   node bench/route-latency.ts [n] cache   with and without the resolve cache (default)
//   node bench/route-latency.ts [n] verify  providers checked one after the other (the loop `route`
//                                           had before it checked them together, kept below) against
//                                           `route` itself, the cache on in both
// Environment: SEPOLIA_RPC_URL, ENS_UNIVERSAL_RESOLVER, ERC8004_IDENTITY_REGISTRY, PROVIDERBOOK_ADDRESS, ROOT_LABEL.
// The alarm feed is a stand-in on 127.0.0.1 that reports a watcher current to the head and no alarm,
// so the feed leg costs a local HTTP round trip: a watcher elsewhere adds its network time to both
// series alike. Samples alternate and are spaced, so a drifting RPC hits both.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type Address, type PublicClient, createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { AlarmFeed } from "../src/alarms.ts";
import { ResolveCache } from "../src/cache.ts";
import { resolve } from "../src/resolve.ts";
import { type Attempt, CircuitBreaker, route, type Routed } from "../src/route.ts";
import { type Verified, buyerContext, chainDirectory, verifyProvider } from "../src/verify.ts";

const n = Number(process.argv[2] ?? 30);
const mode = process.argv[3] ?? "cache";
if (mode !== "cache" && mode !== "verify") throw new Error("the mode is cache or verify");
const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const rpcUrl = env("SEPOLIA_RPC_URL");
const universalResolver = env("ENS_UNIVERSAL_RESOLVER") as Address;
const identityRegistry = env("ERC8004_IDENTITY_REGISTRY") as Address;
const rootName = `${env("ROOT_LABEL")}.eth`;
const intent = "swap-eth-usd";
const config = { rpcUrl, universalResolver };

const client = createPublicClient({ chain: sepolia, transport: http(rpcUrl, { retryCount: 5 }), ccipRead: false }) as PublicClient;
const title = await resolve(`best.${intent}.${rootName}`, config);
if (title.state !== "live") throw new Error(`the title is ${title.state}`);

// the watcher stand-in: current to the head, no alarm, covering the routed providers
let processed = Number(await client.getBlockNumber());
const refreshHead = setInterval(() => void client.getBlockNumber().then((b) => (processed = Number(b))).catch(() => {}), 2_000);
const server = createServer((_, response) => {
  response.end(
    JSON.stringify({
      events: [],
      next: 0,
      status: { instanceId: "stand-in", resumedFrom: processed, lastProcessedBlock: processed, lastProcessedAt: Date.now() },
      coverage: { providers: title.providers.map((p) => ({ address: p.address, label: "", resolver: p.address })), intents: [intent] },
    }),
  );
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const feedUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const alarms = new AlarmFeed(feedUrl, { head: () => client.getBlockNumber({ cacheTime: 0 }) });
const verify = buyerContext({
  client,
  universalResolver,
  rootName,
  identityRegistry,
  alarms,
  directory: chainDirectory(client, { providerBook: env("PROVIDERBOOK_ADDRESS") as Address, identityRegistry, universalResolver, rootName, labels: ["alpha", "beta"] }),
  now: async () => (await client.getBlock()).timestamp,
});
let cacheReads = 0;
const cache = new ResolveCache(config, { alarms, read: (query, c) => (cacheReads++, resolve(query, c)) });

const once = (cached: boolean) =>
  route({ intent, resolver: config, cache: cached ? cache : undefined, verify, breaker: new CircuitBreaker(), call: async (target) => target });

/**
 * `route` as it was before its providers were checked together: the same steps, one provider at a
 * time, chain time read for each. Only here, to measure the difference.
 */
async function sequential(): Promise<Routed<unknown>> {
  const attempts: Attempt[] = [];
  await alarms.refresh();
  const answer = await cache.resolve(`best.${intent}.${rootName}`);
  if (answer.state !== "live") throw new Error(`the title is ${answer.state}`);
  const eligible: Verified[] = [];
  for (const { address } of answer.providers) {
    const v = await verifyProvider(verify, answer, address);
    if (v.ok) eligible.push(v);
    else attempts.push({ provider: address, outcome: "refused", check: v.check, reason: v.reason });
  }
  if (eligible.length === 0) return { ok: false, reason: "no_candidate", detail: "none passed", attempts };
  return { ok: true, provider: eligible[0].provider, name: eligible[0].name, title: answer.name, result: eligible[0], attempts };
}

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
const report = (label: string, samples: number[]) => {
  const s = [...samples].sort((a, b) => a - b);
  console.log(`${label.padEnd(18)} n=${s.length} p50 ${pct(s, 50).toFixed(1)} ms  p95 ${pct(s, 95).toFixed(1)} ms  min ${s[0].toFixed(1)}  max ${s[s.length - 1].toFixed(1)}`);
};

try {
  // one route of each kind first: the consents and the directory are cached by the buyer's context
  // either way, and the cache holds its answer
  const [first, second]: [string, () => ReturnType<typeof once>][] =
    mode === "cache" ? [["route, no cache", () => once(false)], ["route, cache", () => once(true)]] : [["sequential, cache", sequential], ["concurrent, cache", () => once(true)]];
  for (const [, run] of [first, second]) if (!(await run()).ok) throw new Error("the warm-up route failed");
  const readsBefore = cacheReads;
  const samples: [number[], number[]] = [[], []];
  const failed: string[] = [];
  for (let i = 0; i < n; i++) {
    // the order within a pair alternates, so neither series always goes first
    for (const k of i % 2 === 0 ? [0, 1] : [1, 0]) {
      const [label, run] = k === 0 ? first : second;
      const start = performance.now();
      const routed = await run();
      samples[k].push(performance.now() - start);
      if (!routed.ok) failed.push(`${label}: ${routed.reason}`);
      await new Promise((done) => setTimeout(done, 250));
    }
  }
  report(first[0], samples[0]);
  report(second[0], samples[1]);
  console.log(`cache reads during the samples: ${cacheReads - readsBefore} (the misses; each is one cold resolve)`);
  console.log(`failed routes: ${failed.length}${failed.length ? ` (${[...new Set(failed)].join("; ")})` : ""}`);
} finally {
  clearInterval(refreshHead);
  server.close();
}
