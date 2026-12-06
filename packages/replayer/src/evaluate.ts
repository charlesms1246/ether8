// W10 offline evaluation: how well each published organic ranking predicted the probes of the epoch
// it was in force, and how the routed orders ended. Pure: events in, report out.
import type { Event } from "./replay.ts";

export type EpochEval = {
  intent: string;
  epoch: bigint;
  /** NDCG of the published order (largest weight first) against the scores probed in that epoch;
   *  null when none of them was scored (the epoch is not closed yet, or probing was down). */
  ndcg: number | null;
  /** The top published provider also scored highest among the published; null as for `ndcg`. */
  topHeld: boolean | null;
  /** Published providers that got no score in that epoch: an outage or a bench, not a ranking error. */
  unscored: number;
};

export type ProviderOutcome = {
  routed: number;
  released: number;
  burned: number;
  refunded: number;
  /** Released over settled (released, burned or refunded); null before any order settles. */
  successRate: number | null;
  /** Blocks from routing to delivery, median over delivered orders; null if none. */
  deliveryBlocksP50: number | null;
};

export type Evaluation = { epochs: EpochEval[]; providers: Record<string, ProviderOutcome> };

const key = (a: string): string => a.toLowerCase();

/** DCG with gain = score and the usual log2 discount, over scores already in rank order. */
const dcg = (scores: readonly number[]): number => scores.reduce((sum, s, i) => sum + s / Math.log2(i + 2), 0);

export function ndcg(rankedScores: readonly number[]): number {
  const ideal = dcg([...rankedScores].sort((a, b) => b - a));
  return ideal === 0 ? 0 : dcg(rankedScores) / ideal;
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * `ranker` holds the ranker's `Published` events, `scores` ScoreBook's `Scored` events and `hook`
 * RouteHook's order events, each in chain order.
 */
export function evaluate(ranker: readonly Event[], scores: readonly Event[], hook: readonly Event[]): Evaluation {
  const scored = new Map<string, number>(); // `${epoch}:${provider}` → score
  for (const e of scores) if (e.name === "Scored") scored.set(`${e.args.epoch}:${key(e.args.provider)}`, Number(e.args.score));

  const epochs: EpochEval[] = [];
  for (const e of ranker) {
    if (e.name !== "Published" || e.args.providers.length === 0) continue;
    // A published epoch uses the previous epoch's scores; its own scores are what happened while it was in force.
    const order = e.args.providers
      .map((p: string, i: number) => ({ p: key(p), w: Number(e.args.weights[i]) }))
      .sort((a: { w: number }, b: { w: number }) => b.w - a.w);
    const actual = order.map(({ p }: { p: string }) => scored.get(`${e.args.epoch}:${p}`));
    const known = actual.map((s: number | undefined) => s ?? 0);
    const unscored = actual.filter((s: number | undefined) => s === undefined).length;
    const judged = unscored < actual.length;
    epochs.push({
      intent: e.args.intent,
      epoch: BigInt(e.args.epoch),
      ndcg: judged ? ndcg(known) : null,
      topHeld: judged ? known[0] === Math.max(...known) : null,
      unscored,
    });
  }

  const providers: Record<string, ProviderOutcome> = {};
  const owner = new Map<string, { provider: string; block: bigint }>(); // orderId → routing
  const delivery = new Map<string, number[]>();
  const outcome = (p: string): ProviderOutcome =>
    (providers[p] ??= { routed: 0, released: 0, burned: 0, refunded: 0, successRate: null, deliveryBlocksP50: null });
  for (const e of hook) {
    const id = e.args.orderId as string | undefined;
    if (e.name === "Routed") {
      const p = key(e.args.provider);
      owner.set(id!, { provider: p, block: e.block });
      outcome(p).routed++;
    } else if (e.name === "Delivered") {
      const r = owner.get(id!);
      if (r) (delivery.get(r.provider) ?? delivery.set(r.provider, []).get(r.provider)!).push(Number(e.block - r.block));
    } else if (e.name === "Released") outcome(key(e.args.provider)).released++;
    else if (e.name === "Burned") outcome(key(e.args.provider)).burned++;
    else if (e.name === "Refunded") outcome(key(e.args.provider)).refunded++;
  }
  for (const [p, o] of Object.entries(providers)) {
    const settled = o.released + o.burned + o.refunded;
    o.successRate = settled === 0 ? null : o.released / settled;
    o.deliveryBlocksP50 = median(delivery.get(p) ?? []);
  }
  return { epochs, providers };
}
