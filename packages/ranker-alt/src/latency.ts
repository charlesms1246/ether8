// The alternative ranking: latency first. Among an intent's members, the provider whose probers
// measured the lowest median latency comes first, provided its median availability is above a floor
// and most probers saw a well-formed answer. OrganicRanker instead splits traffic by `score ** k`,
// where the score folds availability and latency into one number; this ranks on one axis, so it
// can disagree, for example for a provider that is a little less available but much faster.
import { type Address, getAddress } from "viem";
import type { Revealed } from "./inputs.ts";

/** A provider's availability, in basis points, below which it is not ranked. */
export const AVAILABILITY_FLOOR_BPS = 9_000;

export type Latency = {
  provider: Address;
  /** Lower median of the probers' p50 latencies, as `ScoreBook` takes a median. */
  latencyP50: number;
  availabilityBps: number;
  reveals: number;
};

export type Skipped = { provider: Address; reason: "no reveals" | "below availability floor" | "malformed answers" | "same cluster as a better provider" };

export type LatencyRanking = {
  /** Fastest first. */
  ranking: Latency[];
  skipped: Skipped[];
  availabilityFloorBps: number;
};

/** The lower median, which is `ScoreBook._median`: the value at (n - 1) / 2 of the sorted ones. */
export const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[(values.length - 1) >> 1];

/**
 * `members` in joining order, `reveals` the reveals of the epoch being judged, `clusterOf` as
 * `ProviderBook.clusterOf` (0 for none). A cluster counts as its fastest member alone.
 */
export function latencyFirst(
  members: readonly Address[],
  reveals: readonly Revealed[],
  clusterOf: (provider: Address) => bigint,
  floorBps = AVAILABILITY_FLOOR_BPS,
): LatencyRanking {
  const ranked: Latency[] = [];
  const skipped: Skipped[] = [];
  for (const m of members) {
    const mine = reveals.filter((r) => r.provider.toLowerCase() === m.toLowerCase());
    const provider = getAddress(m);
    if (mine.length === 0) {
      skipped.push({ provider, reason: "no reveals" });
      continue;
    }
    // as in ScoreBook: the schema counts if most probers said it was well formed
    if (mine.filter((r) => r.schemaOk).length * 2 <= mine.length) {
      skipped.push({ provider, reason: "malformed answers" });
      continue;
    }
    const availabilityBps = median(mine.map((r) => r.availabilityBps));
    if (availabilityBps < floorBps) {
      skipped.push({ provider, reason: "below availability floor" });
      continue;
    }
    ranked.push({ provider, latencyP50: median(mine.map((r) => r.latencyP50)), availabilityBps, reveals: mine.length });
  }
  // fastest first; then the more available; then the one that joined earlier (the sort is stable)
  ranked.sort((a, b) => a.latencyP50 - b.latencyP50 || b.availabilityBps - a.availabilityBps);

  const seen = new Set<bigint>();
  const ranking = ranked.filter((r) => {
    const cluster = clusterOf(r.provider);
    if (cluster === 0n) return true;
    if (seen.has(cluster)) {
      skipped.push({ provider: r.provider, reason: "same cluster as a better provider" });
      return false;
    }
    seen.add(cluster);
    return true;
  });
  return { ranking, skipped, availabilityFloorBps: floorBps };
}
