// Crawl statistics for entries that describe an on-chain deployment (they carry a chainId).
import type { Entry } from "./entry.ts";

const TOP = 5;

export type Ranked = { venue?: string; endpoint: string; intent: string | null; status: string; activityScore: number; tvlUsd?: number; apy?: number };

export type OnchainStats = {
  /** Per chain id: entries by status, and how many map to an intent. */
  perChain: Record<string, { listed: number; live: number; withIntent: number; scored: number }>;
  /** Per intent: entries per chain id. */
  perIntent: Record<string, Record<string, number>>;
  /** Per chain id: entries by what their liveness was measured on (`livenessBasis`), and entries with service contracts. */
  bases: Record<string, { counts: Record<string, number>; withServices: number }>;
  /**
   * The best TOP entries by activityScore (> 0 only), keyed `<intent>@eip155:<chainId>` and, for
   * the action across all its asset pairs, `<action>-*@eip155:<chainId>`.
   */
  top: Record<string, Ranked[]>;
};

export function newOnchainStats(): OnchainStats {
  return { perChain: {}, perIntent: {}, bases: {}, top: {} };
}

function push(list: Ranked[], item: Ranked) {
  list.push(item);
  list.sort((a, b) => b.activityScore - a.activityScore || (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0));
  if (list.length > TOP) list.length = TOP;
}

export function addOnchain(stats: OnchainStats, entry: Entry) {
  const chain = String(entry.chainId);
  const c = (stats.perChain[chain] ??= { listed: 0, live: 0, withIntent: 0, scored: 0 });
  c[entry.status]++;
  const bases = (stats.bases[chain] ??= { counts: {}, withServices: 0 });
  const basis = entry.livenessBasis ?? "none";
  bases.counts[basis] = (bases.counts[basis] ?? 0) + 1;
  if ((entry.services?.length ?? 0) > 0) bases.withServices++;
  if (!entry.intent) return;
  c.withIntent++;
  const per = (stats.perIntent[entry.intent] ??= {});
  per[chain] = (per[chain] ?? 0) + 1;
  const score = entry.activityScore ?? 0;
  if (score <= 0) return;
  c.scored++;
  const item: Ranked = {
    venue: entry.venue,
    endpoint: entry.endpoint,
    intent: entry.intent,
    status: entry.status,
    activityScore: score,
    tvlUsd: entry.metrics?.tvlUsd,
    apy: entry.metrics?.apy,
  };
  push((stats.top[`${entry.intent}@eip155:${chain}`] ??= []), item);
  const action = entry.intent.split("-")[0];
  if (action !== entry.intent) push((stats.top[`${action}-*@eip155:${chain}`] ??= []), item);
}

export type AgentExample = { chainId: number; id?: string; name?: string; endpoint: string; status: string; intent: string | null; ens?: string; feedback?: number };

export type AgentStats = {
  /** Per chain id: agents read, with a service endpoint, live, with a readable card, claiming an ENS name, rated. */
  perChain: Record<string, { registered: number; withEndpoint: number; live: number; withCard: number; withEns: number; rated: number }>;
  /** How each card was read, per chain. */
  cards: Record<string, Record<string, number>>;
  /** Five per chain: live first, then with an endpoint, then by feedback count. */
  examples: Record<string, AgentExample[]>;
};

export function newAgentStats(): AgentStats {
  return { perChain: {}, cards: {}, examples: {} };
}

const rank = (e: AgentExample) => (e.status === "live" ? 2 : 0) + (e.endpoint.startsWith("https://") ? 1 : 0);

export function addAgent(stats: AgentStats, entry: Entry) {
  const chain = String(entry.chainId);
  const agent = entry.agent;
  const c = (stats.perChain[chain] ??= { registered: 0, withEndpoint: 0, live: 0, withCard: 0, withEns: 0, rated: 0 });
  c.registered++;
  const withEndpoint = entry.endpoint.startsWith("https://");
  if (withEndpoint) c.withEndpoint++;
  if (entry.status === "live") c.live++;
  if (agent?.services !== undefined) c.withCard++;
  if (agent?.ens) c.withEns++;
  if ((agent?.reputation?.feedback ?? 0) > 0) c.rated++;
  const cards = (stats.cards[chain] ??= {});
  if (agent) cards[agent.card] = (cards[agent.card] ?? 0) + 1;
  const list = (stats.examples[chain] ??= []);
  list.push({
    chainId: entry.chainId!,
    id: agent?.id,
    name: agent?.name,
    endpoint: entry.endpoint,
    status: entry.status,
    intent: entry.intent,
    ens: agent?.ens,
    feedback: agent?.reputation?.feedback,
  });
  list.sort((a, b) => rank(b) - rank(a) || (b.feedback ?? 0) - (a.feedback ?? 0));
  if (list.length > TOP) list.length = TOP;
}
