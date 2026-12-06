// The watcher's command line. Settings come from the environment (never printed):
//   node src/cli.ts follow  [--out dir] [--port 8787] [--source rpc|trace] [--rpc url] [--planned file]
//   node src/cli.ts backfill --from N --to M [--out dir] [--source rpc|trace] [--rpc url] [--planned file]
//   node src/cli.ts ack --target <alarm id or tx hash> [--note text] [--out dir] [--url http://127.0.0.1:8787]
// `follow` resumes after the cursor in --out, writes a fresh acknowledgement token to
// <out>/ack.token (mode 600) and serves the feed. `ack` goes through that running watcher with the
// token. Planned operator calls (default <out>/planned.json): { "calls": [{ "tx": "0x…" } or
// { "to": "0x…", "selector": "0x…", "argsHash": "0x…", "expires": <unix seconds> }] }.
// Environment: SEPOLIA_RPC_URL (it must serve eth_getBlockAccessList for --source rpc),
// ORGANIC_RANKER_ADDRESS, ENSV2_ETH_REGISTRY, ROOT_LABEL, INTENTS, ENS_VERIFIABLE_FACTORY, and
// optionally ROUTE_HOOK, ETHER8_FROM_BLOCK (scan of provider claims), PROVIDER_LABELS,
// CCA_AUCTIONS (address[:interval seconds], comma separated).
import { mkdirSync } from "node:fs";
import { parseArgs } from "node:util";
import { type Address, type PublicClient, createPublicClient, http } from "viem";
import { readFileSync } from "node:fs";
import { AlarmStore, ackRemote, createToken, serve } from "./alarms.ts";
import { jsonRpc, rpcBalSource, traceBalSource } from "./bal.ts";
import { type TreeConfig, missingMembers, watchSet } from "./tree.ts";
import { TimingLog, Watcher, plannedCalls } from "./watcher.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string", default: "out" },
    port: { type: "string" },
    source: { type: "string", default: "rpc" },
    rpc: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    target: { type: "string" },
    note: { type: "string", default: "" },
    url: { type: "string", default: "http://127.0.0.1:8787" },
    planned: { type: "string" },
  },
});

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value.trim();
};
const optional = (name: string) => process.env[name]?.trim() || undefined;

export function treeConfig(): TreeConfig {
  return {
    ranker: env("ORGANIC_RANKER_ADDRESS") as Address,
    ethRegistry: env("ENSV2_ETH_REGISTRY") as Address,
    rootLabel: env("ROOT_LABEL"),
    intents: env("INTENTS").split(","),
    verifiableFactory: env("ENS_VERIFIABLE_FACTORY") as Address,
    routeHook: optional("ROUTE_HOOK") as Address | undefined,
    labels: optional("PROVIDER_LABELS")?.split(","),
    claimedFromBlock: optional("ETHER8_FROM_BLOCK") ? BigInt(env("ETHER8_FROM_BLOCK")) : undefined,
    auctions: optional("CCA_AUCTIONS")
      ?.split(",")
      .map((a) => {
        const [address, period] = a.split(":");
        return { address: address as Address, period: period ? Number(period) : undefined };
      }),
  };
}

const json = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));

async function main() {
  const command = positionals[0];
  mkdirSync(values.out!, { recursive: true });
  const tokenPath = `${values.out}/ack.token`;
  if (command === "ack") {
    const token = readFileSync(tokenPath, "utf8").trim();
    console.log(json(await ackRemote(values.url!, token, values.target ?? "", values.note)));
    return;
  }
  const store = new AlarmStore(`${values.out}/alarms.jsonl`);
  const url = values.rpc ?? env("SEPOLIA_RPC_URL");
  const request = jsonRpc(url);
  const client = createPublicClient({ transport: http(url, { retryCount: 3 }) }) as PublicClient;
  const cfg = treeConfig();
  const { tree, set } = await watchSet(client, cfg);
  // later reloads keep the names found so far and scan only the blocks since
  let scanned = await client.getBlockNumber();
  const labels = new Set([...(cfg.labels ?? []), ...tree.providers.map((p) => p.label)]);
  const reload = async () => {
    const head = await client.getBlockNumber();
    const next = await watchSet(client, { ...cfg, labels: [...labels], claimedFromBlock: cfg.claimedFromBlock === undefined ? undefined : scanned + 1n });
    scanned = head;
    for (const p of next.tree.providers) labels.add(p.label);
    return next.set;
  };
  const missing = await missingMembers(client, tree, cfg.intents);
  console.error(
    json({
      source: values.source,
      watched: set.watched.size,
      providers: tree.providers.map((p) => p.label),
      timing: set.timing.map((t) => t.name),
      unnamedMembers: missing,
    }),
  );
  if (missing.length > 0) console.error("routed providers without a known name are not watched: set PROVIDER_LABELS");

  const source = values.source === "trace" ? traceBalSource(request) : rpcBalSource(request);
  let current = set;
  const watcher = new Watcher({
    source,
    request,
    store,
    set,
    planned: plannedCalls(values.planned ?? `${values.out}/planned.json`, () => current.operator),
    timing: new TimingLog(values.out!),
    reload: async () => (current = await reload()),
  });
  watcher.on("alarm", (a) => console.log(json(a)));
  watcher.on("notice", (a) => console.log(json(a)));
  watcher.on("fault", (e: Error) => console.error(`fault: ${e.message}`));

  if (command === "backfill") {
    const from = BigInt(values.from ?? "");
    const to = values.to ? BigInt(values.to) : BigInt((await request("eth_blockNumber", [])) as string) - 2n;
    let touched = 0;
    let balMs = 0;
    const reports = await watcher.run(from, to, (r) => {
      balMs += r.balMs;
      if (r.touched) touched++;
    });
    console.error(
      json({ blocks: reports.length, touched, alarms: reports.reduce((n, r) => n + r.alarms.length, 0), meanBalMs: Math.round(balMs / reports.length) }),
    );
  } else if (command === "follow") {
    if (values.port) await serve(store, Number(values.port), { token: createToken(tokenPath) });
    await watcher.follow({ from: values.from ? BigInt(values.from) : undefined });
  } else {
    throw new Error("usage: cli.ts follow|backfill|ack …");
  }
}

main().catch((error: unknown) => {
  // viem's long messages can carry the RPC URL
  const message = error instanceof Error ? ((error as { shortMessage?: string }).shortMessage ?? error.message) : String(error);
  console.error(message.replace(/https?:\/\/\S+/g, "<rpc>"));
  process.exit(1);
});
