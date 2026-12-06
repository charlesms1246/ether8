// Recomputes every assignment RouteHook made, from events alone, and says where the chain differs.
// The selection rule is the one `lean/Ether8/Swrr.lean` defines: each active member gains its
// weight, the largest credit wins (the lowest index on a tie) and pays the total weight. A member
// whose free bond cannot reserve the order is left out of that order only.
import { type Address, type Hex, encodePacked, keccak256, toHex } from "viem";

/** One decoded log of RouteHook or the ranker, in chain order. */
export type Event = { name: string; args: Record<string, any>; block: bigint; logIndex: number };

export type Mismatch = { block: bigint; what: string };
export type Report = {
  syncs: number;
  orders: number;
  /** Snapshots of sponsored pools, whose members come from the market's award, not a ranking. */
  unchecked: number;
  mismatches: Mismatch[];
};

/** The member with the largest credit plus weight, among those with a weight. */
export function pick(weights: readonly bigint[], credits: readonly bigint[]): number | null {
  let winner: number | null = null;
  for (let i = 0; i < weights.length; i++) {
    if (weights[i] === 0n) continue;
    if (winner === null || credits[i] + weights[i] > credits[winner] + weights[winner]) winner = i;
  }
  return winner;
}

/** The credits after an order that `winner` took. */
export function step(weights: readonly bigint[], credits: readonly bigint[], winner: number): bigint[] {
  const total = weights.reduce((sum, w) => sum + w, 0n);
  return credits.map((c, i) => c + weights[i] - (i === winner ? total : 0n));
}

const TOTAL_WEIGHT = 10_000n;

/** Shares scaled to a total of exactly 10,000, the remainder to the first. */
export function normalise(shares: readonly bigint[]): bigint[] {
  const total = shares.reduce((sum, s) => sum + s, 0n);
  if (total === 0n) return shares.map(() => 0n);
  const scaled = shares.map((s) => (TOTAL_WEIGHT * s) / total);
  scaled[0] += TOTAL_WEIGHT - scaled.reduce((sum, s) => sum + s, 0n);
  return scaled;
}

/** The selection proof of an order: the hash of the credits before it. */
export const proof = (credits: readonly bigint[]): Hex =>
  keccak256(credits.length === 0 ? "0x" : encodePacked(["int256[]"], [credits as bigint[]]));

type Rule = { price: bigint; fee: bigint; providerBond: bigint };
type Snapshot = {
  epoch: bigint;
  version: number;
  members: Address[];
  weights: bigint[];
  credits: bigint[];
  /** Bit i: member i is out until the next sync. */
  frozen: number;
};
type Bond = { amount: bigint; reserved: bigint; opted: Set<number> };
type Order = { intent: Hex; provider: Address; cost: bigint; price: bigint; fee: bigint };

export type Options = {
  /** Check each snapshot's members and weights against the ranker's `Published`. */
  published?: boolean;
};

export function replay(events: readonly Event[], options: Options = {}): Report {
  const checkPublished = options.published ?? true;
  const rules = new Map<string, Rule>();
  const intentOfPool = new Map<number, Hex>();
  const snapshots = new Map<Hex, Snapshot>();
  const bonds = new Map<string, Bond>();
  const rankings = new Map<string, { providers: Address[]; weights: bigint[] }>();
  const opened = new Map<Hex, any>();
  const orders = new Map<Hex, Order>();
  const report: Report = { syncs: 0, orders: 0, unchecked: 0, mismatches: [] };
  const sponsored = new Set<Hex>();

  const bond = (intent: Hex, provider: Address) => {
    const key = `${intent}|${provider.toLowerCase()}`;
    let found = bonds.get(key);
    if (!found) bonds.set(key, (found = { amount: 0n, reserved: 0n, opted: new Set() }));
    return found;
  };
  const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();

  const sorted = [...events].sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1));
  for (const { name, args, block } of sorted) {
    const wrong = (what: string) => report.mismatches.push({ block, what });

    if (name === "Published") {
      rankings.set(`${args.intent}|${args.epoch}`, { providers: [...args.providers], weights: args.weights.map(BigInt) });
    } else if (name === "RuleSet") {
      const { price, fee, providerBond } = args.rule;
      rules.set(`${args.intent}|${args.version}`, {
        price: BigInt(price),
        fee: BigInt(fee),
        providerBond: BigInt(providerBond),
      });
    } else if (name === "PoolCreated") {
      intentOfPool.set(Number(args.id), args.intent);
      if (String(args.name).startsWith("featured.")) sponsored.add(args.intent);
    } else if (name === "OptedIn") {
      const b = bond(args.intent, args.provider);
      b.amount = BigInt(args.bond);
      b.opted.add(Number(args.version));
    } else if (name === "Synced") {
      report.syncs++;
      const { intent } = args;
      const members: Address[] = [...args.members];
      const weights = members.map((_, i) => (BigInt(args.weights) >> (16n * BigInt(i))) & 0xffffn);
      const previous = snapshots.get(intent);
      const credits = members.map((member) => {
        const was = previous?.members.findIndex((m) => same(m, member)) ?? -1;
        return was < 0 ? 0n : previous!.credits[was];
      });
      const version = Number(args.version);
      snapshots.set(intent, { epoch: BigInt(args.epoch), version, members, weights, credits, frozen: 0 });

      const rule = rules.get(`${intent}|${version}`);
      if (!rule) wrong(`sync names rule version ${version}, which was never set`);
      for (const member of members) {
        const b = bond(intent, member);
        if (!b.opted.has(version)) wrong(`member ${member} never opted in to version ${version}`);
        else if (rule && b.amount < rule.providerBond) wrong(`member ${member} is under the rule's bond`);
      }
      if (sponsored.has(intent)) {
        report.unchecked++;
        continue;
      }
      if (!checkPublished) continue;
      const ranking = rankings.get(`${intent}|${args.epoch}`);
      if (!ranking) {
        wrong(`no ranking was published for epoch ${args.epoch}`);
        continue;
      }
      const places = members.map((member) => ranking.providers.findIndex((p) => same(p, member)));
      if (places.some((place, i) => place < 0 || (i > 0 && place <= places[i - 1]))) {
        wrong("members are not in the published ranking's order");
      } else {
        const expected = normalise(places.map((place) => ranking.weights[place]));
        if (expected.some((w, i) => w !== weights[i])) wrong(`weights ${weights} are not the published ${expected}`);
      }
    } else if (name === "Frozen") {
      const snapshot = snapshots.get(args.intent);
      const index = Number(args.index);
      if (!snapshot || !snapshot.members[index] || !same(snapshot.members[index], args.provider)) {
        wrong(`frozen index ${index} is not ${args.provider}`);
      } else snapshot.frozen |= 1 << index;
    } else if (name === "Opened") {
      opened.set(args.orderId, args.record);
    } else if (name === "Routed") {
      report.orders++;
      const record = opened.get(args.orderId);
      const intent = record ? intentOfPool.get(Number(record.pool)) : undefined;
      const snapshot = intent ? snapshots.get(intent) : undefined;
      const rule = snapshot ? rules.get(`${intent}|${snapshot.version}`) : undefined;
      if (!record || !intent || !snapshot || !rule) {
        wrong(`order ${args.orderId} has no record, snapshot or rule to replay`);
        continue;
      }
      const at = (what: string) => wrong(`order ${args.orderId}: ${what}`);
      if (Number(args.ruleVersion) !== snapshot.version) at("rule version differs from the snapshot's");
      if (BigInt(args.price) !== rule.price || BigInt(record.price) !== rule.price || BigInt(record.fee) !== rule.fee) {
        at("price or fee differs from the rule's");
      }
      if (!same(record.provider, args.provider)) at("record and Routed name different providers");
      if (args.selectionProof !== proof(snapshot.credits)) at("selection proof is not the hash of the credits");

      const cost = rule.price + rule.fee;
      const weights = snapshot.weights.map((w, i) => ((snapshot.frozen >> i) & 1 ? 0n : w));
      let mask = snapshot.frozen;
      let winner = pick(weights, snapshot.credits);
      while (winner !== null) {
        const b = bond(intent, snapshot.members[winner]);
        if (b.amount - b.reserved >= cost) break;
        weights[winner] = 0n;
        mask |= 1 << winner;
        winner = pick(weights, snapshot.credits);
      }
      if (Number(args.inactiveMask) !== mask) at(`inactive mask ${args.inactiveMask}, replayed ${mask}`);

      const chosen = snapshot.members.findIndex((member) => same(member, args.provider));
      if (winner === null || chosen !== winner) {
        at(`routed to ${args.provider}, replayed ${winner === null ? "nobody" : snapshot.members[winner]}`);
      }
      // go on from what the chain did, so that one difference is not reported for every later order
      if (chosen >= 0) snapshot.credits = step(weights, snapshot.credits, chosen);
      bond(intent, args.provider).reserved += cost;
      orders.set(args.orderId, { intent, provider: args.provider, cost, price: rule.price, fee: rule.fee });
    } else if (name === "Delivered" || name === "Refunded") {
      const order = orders.get(args.orderId);
      if (order) bond(order.intent, order.provider).reserved -= order.cost;
    } else if (name === "Penalised") {
      const order = orders.get(args.orderId);
      if (order) bond(order.intent, order.provider).amount -= BigInt(args.penalty);
    } else if (name === "Slashed") {
      const order = orders.get(args.orderId);
      if (order) bond(order.intent, args.provider).amount = 0n;
    }
  }
  return report;
}

export const intentKey = (intent: string): Hex => keccak256(toHex(intent));
