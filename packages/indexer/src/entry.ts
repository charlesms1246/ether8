import { createHash } from "node:crypto";
import { DICTIONARY, parseName } from "@ether8/names";

export type Status = "listed" | "live";

export type Entry = {
  source: string;
  // Every catalogue that lists this entry, first-seen source first.
  sources: string[];
  endpoint: string;
  host: string;
  networks: string[];
  price?: { amount: string; asset: string; network: string };
  payTo?: string;
  ioSchemaHash?: string;
  description: string;
  intent: string | null;
  status: Status;
  // Seeded entries are never claimed; a provider claims through onboarding.
  claimed: false;
};

export type Source = {
  name: string;
  pages(maxPages: number): AsyncIterable<unknown[]>;
  normalise(raw: any): Entry | null;
  /** How the entry's endpoint is probed for liveness: "mcp" (POST tools/list) or, by default, "get". */
  probeKind?(raw: any): "get" | "mcp";
};

/** JSON with object keys sorted at every level and undefined members dropped. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v ?? null)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort().filter((k) => obj[k] !== undefined);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function schemaHash(schema: unknown): string | undefined {
  if (schema === undefined || schema === null) return undefined;
  return "0x" + createHash("sha256").update(canonicalJson(schema)).digest("hex");
}

function urlParts(endpoint: string): { host: string; path: string } | null {
  try {
    const url = new URL(endpoint);
    return { host: url.host, path: url.pathname };
  } catch {
    return null;
  }
}

type Fields = Omit<Entry, "host" | "sources" | "status" | "claimed"> & { host?: string };

export function makeEntry(fields: Fields): Entry {
  const host = fields.host ?? urlParts(fields.endpoint)?.host ?? "";
  return { ...fields, host, sources: [fields.source], status: "listed", claimed: false };
}

/**
 * Dedup and Merkle key: `payTo|host+path`, so one paid resource listed by several catalogues
 * merges whatever schema layout each uses. Without a payTo the I/O schema hash separates
 * entries instead. The endpoint stands in for host + path when it is not a URL. Entries from our
 * own tree (source "ether8") also carry the intent in the key.
 */
export function entryKey(entry: Entry): string {
  const parts = urlParts(entry.endpoint);
  const target = parts ? parts.host + parts.path : entry.endpoint;
  // One of our providers serves every intent it joined from the same endpoint: one entry each.
  if (entry.source === "ether8") return `${entry.payTo?.toLowerCase()}|${target}|${entry.intent}`;
  if (entry.payTo) return `${entry.payTo.startsWith("0x") ? entry.payTo.toLowerCase() : entry.payTo}|${target}`;
  return `|${target}|${entry.ioSchemaHash ?? ""}`;
}

type Word = { kind: "action" | "asset" | "attribute"; value: string };

const WORDS = new Map<string, Word>();
for (const [value, { synonyms }] of Object.entries(DICTIONARY.actions)) {
  for (const w of [value, ...synonyms]) WORDS.set(w, { kind: "action", value });
}
for (const [kind, group] of [["asset", DICTIONARY.assets], ["attribute", DICTIONARY.attributes]] as const) {
  for (const [value, synonyms] of Object.entries(group)) {
    for (const w of [value, ...synonyms]) WORDS.set(w, { kind, value });
  }
}

/**
 * Canonical intent read from free text: whole dictionary words only, exactly one action
 * (or the one given), assets in order of first mention up to the action's maximum, then
 * attributes. The label is checked by the names tokenizer; anything it rejects is null.
 * "market" in free text mostly means price or news data, so it is read as an action only in
 * the phrase "prediction market".
 */
export function intentFor(text: string, action?: string): string | null {
  const actions = new Set<string>(action ? [action] : []);
  const assets: string[] = [];
  const attributes = new Set<string>();
  const tokens = text.toLowerCase().split(/[^a-z0-9]+/);
  for (const [i, token] of tokens.entries()) {
    const word = WORDS.get(token);
    if (!word) continue;
    if (word.kind === "action") {
      if (!action && (word.value !== "market" || tokens[i - 1] === "prediction")) actions.add(word.value);
    }
    else if (word.kind === "asset" && !assets.includes(word.value)) assets.push(word.value);
    else if (word.kind === "attribute") attributes.add(word.value);
  }
  if (actions.size !== 1) return null;
  const [only] = actions;
  const max = DICTIONARY.actions[only]?.maxAssets ?? 0;
  const label = [only, ...assets.slice(0, max), ...attributes].join("-");
  const parsed = parseName(`${label}.${DICTIONARY.root}`);
  return parsed.match ? parsed.intent : null;
}
