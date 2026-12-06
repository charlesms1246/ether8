import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Hex } from "viem";
import { type Source, entryKey } from "./entry.ts";
import { probe } from "./http.ts";
import { buildTree, leafHash } from "./merkle.ts";
import { cdp } from "./sources/cdp.ts";
import { circle } from "./sources/circle.ts";
import { defillama } from "./sources/defillama.ts";
import { ether8 } from "./sources/ether8.ts";
import { mcp } from "./sources/mcp.ts";
import { agents } from "./sources/agents.ts";
import { onchain } from "./sources/onchain.ts";
import { type AgentStats, type OnchainStats, addAgent, addOnchain, newAgentStats, newOnchainStats } from "./stats.ts";

const SOURCES: Record<string, Source> = { ether8, cdp, circle, mcp, defillama, onchain, agents };
// Our own tree needs an RPC and the ProviderBook address, so it is opt-in: --sources ether8,cdp,...
// List it first so the liveness budget reaches it. The on-chain crawls (onchain: DeFi services on
// Ethereum and Base; agents: ERC-8004 registries on Ethereum, Base and Sepolia) read public RPCs
// for minutes, so they are opt-in too.
const CATALOGUES = ["cdp", "circle", "mcp", "defillama"];

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    sources: { type: "string", default: CATALOGUES.join(",") },
    "max-pages": { type: "string", default: "5" },
    out: { type: "string", default: fileURLToPath(new URL("../out/", import.meta.url)) },
    liveness: { type: "boolean", default: false },
    "liveness-max": { type: "string", default: "50" },
    "allow-partial": { type: "boolean", default: false },
    key: { type: "string" },
  },
});

function count(option: "max-pages" | "liveness-max", min: number): number {
  const n = Number(values[option]);
  if (!Number.isInteger(n) || n < min) throw new Error(`--${option} must be an integer >= ${min}`);
  return n;
}

async function crawl() {
  const names = values.sources.split(",").map((s) => s.trim());
  for (const name of names) if (!SOURCES[name]) throw new Error(`unknown source ${name}`);
  const maxPages = count("max-pages", 1);
  const livenessMax = values.liveness ? count("liveness-max", 0) : 0;
  await mkdir(values.out, { recursive: true });
  // Entries stream to a scratch file; a second pass adds the sources of later duplicates.
  const scratch = join(values.out, "entries.partial.jsonl");
  const out = createWriteStream(scratch);

  const seen = new Map<string, string>();
  const alsoListedBy = new Map<string, string[]>();
  const perSource: Record<string, { fetched: number; kept: number; duplicates: number; crossSource: number; skipped: number; withIntent: number; error?: string }> = {};
  const status = { listed: 0, live: 0 };
  const intents: Record<string, number> = {};
  let probed = 0;
  let onchainStats: OnchainStats | undefined;
  let agentStats: AgentStats | undefined;

  for (const name of names) {
    const s = (perSource[name] = { fetched: 0, kept: 0, duplicates: 0, crossSource: 0, skipped: 0, withIntent: 0 } as (typeof perSource)[string]);
    try {
      for await (const page of SOURCES[name].pages(maxPages)) {
        for (const raw of page) {
          s.fetched++;
          let entry;
          try {
            entry = SOURCES[name].normalise(raw);
          } catch {
            entry = null;
          }
          if (!entry) {
            s.skipped++;
            continue;
          }
          const key = entryKey(entry);
          const keptFrom = seen.get(key);
          if (keptFrom !== undefined) {
            s.duplicates++;
            const others = alsoListedBy.get(key) ?? [];
            if (keptFrom !== name && !others.includes(name)) {
              s.crossSource++;
              alsoListedBy.set(key, [...others, name]);
            }
            continue;
          }
          seen.set(key, name);
          if (probed < livenessMax && entry.endpoint.startsWith("https://")) {
            probed++;
            if (await probe(SOURCES[name].probeKind?.(raw) ?? "get", entry.endpoint)) entry.status = "live";
          }
          s.kept++;
          status[entry.status]++;
          if (entry.source === "onchain") addOnchain((onchainStats ??= newOnchainStats()), entry);
          if (entry.source === "agents") addAgent((agentStats ??= newAgentStats()), entry);
          if (entry.intent) {
            s.withIntent++;
            intents[entry.intent] = (intents[entry.intent] ?? 0) + 1;
          }
          if (!out.write(JSON.stringify({ key, ...entry }) + "\n")) await once(out, "drain");
        }
      }
      // A source that listed nothing readable (no items, or every item unparseable, as after an
      // upstream field rename) is treated as failed, never as an empty catalogue.
      if (s.skipped === s.fetched) throw new Error(`no readable items (${s.fetched} fetched)`);
    } catch (err) {
      s.error = String(err instanceof Error ? err.message : err);
      console.error(`${name}: ${s.error}`);
    }
  }
  out.end();
  await once(out, "finish");

  const leaves: { key: string; leaf: Hex }[] = [];
  const final = createWriteStream(join(values.out, "entries.jsonl"));
  for await (const line of createInterface({ input: createReadStream(scratch) })) {
    const { key, ...entry } = JSON.parse(line);
    entry.sources.push(...(alsoListedBy.get(key) ?? []));
    const leaf = leafHash(entry);
    leaves.push({ key, leaf });
    if (!final.write(JSON.stringify({ key, leaf, ...entry }) + "\n")) await once(final, "drain");
  }
  final.end();
  await once(final, "finish");
  await rm(scratch);

  const { root } = buildTree(leaves);
  const sources = Object.fromEntries(names.map((n) => [n, perSource[n].kept]));
  const withIntent = Object.values(perSource).reduce((sum, s) => sum + s.withIntent, 0);
  const failedSources = names.filter((n) => perSource[n].error !== undefined);
  const rootJson = {
    root,
    count: leaves.length,
    builtAt: new Date().toISOString(),
    sources,
    incomplete: failedSources.length > 0,
    failedSources,
  };
  const stats = { count: leaves.length, perSource, status, withIntent, probed, intents, onchain: onchainStats, agents: agentStats };
  await writeFile(join(values.out, "root.json"), JSON.stringify(rootJson, null, 2) + "\n");
  await writeFile(join(values.out, "stats.json"), JSON.stringify(stats, null, 2) + "\n");
  console.log(JSON.stringify({ ...rootJson, perSource, status, withIntent }, null, 2));
  if (failedSources.length > 0 && !values["allow-partial"]) {
    console.error(`incomplete index: ${failedSources.join(", ")} failed (pass --allow-partial to accept)`);
    process.exitCode = 1;
  }
}

async function proof() {
  if (!values.key) throw new Error("--key is required");
  const leaves: { key: string; leaf: Hex }[] = [];
  const lines = createInterface({ input: createReadStream(join(values.out, "entries.jsonl")) });
  for await (const line of lines) {
    if (!line) continue;
    const { key, leaf: _leaf, ...entry } = JSON.parse(line);
    leaves.push({ key, leaf: leafHash(entry) });
  }
  const tree = buildTree(leaves);
  const result = tree.proof(values.key);
  if (!result) throw new Error(`no entry with key ${values.key}`);
  console.log(JSON.stringify({ root: tree.root, key: values.key, ...result }, null, 2));
}

const command = positionals[0];
if (command === "crawl") await crawl();
else if (command === "proof") await proof();
else {
  console.error("usage: cli.ts crawl [--sources ether8,cdp,circle,mcp,defillama,onchain,agents] [--max-pages N] [--out DIR] [--liveness] [--liveness-max N] [--allow-partial]\n       cli.ts proof --key KEY [--out DIR]");
  process.exitCode = 1;
}
