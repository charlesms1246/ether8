// Anti-spam signals for the provider console: what, on public chain data, links one provider to
// another, with the evidence for each link and a reason a person can read. A signal is shown to
// people and penalises nothing: this module changes no score, rank or right to be routed (a shared
// funder is as likely to be one honest team running two services, or a faucet).
// This file only computes; `read.ts` collects the facts from the chain. (The one link that does touch
// routing is the contracts' own cluster rule: a cluster is ranked and may bid as one. The `cluster`
// signal shows it; this module changes nothing.)
import { type Address, type Hex, getAddress } from "viem";

export type Kind = "shared_payee" | "shared_account" | "funding_link" | "listing_burst" | "cluster";

/** One transfer that funded an address, as the chain shows it. */
export type Funding = { from: Address; to: Address; tx: Hex; block: number; valueWei: bigint };

/** What the chain says about one listed provider. Addresses are compared lowercased. */
export type Facts = {
  address: Address;
  label?: string;
  status: "listed" | "claimed" | "delisted";
  /** The block and time of its first listing or claim. */
  listedBlock: number;
  listedAt: number;
  /** The payee its claim named. */
  payee?: Address;
  /** The ENSIP-28 accounts listed on its resolver. */
  accounts: Address[];
  /** ProviderBook's cluster of its address; 0 for none. */
  cluster: number;
  /** Transfers that funded the provider or one of its accounts, within the lookback before its listing. */
  funding: Funding[];
};

export type Signal = {
  kind: Kind;
  /** For a funding link: how many listed providers the funder funded. */
  fanOut?: number;
  /** Plain language, for the console. */
  reason: string;
  /** The other providers the signal ties this one to. */
  with: Address[];
  evidence: { addresses: Address[]; txs: Hex[]; blocks?: number[] };
};

export type Report = {
  provider: Address;
  label?: string;
  status: Facts["status"];
  signals: Signal[];
  /** A fixed reminder that goes with every report. */
  note: string;
};

export const NOTE =
  "These signals change nothing here. The only effect of a link on routing is the cluster rule of the contracts, shown as `cluster`.";

export type Options = {
  /** Listings within this many seconds of each other count as one burst. Default one hour. */
  burstSeconds?: number;
  /** How many listings in a burst. Default 3. */
  burstSize?: number;
  /** Funders to leave out: a faucet, an exchange, the operator's own funding account. */
  ignoreFunders?: readonly Address[];
};

const lower = (a: Address) => a.toLowerCase() as Address;
/** Checksummed, once and the same everywhere the evidence is shown. */
const cs = (a: Address) => getAddress(a);
const short = (a: Address) => `${a.slice(0, 8)}…${a.slice(-4)}`;
const name = (f: Pick<Facts, "address" | "label">) => f.label ?? short(f.address);

/** Group `items` by `key` (skipping empty keys) and keep the groups with more than one provider. */
function shared<T extends { facts: Facts }>(items: T[], key: (t: T) => string | undefined): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (!k) continue;
    groups.set(k, [...(groups.get(k) ?? []), item]);
  }
  for (const [k, group] of groups) if (new Set(group.map((g) => lower(g.facts.address))).size < 2) groups.delete(k);
  return groups;
}

export function computeSignals(providers: readonly Facts[], options: Options = {}): Report[] {
  const burstSeconds = options.burstSeconds ?? 3600;
  const burstSize = options.burstSize ?? 3;
  const reports = new Map<Address, Report>(
    providers.map((f) => [lower(f.address), { provider: f.address, label: f.label, status: f.status, signals: [], note: NOTE }]),
  );
  const add = (provider: Address, signal: Signal) => reports.get(lower(provider))!.signals.push(signal);
  const others = (group: Facts[], self: Facts) => group.filter((g) => lower(g.address) !== lower(self.address)).map((g) => g.address);

  // (a) a payee two providers name, and an account two providers list
  for (const [payee, group] of shared(providers.map((facts) => ({ facts })), ({ facts }) => facts.payee && lower(facts.payee))) {
    const members = group.map((g) => g.facts);
    for (const f of members) {
      add(f.address, {
        kind: "shared_payee",
        reason: `${name(f)} is paid to ${short(payee as Address)}, the same address that ${members.filter((m) => m !== f).map(name).join(", ")} name${members.length > 2 ? "" : "s"} as payee.`,
        with: others(members, f),
        evidence: { addresses: [cs(payee as Address), ...members.map((m) => cs(m.address))], txs: [] },
      });
    }
  }
  const byAccount = new Map<string, Facts[]>();
  for (const f of providers) for (const account of new Set(f.accounts.map(lower))) byAccount.set(account, [...(byAccount.get(account) ?? []), f]);
  for (const [account, members] of byAccount) {
    if (members.length < 2) continue;
    // a provider's own address in its own list is how a provider lists itself, not a link
    if (members.every((m) => lower(m.address) === account)) continue;
    for (const f of members) {
      add(f.address, {
        kind: "shared_account",
        reason: `${name(f)} lists ${short(account as Address)} among its accounts, which ${members.filter((m) => m !== f).map(name).join(", ")} also list${members.length > 2 ? "" : "s"}.`,
        with: others(members, f),
        evidence: { addresses: [cs(account as Address), ...members.map((m) => cs(m.address))], txs: [] },
      });
    }
  }

  // (b) funded from one address, within the lookback before the listing
  const funders = new Map<string, { facts: Facts; funding: Funding[] }[]>();
  const ignored = new Set((options.ignoreFunders ?? []).map(lower));
  for (const f of providers) {
    const by = new Map<string, Funding[]>();
    for (const t of f.funding) if (!ignored.has(lower(t.from))) by.set(lower(t.from), [...(by.get(lower(t.from)) ?? []), t]);
    for (const [from, transfers] of by) funders.set(from, [...(funders.get(from) ?? []), { facts: f, funding: transfers }]);
  }
  for (const [funder, group] of funders) {
    if (new Set(group.map((g) => lower(g.facts.address))).size < 2) continue;
    for (const { facts: f, funding } of group) {
      const peers = group.filter((g) => g.facts !== f);
      add(f.address, {
        kind: "funding_link",
        fanOut: group.length,
        reason: `${name(f)} (or one of its accounts) was funded by ${short(funder as Address)} shortly before it was listed, as ${peers.map((p) => name(p.facts)).join(", ")} ${peers.length > 1 ? "were" : "was"}. That funder funded ${group.length} listed providers: typical of a faucet, an exchange or the operator itself, and not proof of one owner.`,
        with: peers.map((p) => p.facts.address),
        evidence: {
          addresses: [...new Set([cs(funder as Address), ...funding.map((t) => cs(t.to)), ...peers.map((p) => cs(p.facts.address))])],
          txs: [...funding, ...peers.flatMap((p) => p.funding)].filter((t) => lower(t.from) === funder).map((t) => t.tx),
          blocks: funding.map((t) => t.block),
        },
      });
    }
  }

  // (c) a burst of listings: `burstSize` or more within `burstSeconds`, by sliding over the sorted times
  const byTime = [...providers].sort((a, b) => a.listedAt - b.listedAt);
  const inBurst = new Set<Facts>();
  for (let i = 0; i < byTime.length; i++) {
    let j = i;
    while (j + 1 < byTime.length && byTime[j + 1].listedAt - byTime[i].listedAt <= burstSeconds) j++;
    if (j - i + 1 >= burstSize) for (let k = i; k <= j; k++) inBurst.add(byTime[k]);
  }
  for (const f of inBurst) {
    const near = [...inBurst].filter((o) => Math.abs(o.listedAt - f.listedAt) <= burstSeconds);
    add(f.address, {
      kind: "listing_burst",
      reason: `${name(f)} was listed within an hour of ${near.length - 1} other provider${near.length === 2 ? "" : "s"} (${near.length} listings in a burst of ${burstSeconds / 60} minutes or less).`,
      with: near.filter((o) => o !== f).map((o) => o.address),
      evidence: { addresses: near.map((o) => cs(o.address)), txs: [], blocks: near.map((o) => o.listedBlock) },
    });
  }

  // (d) the cluster ProviderBook recorded: providers that share a payment address or a listed account
  for (const [cluster, members] of shared(providers.map((facts) => ({ facts })), ({ facts }) => (facts.cluster ? String(facts.cluster) : undefined))) {
    const group = members.map((m) => m.facts);
    for (const f of group) {
      add(f.address, {
        kind: "cluster",
        reason: `The provider book puts ${name(f)} in cluster ${cluster} with ${group.filter((g) => g !== f).map(name).join(", ")}: they share a payment address or a listed account.`,
        with: others(group, f),
        evidence: { addresses: group.map((g) => cs(g.address)), txs: [] },
      });
    }
  }
  return [...reports.values()];
}
