// Client rules for a resolved record: when it may be used, and when to resolve again.
import { DICTIONARY } from "./tokenizer.ts";

export type AnswerRecord = {
  /** text("status") */
  status?: string;
  /** text("root") */
  root?: string;
  /** data("validUntil"): abi.encode(uint64), as 0x-prefixed hex */
  validUntil?: string;
};

export type Answer =
  | { usable: true; reResolveAt: bigint }
  | { usable: false; reason: "not_live" | "untrusted_root" | "no_validity" | "expired" };

function decodeUint64(data: string | undefined): bigint | null {
  // One 32-byte word whose upper 24 bytes are zero.
  if (!data || !/^0x0{48}[0-9a-fA-F]{16}$/.test(data)) return null;
  return BigInt(data);
}

/**
 * Decide whether an answer may be acted on at `now` (seconds, chain time). Never pay on an
 * answer that is not usable. A usable one must be resolved again from `reResolveAt`.
 */
export function checkAnswer(record: AnswerRecord, now: bigint, root: string = DICTIONARY.root): Answer {
  if (record.status !== "live") return { usable: false, reason: "not_live" };
  if (record.root !== root) return { usable: false, reason: "untrusted_root" };
  const validUntil = decodeUint64(record.validUntil);
  if (validUntil === null) return { usable: false, reason: "no_validity" };
  if (now >= validUntil) return { usable: false, reason: "expired" };
  return { usable: true, reResolveAt: validUntil };
}
