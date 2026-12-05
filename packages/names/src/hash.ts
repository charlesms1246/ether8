// The dictionary's identity: SHA-256 over the published file's exact bytes.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export function dictionaryHash(): `0x${string}` {
  const bytes = readFileSync(new URL("../dictionary.json", import.meta.url));
  return `0x${createHash("sha256").update(bytes).digest("hex")}`;
}
