// Cold resolve against cache hit, on the deployed tree. Run from the repo root's environment:
//   node bench/resolve-latency.ts [n]
// Environment: SEPOLIA_RPC_URL, ENS_UNIVERSAL_RESOLVER. Reads only; nothing is sent.
// Each cold sample is a fresh `resolve` (the same read a cache miss makes); each hit is the same
// query asked of a cache that holds its live answer. A name that is not live is reported, not timed.
import { ResolveCache } from "../src/cache.ts";
import { type Address } from "viem";
import { resolve } from "../src/resolve.ts";

const n = Number(process.argv[2] ?? 30);
const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const config = { rpcUrl: env("SEPOLIA_RPC_URL"), universalResolver: env("ENS_UNIVERSAL_RESOLVER") as Address, search: true };

/** Nearest-rank percentile of a sorted list. */
const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
const stats = (samples: number[]) => {
  const s = [...samples].sort((a, b) => a - b);
  return { n: s.length, p50: pct(s, 50), p95: pct(s, 95), min: s[0], max: s[s.length - 1] };
};
const ms = (v: number) => (v >= 1 ? `${v.toFixed(1)} ms` : `${(v * 1000).toFixed(1)} µs`);
const line = (label: string, s: ReturnType<typeof stats>) =>
  console.log(`${label.padEnd(28)} n=${s.n} p50 ${ms(s.p50)}  p95 ${ms(s.p95)}  min ${ms(s.min)}  max ${ms(s.max)}`);

async function timed<T>(work: () => Promise<T>): Promise<[number, T]> {
  const start = performance.now();
  const result = await work();
  return [performance.now() - start, result];
}

// the canonical title, and a misspelling that only the search gateway can read
for (const query of ["best.swap-eth-usd.ether8.eth", "swpa-eth-usd.ether8.eth"]) {
  const cold: number[] = [];
  let state = "";
  for (let i = 0; i < n; i++) {
    const [t, answer] = await timed(() => resolve(query, config));
    cold.push(t);
    state = answer.state;
    await new Promise((done) => setTimeout(done, 250));
  }
  if (state !== "live") {
    console.log(`${query}: ${state}, not timed`);
    continue;
  }
  const cache = new ResolveCache(config);
  await cache.resolve(query);
  const hit: number[] = [];
  for (let i = 0; i < n; i++) hit.push((await timed(() => cache.resolve(query)))[0]);
  console.log(query);
  line("  cold resolve", stats(cold));
  line("  cache hit", stats(hit));
}
