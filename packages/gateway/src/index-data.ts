// The search index as published by the indexer (entries.jsonl), rebuilt into the committed tree.
// Leaves are recomputed from the entries, never taken from the file.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Entry } from "@ether8/indexer/entry";
import { STATUS_CODE, buildTree, entryHash, leafHash } from "@ether8/indexer/merkle";
import type { Hex } from "viem";

export type Proven = {
  intent: string;
  endpoint: string;
  status: number;
  entryHash: Hex;
  leaf: Hex;
  proof: Hex[];
};

export type IndexData = {
  root: Hex;
  count: number;
  /** The routable entry for an intent: the live entry with the lowest key, with its proof. */
  entryFor(intent: string): Proven | null;
};

export type Row = Entry & { key: string; leaf?: string };

export function buildIndex(rows: Row[]): IndexData {
  const items = rows.map(({ key, leaf: _leaf, ...entry }) => ({ key, entry: entry as Entry, leaf: leafHash(entry as Entry) }));
  const tree = buildTree(items);
  const live = new Map<string, { key: string; entry: Entry }>();
  for (const { key, entry } of items) {
    if (!entry.intent || entry.status !== "live") continue;
    const seen = live.get(entry.intent);
    if (!seen || key < seen.key) live.set(entry.intent, { key, entry });
  }
  return {
    root: tree.root,
    count: items.length,
    entryFor(intent) {
      const hit = live.get(intent);
      if (!hit) return null;
      const { leaf, proof } = tree.proof(hit.key)!;
      return {
        intent,
        endpoint: hit.entry.endpoint,
        status: STATUS_CODE[hit.entry.status],
        entryHash: entryHash(hit.entry),
        leaf,
        proof,
      };
    },
  };
}

export function parseEntries(text: string): Row[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

/** An index directory as the indexer writes it, with the published files kept verbatim. */
export type IndexFiles = { index: IndexData; rootJson: string; entries: string };

/**
 * Load `entries.jsonl` and `root.json` from `dir`. Refuses an incomplete crawl, and a root.json
 * whose root or count is not what the entries rebuild to.
 */
export async function loadIndexDir(dir: string): Promise<IndexFiles> {
  const [entries, rootJson] = await Promise.all([readFile(join(dir, "entries.jsonl"), "utf8"), readFile(join(dir, "root.json"), "utf8")]);
  const meta = JSON.parse(rootJson) as { root?: string; count?: number; incomplete?: boolean };
  if (meta.incomplete !== false) throw new Error("root.json is not a complete crawl");
  const index = buildIndex(parseEntries(entries));
  if (meta.root !== index.root || meta.count !== index.count) {
    throw new Error(`root.json (${meta.root}, ${meta.count}) does not match entries.jsonl (${index.root}, ${index.count})`);
  }
  return { index, rootJson, entries };
}
