// Side by side: what OrganicRanker published for an epoch, the same recomputed from public inputs,
// and the latency-first ranking of the same members on the same probes.
import type { Address, Hex } from "viem";
import type { Inputs } from "./inputs.ts";
import { type Weighted, reproduceOrganic } from "./organic.ts";
import { type LatencyRanking, AVAILABILITY_FLOOR_BPS, latencyFirst } from "./latency.ts";

export type Comparison = {
  /** The intent's name if known, else its hash. */
  intent: string;
  intentHash: Hex;
  /** The epoch the ranking was in force for; it was made from the probes of `epoch - 1`. */
  epoch: bigint;
  probeEpoch: bigint;
  members: Address[];
  organic: {
    /** What `OrganicRanker` emitted, best first. */
    published: Weighted[];
    /** The same, recomputed from the public inputs alone. */
    recomputed: Weighted[];
    reproduced: boolean;
  };
  latencyFirst: LatencyRanking;
  /** Whether the two put the same provider first; null if either ranks nobody. */
  sameTop: boolean | null;
};

export type Options = { availabilityFloorBps?: number; epochs?: { from?: bigint; to?: bigint } };

export function compare(inputs: Inputs, options: Options = {}): Comparison[] {
  const { rows, members } = reproduceOrganic(inputs);
  const { from = 0n, to = (1n << 64n) - 1n } = options.epochs ?? {};
  const out: Comparison[] = [];
  for (const row of rows) {
    if (row.epoch < from || row.epoch > to) continue;
    const reveals = inputs.revealed.filter((r) => r.epoch === row.epoch - 1n);
    const alt = latencyFirst(members.get(`${row.intent}:${row.epoch}`)!, reveals, (a) => inputs.clusters[a.toLowerCase()] ?? 0n, options.availabilityFloorBps ?? AVAILABILITY_FLOOR_BPS);
    const top = row.published[0]?.provider;
    out.push({
      intent: inputs.intents[row.intent] ?? row.intent,
      intentHash: row.intent,
      epoch: row.epoch,
      probeEpoch: row.epoch - 1n,
      members: row.members,
      organic: { published: row.published, recomputed: row.recomputed, reproduced: row.matches },
      latencyFirst: alt,
      sameTop: top && alt.ranking[0] ? top.toLowerCase() === alt.ranking[0].provider.toLowerCase() : null,
    });
  }
  return out;
}
