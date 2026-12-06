// The titles of every intent: who holds each one and how traffic is split, read live.
import "server-only";
import { DICTIONARY } from "@ether8/names";
import { checkAnswer } from "@ether8/names/answer";
import { type Address, namehash } from "viem";
import { aliasesAbi } from "./abi";
import { client } from "./chain";
import { type Weight, decodeUint, decodeWeights, readMany } from "./records";
import type { Tree } from "./tree";

/** The qualifiers the site follows for every intent: three organic ones and the sponsored one. */
export const TITLE_QUALIFIERS = ["best", "cheapest", "second", "featured"] as const;

export const TITLE_SPEC = {
  text: ["status", "canonical", "root", "ranking", "rankingRule", "epoch", "claimed", "search"],
  data: ["weights", "validUntil"],
  addr: true,
} as const;

export type Title = {
  name: string;
  qualifier: string;
  family: "organic" | "sponsored";
  reserved: boolean;
  status: string | null;
  ranking: string | null;
  rankingRule: string | null;
  epoch: string | null;
  claimed: string | null;
  holder: Address | null;
  weights: Weight[] | null;
  validUntil: bigint | null;
  /** The client rule from @ether8/names: whether an agent may act on this answer now. */
  verdict: { usable: true; until: bigint } | { usable: false; reason: string };
  error: string | null;
};

export type IntentTitles = { intent: string; titleRegistry: Address; titles: Title[] };

export async function readTitles(tree: Tree): Promise<{ intents: IntentTitles[]; block: bigint; timestamp: bigint }> {
  const c = client();
  const block = await c.getBlock();
  const rows = tree.intents.flatMap(({ intent }) =>
    TITLE_QUALIFIERS.map((qualifier) => ({ intent, qualifier, name: `${qualifier}.${intent}.${tree.rootName}` })),
  );
  const [records, reserved] = await Promise.all([
    readMany(tree.universalResolver, rows.map((r) => r.name), TITLE_SPEC, block.number),
    c.multicall({
      contracts: rows.map((r) => ({
        address: tree.aliases,
        abi: aliasesAbi,
        functionName: "isCanonical" as const,
        args: [namehash(r.name)] as const,
      })),
      allowFailure: true,
      blockNumber: block.number,
    }),
  ]);
  const sponsored = new Set(Object.keys(DICTIONARY.qualifiers.sponsored));
  const titles: Title[] = rows.map((row, i) => {
    const r = records[i];
    const family = sponsored.has(row.qualifier) ? "sponsored" : "organic";
    const base = { name: row.name, qualifier: row.qualifier, family, reserved: reserved[i].result === true } as const;
    if ("error" in r) {
      return {
        ...base,
        status: null,
        ranking: null,
        rankingRule: null,
        epoch: null,
        claimed: null,
        holder: null,
        weights: null,
        validUntil: null,
        verdict: { usable: false, reason: "unreadable" },
        error: r.error,
      };
    }
    const check = checkAnswer(
      { status: r.text.status ?? undefined, root: r.text.root ?? undefined, validUntil: r.data.validUntil ?? undefined },
      block.timestamp,
    );
    return {
      ...base,
      status: r.text.status,
      ranking: r.text.ranking,
      rankingRule: r.text.rankingRule,
      epoch: r.text.epoch,
      claimed: r.text.claimed,
      holder: r.addr,
      weights: decodeWeights(r.data.weights),
      validUntil: decodeUint(r.data.validUntil),
      verdict: check.usable ? { usable: true, until: check.reResolveAt } : { usable: false, reason: check.reason },
      error: null,
    };
  });
  return {
    intents: tree.intents.map(({ intent, titleRegistry }) => ({
      intent,
      titleRegistry,
      titles: titles.filter((_, i) => rows[i].intent === intent),
    })),
    block: block.number,
    timestamp: block.timestamp,
  };
}
