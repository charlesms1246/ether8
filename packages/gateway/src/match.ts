// The fuzzy layer of the name grammar: the published tokenizer after a bounded spelling correction.
// A query is first read exactly (packages/names). Only if its intent is unknown may action and
// connector words (and organic qualifiers) be misspelt, each by at most a word-length-dependent
// number of edits, and the whole name by at most MAX_EDITS; assets and attributes never are. The corrected name must then parse exactly to one canonical name, and the
// spelling must be close enough (MIN_CONFIDENCE). Anything else is "no match"; nothing is guessed.
import { ens_normalize } from "@adraffy/ens-normalize";
import { DICTIONARY, type Dictionary, parseName } from "@ether8/names";

export const MAX_EDITS = 2;
export const MIN_CONFIDENCE = 0.85;
// The tokenizer's own limit on an intent label, applied before any correction work.
const MAX_LABEL = 64;
// Bounds the number of readings explored for one label.
const MAX_READINGS = 10_000;

export type NoMatchReason =
  | "invalid_name"
  | "untrusted_root"
  | "disallowed_characters"
  | "ambiguous_intent"
  | "ambiguous_qualifier"
  | "unknown_qualifier"
  | "unknown_intent"
  | "too_many_edits"
  | "low_confidence";

export type Matched = {
  match: true;
  /** Canonical name, `<qualifier>.<intent>.<root>`. */
  name: string;
  qualifier: string;
  intent: string;
  /** The query as corrected, before canonicalisation. */
  corrected: string;
  kind: "exact" | "fuzzy";
  edits: number;
  confidence: number;
};

export type MatchResult = Matched | { match: false; reason: NoMatchReason };

/** Optimal-string-alignment distance: insertions, deletions, substitutions, adjacent swaps. */
export function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

/** Edits a dictionary word may carry: none up to 3 letters (eth, usd, to), one up to 7, else two. */
export function allowedEdits(word: string): number {
  return word.length <= 3 ? 0 : word.length <= 7 ? 1 : 2;
}

/**
 * Every dictionary spelling, and whether it may be corrected. Only actions and connectors may: an
 * asset or attribute that looks misspelt is often another real token (reth, ceth and eeth are not
 * weth; usc is not usdc), so it must be spelt exactly.
 */
function spellings(dict: Dictionary): { word: string; editable: boolean }[] {
  const words = new Map<string, boolean>();
  const add = (list: string[], editable: boolean) => list.forEach((w) => words.set(w, (words.get(w) ?? true) && editable));
  for (const [name, { synonyms }] of Object.entries(dict.actions)) add([name, ...synonyms], true);
  dict.connectors.forEach((w) => add([w], true));
  for (const [name, synonyms] of Object.entries(dict.assets)) add([name, ...synonyms], false);
  for (const [name, synonyms] of Object.entries(dict.attributes)) add([name, ...synonyms], false);
  return [...words].sort(([a], [b]) => (a < b ? -1 : 1)).map(([word, editable]) => ({ word, editable }));
}

/**
 * Every way of writing `chunk` as dictionary words, each possibly misspelt, with total edits at most
 * `budget`. Null if there are too many readings to decide.
 */
function readings(chunk: string, words: { word: string; editable: boolean }[], budget: number): { words: string[]; edits: number }[] | null {
  const out: { words: string[]; edits: number }[] = [];
  let overflow = false;
  const walk = (i: number, edits: number, acc: string[]) => {
    if (overflow) return;
    if (i === chunk.length) {
      out.push({ words: acc, edits });
      if (out.length > MAX_READINGS) overflow = true;
      return;
    }
    for (const { word, editable } of words) {
      const k = editable ? Math.min(allowedEdits(word), budget - edits) : 0;
      for (let len = Math.max(1, word.length - k); len <= word.length + k && i + len <= chunk.length; len++) {
        const piece = chunk.slice(i, i + len);
        const d = piece === word ? 0 : k === 0 ? Infinity : editDistance(piece, word);
        // Inside a glued chunk, an edited word must keep its first and last letters, so its edit
        // can't eat into the neighbouring (exact) token: swaprethusd must not read as swap-eth-usd.
        // Known edge: a doubled letter at the seam (swappeth) still reads as swap-eth.
        if (d > 0 && len !== chunk.length && (piece[0] !== word[0] || piece.at(-1) !== word.at(-1))) continue;
        if (d <= k) walk(i + len, edits + d, [...acc, word]);
      }
    }
  };
  walk(0, 0, []);
  return overflow ? null : out;
}

function qualifierWords(dict: Dictionary, family: "organic" | "sponsored"): Map<string, string> {
  const words = new Map<string, string>();
  for (const [q, synonyms] of Object.entries(dict.qualifiers[family])) for (const w of [q, ...synonyms]) words.set(w, q);
  return words;
}

/**
 * A known qualifier is kept. An unknown one within its allowed edits of exactly one organic qualifier
 * is corrected to it; a sponsored qualifier is never reached by correction. An unknown one far from
 * all of them is no match: only an absent qualifier means the default. (The tokenizer itself reads
 * any unknown qualifier as the default; the gateway is stricter.)
 */
function correctQualifier(label: string, dict: Dictionary): { label: string; edits: number } | "ambiguous" | "unknown" {
  const organic = qualifierWords(dict, "organic");
  if (organic.has(label) || qualifierWords(dict, "sponsored").has(label)) return { label, edits: 0 };
  let best = Infinity;
  const targets = new Map<string, string>();
  for (const [word, qualifier] of organic) {
    const d = editDistance(label, word);
    if (d > Math.min(allowedEdits(word), MAX_EDITS)) continue;
    if (d < best) {
      best = d;
      targets.clear();
    }
    if (d === best) targets.set(qualifier, word);
  }
  if (targets.size === 0) return "unknown";
  if (targets.size > 1) return "ambiguous";
  return { label: [...targets.values()][0], edits: best };
}

const letters = (labels: string[]) => labels.join("").replaceAll("-", "").length;

/** Match a full name (`[<qualifier>.]<intent>.<root>`) to the canonical name it most likely means. */
export function matchName(input: string, dict: Dictionary = DICTIONARY): MatchResult {
  const exact = parseName(input, dict);
  if (!exact.match && exact.reason !== "unknown_intent" && exact.reason !== "ambiguous_intent") {
    return exact;
  }
  // parseName has accepted the name's shape, so normalisation succeeds and the labels are plain.
  const labels = ens_normalize(input).split(".");
  const below = labels.slice(0, labels.length - dict.root.split(".").length);
  const intentLabel = below[below.length - 1];
  if (below.some((label) => label.length > MAX_LABEL)) return { match: false, reason: "unknown_intent" };
  let qualifierLabel = below.length === 2 ? below[0] : undefined;

  let edits = 0;
  if (qualifierLabel !== undefined) {
    const q = correctQualifier(qualifierLabel, dict);
    if (q === "ambiguous") return { match: false, reason: "ambiguous_qualifier" };
    if (q === "unknown") return { match: false, reason: "unknown_qualifier" };
    qualifierLabel = q.label;
    edits += q.edits;
  }
  const prefix = qualifierLabel === undefined ? "" : `${qualifierLabel}.`;
  const total = letters(below);
  const result = (corrected: string, intentEdits: number): MatchResult => {
    const parsed = parseName(`${corrected}.${dict.root}`, dict);
    if (!parsed.match) return { match: false, reason: parsed.reason as NoMatchReason };
    const all = edits + intentEdits;
    if (all > MAX_EDITS) return { match: false, reason: "too_many_edits" };
    const confidence = 1 - all / total;
    if (confidence < MIN_CONFIDENCE) return { match: false, reason: "low_confidence" };
    const { name, qualifier, intent } = parsed;
    return { match: true, name, qualifier, intent, corrected, kind: all === 0 ? "exact" : "fuzzy", edits: all, confidence };
  };

  // An exact reading that is ambiguous stays ambiguous: correction never picks between readings.
  const direct = parseName(`${prefix}${intentLabel}.${dict.root}`, dict);
  if (direct.match || direct.reason === "ambiguous_intent") return result(`${prefix}${intentLabel}`, 0);

  // Correct the intent label chunk by chunk; hyphens stay word boundaries.
  const words = spellings(dict);
  const budget = MAX_EDITS - edits;
  let combos: { words: string[]; edits: number }[] = [{ words: [], edits: 0 }];
  for (const chunk of intentLabel.split("-").filter((c) => c !== "")) {
    const options = readings(chunk, words, budget);
    if (options === null) return { match: false, reason: "ambiguous_intent" };
    combos = combos.flatMap((head) =>
      options.filter((o) => head.edits + o.edits <= budget).map((o) => ({ words: [...head.words, ...o.words], edits: head.edits + o.edits })),
    );
    if (combos.length > MAX_READINGS) return { match: false, reason: "ambiguous_intent" };
  }

  // The fewest edits win; two intents at the fewest edits are ambiguous.
  const byIntent = new Map<string, { corrected: string; edits: number }>();
  for (const combo of combos) {
    if (combo.edits === 0) continue;
    const corrected = `${prefix}${combo.words.join("-")}`;
    const parsed = parseName(`${corrected}.${dict.root}`, dict);
    if (!parsed.match) continue;
    const seen = byIntent.get(parsed.intent);
    if (!seen || combo.edits < seen.edits || (combo.edits === seen.edits && corrected < seen.corrected)) {
      byIntent.set(parsed.intent, { corrected, edits: combo.edits });
    }
  }
  if (byIntent.size === 0) return { match: false, reason: "unknown_intent" };
  const fewest = Math.min(...[...byIntent.values()].map((v) => v.edits));
  const best = [...byIntent.values()].filter((v) => v.edits === fewest);
  if (best.length > 1) return { match: false, reason: "ambiguous_intent" };
  return result(best[0].corrected, best[0].edits);
}
