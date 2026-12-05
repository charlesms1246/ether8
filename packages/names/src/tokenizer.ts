// Deterministic name grammar: `[<qualifier>.]<intent>.<root>`. The intent label is split
// against a published dictionary into one canonical form. Anything that cannot be read in
// exactly one way is "no match"; nothing is ever guessed.
import { ens_normalize } from "@adraffy/ens-normalize";
import published from "../dictionary.json" with { type: "json" };

export type Dictionary = {
  version: number;
  root: string;
  defaultQualifier: string;
  qualifiers: { organic: Record<string, string[]>; sponsored: Record<string, string[]> };
  actions: Record<string, { synonyms: string[]; minAssets: number; maxAssets: number }>;
  assets: Record<string, string[]>;
  attributes: Record<string, string[]>;
  connectors: string[];
};

export const DICTIONARY: Dictionary = published;

export type Family = "organic" | "sponsored";

export type NoMatch =
  | "invalid_name"
  | "untrusted_root"
  | "disallowed_characters"
  | "unknown_intent"
  | "ambiguous_intent";

export type Parsed =
  | { match: true; name: string; qualifier: string; family: Family; intent: string }
  | { match: false; reason: NoMatch };

// Longest intent label that is tokenised; bounds the work done on hostile input.
const MAX_LABEL = 64;

type Token = { kind: "action" | "asset" | "attribute" | "connector"; value: string };

function vocabulary(dict: Dictionary): [string, Token][] {
  const words: [string, Token][] = [];
  const add = (kind: Token["kind"], value: string, synonyms: string[]) => {
    for (const word of [value, ...synonyms]) words.push([word, { kind, value }]);
  };
  for (const [name, action] of Object.entries(dict.actions)) add("action", name, action.synonyms);
  for (const [name, synonyms] of Object.entries(dict.assets)) add("asset", name, synonyms);
  for (const [name, synonyms] of Object.entries(dict.attributes)) add("attribute", name, synonyms);
  for (const word of dict.connectors) add("connector", word, []);
  return words;
}

/** Every way of writing `chunk` as a run of dictionary words. */
function segment(chunk: string, words: [string, Token][]): Token[][] {
  const from: Token[][][] = [];
  from[chunk.length] = [[]];
  for (let i = chunk.length - 1; i >= 0; i--) {
    from[i] = words.flatMap(([word, token]) =>
      chunk.startsWith(word, i) ? from[i + word.length].map((rest) => [token, ...rest]) : [],
    );
  }
  return from[0];
}

/** The canonical intent a token run means, or null if it means none. */
function interpret(tokens: Token[], dict: Dictionary): string | null {
  const actions: string[] = [];
  const assets: string[] = [];
  const attributes: string[] = [];
  for (const [i, { kind, value }] of tokens.entries()) {
    if (kind === "action") actions.push(value);
    else if (kind === "asset") assets.push(value);
    else if (kind === "attribute") attributes.push(value);
    // A connector only ever joins two assets.
    else if (tokens[i - 1]?.kind !== "asset" || tokens[i + 1]?.kind !== "asset") return null;
  }
  if (actions.length !== 1) return null;
  const { minAssets, maxAssets } = dict.actions[actions[0]];
  if (assets.length < minAssets || assets.length > maxAssets) return null;
  const distinct = (list: string[]) => new Set(list).size === list.length;
  if (!distinct(assets) || !distinct(attributes)) return null;
  // Asset order carries direction and is kept; attributes take the dictionary's order.
  const ordered = Object.keys(dict.attributes).filter((name) => attributes.includes(name));
  return [actions[0], ...assets, ...ordered].join("-");
}

function readIntent(label: string, dict: Dictionary): string | NoMatch {
  if (label.length > MAX_LABEL) return "unknown_intent";
  const words = vocabulary(dict);
  // Hyphens are word boundaries.
  let readings: Token[][] = [[]];
  for (const chunk of label.split("-")) {
    const parts = chunk === "" ? [] : segment(chunk, words);
    readings = readings.flatMap((head) => parts.map((tail) => [...head, ...tail]));
  }
  const intents = new Set(readings.map((tokens) => interpret(tokens, dict)).filter((x) => x !== null));
  if (intents.size === 0) return "unknown_intent";
  if (intents.size > 1) return "ambiguous_intent";
  return [...intents][0];
}

/** Unknown qualifiers read as the default organic one, never as a sponsored one. */
function readQualifier(label: string | undefined, dict: Dictionary): { qualifier: string; family: Family } {
  for (const family of ["organic", "sponsored"] as const) {
    for (const [qualifier, synonyms] of Object.entries(dict.qualifiers[family])) {
      if (label === qualifier || (label !== undefined && synonyms.includes(label))) {
        return { qualifier, family };
      }
    }
  }
  return { qualifier: dict.defaultQualifier, family: "organic" };
}

/** Parse a full name into the canonical name it asks for. */
export function parseName(input: string, dict: Dictionary = DICTIONARY): Parsed {
  const fail = (reason: NoMatch): Parsed => ({ match: false, reason });
  let normalized: string;
  try {
    normalized = ens_normalize(input);
  } catch {
    return fail("invalid_name");
  }
  const labels = normalized.split(".");
  const root = dict.root.split(".");
  // Root pinning: the last labels must be exactly the trusted root.
  if (labels.slice(-root.length).join(".") !== dict.root) return fail("untrusted_root");
  const below = labels.slice(0, -root.length);
  if (below.length < 1 || below.length > 2) return fail("invalid_name");
  // Normalisation alone admits other scripts; only ASCII letters, digits and hyphens are served.
  if (!below.every((label) => /^[a-z0-9-]+$/.test(label))) return fail("disallowed_characters");

  const intent = readIntent(below[below.length - 1], dict);
  if (intent === "unknown_intent" || intent === "ambiguous_intent") return fail(intent);
  const { qualifier, family } = readQualifier(below.length === 2 ? below[0] : undefined, dict);
  return { match: true, name: `${qualifier}.${intent}.${dict.root}`, qualifier, family, intent };
}
