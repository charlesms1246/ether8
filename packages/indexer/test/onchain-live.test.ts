// Opt-in: reads DefiLlama, the adapters on GitHub and public RPCs. ONCHAIN_LIVE=1 runs it; ONCHAIN_LIVE_TOP
// (default 60) is how many protocols per chain are looked at, ONCHAIN_LIVE_ITEMS (default 400) how many items.
import assert from "node:assert/strict";
import { test } from "node:test";
import { getTextGuarded } from "../src/http.ts";
import { normaliseOnchain, onchainItems, rpcReader, rpcUrl } from "../src/sources/onchain.ts";
import { ADAPTER_HOST, serviceReader } from "../src/sources/services.ts";
import { addOnchain, newOnchainStats } from "../src/stats.ts";

test("live: service contracts and what their liveness was measured on", { skip: process.env.ONCHAIN_LIVE !== "1", timeout: 30 * 60_000 }, async () => {
  const top = Number(process.env.ONCHAIN_LIVE_TOP ?? 60);
  const limit = Number(process.env.ONCHAIN_LIVE_ITEMS ?? 400);
  const started = Date.now();
  const items = await onchainItems(limit, {
    reader: rpcReader,
    log: (line) => console.error(line),
    services: { reader: () => serviceReader(rpcReader(), rpcUrl), fetchText: (url) => getTextGuarded(url, [ADAPTER_HOST]), top },
  });
  const entries = items.map((i) => normaliseOnchain(i)!);
  const stats = newOnchainStats();
  for (const e of entries) addOnchain(stats, e);

  const protocols = entries.filter((e) => e.endpoint !== undefined && e.pool === undefined);
  const withServices = protocols.filter((e) => (e.services?.length ?? 0) > 0);
  console.error(`live run: ${items.length} items (${protocols.length} protocols), top ${top} per chain looked at, ${((Date.now() - started) / 1000).toFixed(0)} s`);
  console.error(`protocols with service contracts in use: ${withServices.length}`);
  console.error(`basis by chain: ${JSON.stringify(stats.bases)}`);
  console.error(`status by chain: ${JSON.stringify(Object.fromEntries(Object.entries(stats.perChain).map(([c, v]) => [c, { listed: v.listed, live: v.live }])))}`);
  for (const e of withServices.slice(0, 12)) {
    console.error(`  ${e.venue}@${e.chainId} ${e.livenessBasis} ${e.services!.map((s) => `${s.kind}:${s.address.slice(0, 10)} tx${s.txs}/log${s.logs}`).join(", ")}`);
  }
  // "live" only ever rests on a service contract
  for (const e of entries) if (e.status === "live") assert.ok(e.livenessBasis === "service-transactions" || e.livenessBasis === "service-logs");
  for (const e of entries) for (const s of e.services ?? []) assert.ok(s.txs > 0 || s.logs > 0);
});
