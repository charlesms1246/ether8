// Validates what was typed before anything reads the chain: ENS-normalised, at most 255
// characters with labels of 1 to 63 bytes, and under the root. Pure: no RPC, no gateway.
import { ens_normalize } from "@adraffy/ens-normalize";
import { DICTIONARY, parseName } from "@ether8/names";

export const MAX_NAME = 255;
export const MAX_LABEL = 63;

export type Query =
  | { ok: true; name: string; /** The name is exactly a canonical name, so it may be cached. */ canonical: boolean }
  | { ok: false; message: string };

export function validateQuery(raw: string): Query {
  const typed = raw.trim().replace(/\.+$/, "");
  if (!typed) return { ok: false, message: "Type a name to resolve." };
  // Bound the work before normalising: a valid name can never be longer than this.
  if (typed.length > MAX_NAME) return { ok: false, message: `A name is at most ${MAX_NAME} characters.` };
  let normalized: string;
  try {
    normalized = ens_normalize(typed);
  } catch (error) {
    const why = error instanceof Error ? error.message.split("\n")[0].slice(0, 120) : "not a valid ENS name";
    return { ok: false, message: `Not a valid ENS name (${why}).` };
  }
  const root = DICTIONARY.root;
  let name = normalized;
  if (name !== root && !name.endsWith(`.${root}`)) {
    // A name under another parent is refused; anything else is read as relative to the root.
    if (/\.eth$/.test(name) || name === "eth") return { ok: false, message: `Only names under ${root} are resolved here.` };
    name = `${name}.${root}`;
  }
  if (name.length > MAX_NAME) return { ok: false, message: `A name is at most ${MAX_NAME} characters.` };
  const encoder = new TextEncoder();
  for (const label of name.split(".")) {
    const size = encoder.encode(label).length;
    if (size === 0) return { ok: false, message: "A name cannot have an empty label." };
    if (size > MAX_LABEL) return { ok: false, message: `Each label is at most ${MAX_LABEL} bytes.` };
  }
  const parsed = parseName(name);
  return { ok: true, name, canonical: parsed.match && parsed.name === name };
}
