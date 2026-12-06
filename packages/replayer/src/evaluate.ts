// W10 offline evaluation: how well each published organic ranking predicted the probes of the epoch
// it was in force, and how the routed orders ended. Pure: events in, report out.
import type { Event } from "./replay.ts";

export type EpochEval = {
  intent: string;
  epoch: bigint;
  /** Share of provider pairs the published order (largest weight first) put in the order that
   *  epoch's own probe scores ranked them, a score tie counting half; chance is 0.5. Null when
   *  fewer than two published providers were scored (unscored ones are left out: an outage or a
   *  bench is not a ranking error). */
  pairwise: number | null;
  /** The best scored provider's score less the top-ranked scored provider's; 0 is a right call. */
  regret: number | null;
  /** The top-ranked scored provider scored highest: strictly, or tied with another. Null when the
   *  two largest weights are equal, so there was no top pick. */
  top: "held" | "tied" | "missed" | null;
  /** Published providers that got no score in that epoch. */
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

/** Pairwise agreement over providers in rank order (weight descending), a score tie counting
 *  half. Pairs of equal weight were not ordered by the ranking, so they don't count. */
export function pairwise(ranked: readonly { w: number; s: number }[]): number | null {
  let agree = 0;
  let pairs = 0;
  for (let i = 0; i < ranked.length; i++)
    for (let j = i + 1; j < ranked.length; j++) {
      if (ranked[i].w === ranked[j].w) continue;
      pairs++;
      agree += ranked[i].s > ranked[j].s ? 1 : ranked[i].s === ranked[j].s ? 0.5 : 0;
    }
  return pairs === 0 ? null : agree / pairs;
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
    const ranked = order
      .map(({ p, w }: { p: string; w: number }) => ({ w, s: scored.get(`${e.args.epoch}:${p}`) }))
      .filter((r: { s: number | undefined }): r is { w: number; s: number } => r.s !== undefined);
    const scores = ranked.map((r: { s: number }) => r.s);
    const best = Math.max(...scores);
    const judged = ranked.length >= 2;
    const topPick = judged && ranked[0].w !== ranked[1].w;
    epochs.push({
      intent: e.args.intent,
      epoch: BigInt(e.args.epoch),
      pairwise: judged ? pairwise(ranked) : null,
      // Equal top weights split traffic evenly: the ranking made no top pick to judge.
      regret: !topPick ? null : best - scores[0],
      top: !topPick ? null : scores[0] < best ? "missed" : scores.indexOf(best, 1) > 0 ? "tied" : "held",
      unscored: order.length - ranked.length,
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
