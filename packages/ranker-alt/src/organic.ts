// OrganicRanker's answer, recomputed from public inputs: `OrganicRanker.rank` and `Weights.split`
// in TypeScript, and the replay of `ProviderBook` membership that feeds them.
import { type Address, type Hex, getAddress } from "viem";
import type { Inputs, Membership } from "./inputs.ts";

export const TOTAL_WEIGHT = 10_000n;

export type Weighted = { provider: Address; weight: number };

/**
 * `Weights.split`: each member gets the rounded-down share of its power, the remainder goes to the
 * highest (the earliest on a tie); the result is ordered by weight, earlier members first among
 * equals, and leaves out those with no share.
 */
export function split(members: readonly Address[], power: readonly bigint[]): Weighted[] {
  let total = 0n;
  let top = 0;
  for (let i = 0; i < members.length; i++) {
    total += power[i];
    if (power[i] > power[top]) top = i;
  }
  if (total === 0n) return [];
  const share = power.map((p) => (TOTAL_WEIGHT * p) / total);
  share[top] += TOTAL_WEIGHT - share.reduce((sum, s) => sum + s, 0n);
  const out: Weighted[] = [];
  for (let i = 0; i < members.length; i++) {
    if (share[i] === 0n) continue;
    let j = out.length;
    out.push({ provider: members[i], weight: Number(share[i]) });
    for (; j > 0 && out[j - 1].weight < Number(share[i]); j--) [out[j], out[j - 1]] = [out[j - 1], out[j]];
  }
  return out;
}

/**
 * `OrganicRanker._power`: `score ** sharpness` for each member scored at or above the floor, and
 * a cluster counts as its best member alone (the earlier one on a tie).
 */
export function power(
  members: readonly Address[],
  scoreOf: (provider: Address) => number | undefined,
  floor: number,
  sharpness: bigint,
  clusterOf: (provider: Address) => bigint,
): bigint[] {
  const out = members.map(() => 0n);
  const cluster = members.map(() => 0n);
  for (let i = 0; i < members.length; i++) {
    const score = scoreOf(members[i]);
    if (score === undefined || score < floor) continue;
    out[i] = BigInt(score) ** sharpness;
    cluster[i] = clusterOf(members[i]);
    if (cluster[i] === 0n) continue;
    for (let j = 0; j < i; j++) {
      if (cluster[j] !== cluster[i] || out[j] === 0n) continue;
      if (out[i] > out[j]) out[j] = 0n;
      else out[i] = 0n;
    }
  }
  return out;
}

/** The members of each intent as `ProviderBook.membersOf` held them, as events are replayed in order. */
export class Members {
  private readonly status = new Map<Address, "listed" | "claimed" | "delisted">();
  private readonly byIntent = new Map<Hex, Address[]>();
  private readonly intentsOf = new Map<Address, Hex[]>();

  apply(e: Membership) {
    const p = e.provider.toLowerCase() as Address;
    if (e.kind === "joined") {
      const members = this.byIntent.get(e.intent) ?? [];
      if (!members.includes(p)) members.push(p);
      this.byIntent.set(e.intent, members);
      this.intentsOf.set(p, [...(this.intentsOf.get(p) ?? []), e.intent]);
      return;
    }
    if (e.kind === "listed") {
      this.status.set(p, "listed");
      return;
    }
    // `claim` drops what a provider was only listed in; `delist` drops everything
    if (e.kind === "claimed" && this.status.get(p) !== "listed") {
      this.status.set(p, "claimed");
      return;
    }
    for (const intent of this.intentsOf.get(p) ?? []) {
      this.byIntent.set(intent, (this.byIntent.get(intent) ?? []).filter((m) => m !== p));
    }
    this.intentsOf.delete(p);
    this.status.set(p, e.kind === "claimed" ? "claimed" : "delisted");
  }

  of(intent: Hex): Address[] {
    return [...(this.byIntent.get(intent) ?? [])];
  }
}

export type Reproduced = {
  intent: Hex;
  epoch: bigint;
  members: Address[];
  published: Weighted[];
  recomputed: Weighted[];
  /** Every provider and weight, in order, is what the chain published. */
  matches: boolean;
};

const same = (a: readonly Weighted[], b: readonly Weighted[]) =>
  a.length === b.length && a.every((x, i) => x.provider.toLowerCase() === b[i].provider.toLowerCase() && x.weight === b[i].weight);

const at = (e: { block: bigint; logIndex: number }) => e.block * 1_000_000n + BigInt(e.logIndex);

/**
 * Each `Published` event, with the weights recomputed from the scores of `epoch - 1` and the
 * members the intent had at that moment. `members` is what `rank` read, so a recomputation that
 * differs is a ranker that did not follow its own rule.
 */
export function reproduceOrganic(inputs: Inputs): { rows: Reproduced[]; members: Map<string, Address[]> } {
  const scores = new Map<string, number>();
  for (const s of inputs.scored) scores.set(`${s.epoch}:${s.provider.toLowerCase()}`, s.score);
  const events = [...inputs.membership].sort((a, b) => Number(at(a) - at(b)));
  const published = [...inputs.published].sort((a, b) => Number(at(a) - at(b)));

  const state = new Members();
  const rows: Reproduced[] = [];
  const membersAt = new Map<string, Address[]>();
  let next = 0;
  for (const p of published) {
    while (next < events.length && at(events[next]) < at(p)) state.apply(events[next++]);
    const members = state.of(p.intent);
    membersAt.set(`${p.intent}:${p.epoch}`, members);
    const weights = power(
      members,
      (a) => scores.get(`${p.epoch - 1n}:${a}`),
      inputs.floor,
      inputs.sharpness,
      (a) => inputs.clusters[a] ?? 0n,
    );
    const recomputed = split(members, weights).map((w) => ({ ...w, provider: getAddress(w.provider) }));
    const published_ = p.providers.map((provider, i) => ({ provider, weight: p.weights[i] }));
    rows.push({ intent: p.intent, epoch: p.epoch, members: members.map(getAddress), published: published_, recomputed, matches: same(published_, recomputed) });
  }
  return { rows, members: membersAt };
}
