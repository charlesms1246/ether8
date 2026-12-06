// The read tools: search, resolve, explain, list_intents and quote. Each takes what the schema
// admits, reads the chain live and returns bounded JSON, or says why it will not.
import { DICTIONARY, parseName } from "@ether8/names";
import { readMulticall } from "@ether8/sdk";
import { hookAbi, poolIntent } from "@ether8/sdk/buy";
import { type Address, type Hex, decodeFunctionResult, encodeFunctionData, formatUnits, getAddress, parseAbi, toHex } from "viem";
import { namehash, normalize } from "viem/ens";
import { z } from "zod";
import * as abi from "./abi.ts";
import { type Ctx, type Done, type Refused, ROOT, intentKey, refuse } from "./ctx.ts";

// Shapes the schemas admit. Every string is bounded, and every address and hash is checked as one.
export const intentField = z.string().regex(/^[a-z0-9-]{1,64}$/, "an intent label: a-z, 0-9 and hyphens, at most 64");
export const qualifierField = z.enum(["best", "featured"]).default("best");
export const addressField = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "an address");
export const bytes32Field = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "a 32-byte hex value");
export const uintField = z.string().regex(/^\d{1,40}$/, "a whole number, in digits");

const clip = (text: string, max = 512) => (text.length > max ? `${text.slice(0, max)}…` : text);
const MAX_PROVIDERS = 16;

// search

export const searchSchema = z.object({ query: z.string().min(1).max(255).describe("a name or a few words, e.g. best.swap-eth-usd.ether8.eth or swap eth usd") }).strict();

export async function search(ctx: Ctx, { query }: z.infer<typeof searchSchema>): Promise<Done<Record<string, unknown>> | Refused> {
  // As on the site, a name may be typed with or without the root; another .eth name stays as typed and is refused.
  const name = underRoot(query) ?? (query.trim().replace(/\.$/, "").endsWith(".eth") ? query : `${query.trim().replace(/\.$/, "")}.${ROOT}`);
  const answer = await ctx.deps.resolve(name, { rpcUrl: ctx.config.rpcUrl, universalResolver: ctx.config.universalResolver, search: true });
  switch (answer.state) {
    case "no_match":
      return { status: "ok", query, state: "no_match", reason: answer.reason, canonical: null };
    case "unresolved":
      return { status: "ok", query, state: "unresolved", canonical: answer.name, reason: answer.reason ?? "no record", note: "an unresolved name serves no address: nothing can be bought from it" };
    case "pending":
      return { status: "ok", query, state: "pending", canonical: answer.name, note: "reserved and not yet awarded: no provider holds it" };
    case "refused":
      return { status: "ok", query, state: "refused", canonical: answer.name, reason: answer.reason, note: "a record that must not be acted on" };
    case "live":
      return {
        status: "ok",
        query,
        state: "live",
        canonical: answer.name,
        // the gateway matched a name that was not a canonical one: show how, so the caller can check it
        match: answer.matched ? { kind: "gateway-corrected", typed: answer.matched.query, canonical: answer.matched.canonical } : { kind: "exact" },
        answer: {
          holder: answer.holder,
          status: "live",
          family: answer.family,
          qualifier: answer.qualifier,
          intent: answer.intent,
          rankingRule: answer.rankingRule,
          epoch: answer.epoch.toString(),
          weights: answer.providers.slice(0, MAX_PROVIDERS),
          validUntil: answer.validUntil.toString(),
          readAtBlock: answer.blockNumber.toString(),
        },
        note: "re-resolve at validUntil; prepare_purchase checks every provider again before anything is prepared",
      };
  }
}

// resolve

const DEFAULT_TEXT = ["status", "canonical", "root", "ranking", "rankingRule", "epoch", "claimed", "agent-endpoint[mcp]"];
const DEFAULT_DATA = ["weights", "validUntil"];
const keyField = z.string().regex(/^[A-Za-z0-9\[\]:._\-]{1,96}$/, "a record key");

export const resolveSchema = z
  .object({
    name: z.string().min(1).max(255).describe("an ENS name under ether8.eth"),
    text: z.array(keyField).max(8).optional().describe("text record keys; a standard set by default"),
    data: z.array(keyField).max(4).optional().describe("data record keys; weights and validUntil by default"),
  })
  .strict();

const recordAbi = parseAbi([
  "function text(bytes32 node, string key) view returns (string)",
  "function data(bytes32 node, string key) view returns (bytes)",
  "function addr(bytes32 node) view returns (address)",
]);

/** The name, normalised, if it is the root or below it, within the length an ENS name has. */
export function underRoot(raw: string): string | null {
  let name: string;
  try {
    name = normalize(raw.trim().replace(/\.$/, ""));
  } catch {
    return null;
  }
  if (name.length > 255 || name.split(".").length > 8) return null;
  return name === ROOT || name.endsWith(`.${ROOT}`) ? name : null;
}

export async function resolveName(ctx: Ctx, input: z.infer<typeof resolveSchema>): Promise<Done<Record<string, unknown>> | Refused> {
  // CCIP-Read can send a client to a URL: only names of this tree, whose gateways the chain lists
  const name = underRoot(input.name);
  if (!name) return refuse("outside_root", `only names under ${ROOT} are resolved here`);
  const node = namehash(name);
  const textKeys = input.text ?? DEFAULT_TEXT;
  const dataKeys = input.data ?? DEFAULT_DATA;
  const calls: Hex[] = [
    encodeFunctionData({ abi: recordAbi, functionName: "addr", args: [node] }),
    ...textKeys.map((key) => encodeFunctionData({ abi: recordAbi, functionName: "text", args: [node, key] })),
    ...dataKeys.map((key) => encodeFunctionData({ abi: recordAbi, functionName: "data", args: [node, key] })),
  ];
  const parts = await readMulticall(ctx.ccip, ctx.config.universalResolver, name, calls);
  if (!parts) return refuse("no_resolver", `${name} has no resolver`);
  const read = <T>(i: number, functionName: "text" | "data" | "addr"): T | null => {
    try {
      return decodeFunctionResult({ abi: recordAbi, functionName, data: parts[i] }) as T;
    } catch {
      return null;
    }
  };
  return {
    status: "ok",
    name,
    node,
    address: read<Address>(0, "addr"),
    text: Object.fromEntries(textKeys.map((key, i) => [key, (read<string>(1 + i, "text") ?? "") === "" ? null : clip(read<string>(1 + i, "text")!)])),
    data: Object.fromEntries(
      dataKeys.map((key, i) => {
        const value = read<Hex>(1 + textKeys.length + i, "data");
        return [key, value === null || value === "0x" ? null : clip(value, 1026)];
      }),
    ),
    note: "records exactly as the Universal Resolver returned them; nothing here has been checked as an answer (use search for that)",
  };
}

// explain

export const explainSchema = z.object({ name: z.string().min(1).max(255).describe("a canonical name, e.g. best.swap-eth-usd.ether8.eth") }).strict();

export async function explain(ctx: Ctx, { name }: z.infer<typeof explainSchema>): Promise<Done<Record<string, unknown>> | Refused> {
  const parsed = parseName(name);
  if (!parsed.match) return refuse("not_a_name", `not a name of this tree: ${parsed.reason}`);
  const answer = await ctx.deps.resolve(parsed.name, { rpcUrl: ctx.config.rpcUrl, universalResolver: ctx.config.universalResolver });
  if (answer.state !== "live") return { status: "ok", name: parsed.name, state: answer.state, why: "no provider holds this name now, so there is nothing to explain", reason: "reason" in answer ? answer.reason : undefined };

  const d = await ctx.discover();
  const providers = answer.providers.slice(0, MAX_PROVIDERS);
  const scoreEpoch = answer.epoch - 1n;
  const scoreOf = (provider: Address) => ctx.client.readContract({ address: d.scores, abi: abi.scoreBook, functionName: "scoreOf", args: [provider, scoreEpoch] });
  const [scores, floor, sharpness] = await Promise.all([
    Promise.all(providers.map((p) => scoreOf(p.address))),
    ctx.client.readContract({ address: d.scores, abi: abi.scoreBook, functionName: "FLOOR" }),
    ctx.client.readContract({ address: d.ranker, abi: abi.ranker, functionName: "SHARPNESS" }),
  ]);
  const base = {
    status: "ok" as const,
    name: answer.name,
    holder: answer.holder,
    epoch: answer.epoch.toString(),
    rankingRule: answer.rankingRule,
    probeEpoch: scoreEpoch.toString(),
  };
  const rows = providers.map((p, i) => ({
    provider: p.address,
    weight: p.weight,
    score: scores[i][1] ? scores[i][0] : null,
    ...(scores[i][1] ? { power: (BigInt(scores[i][0]) ** sharpness).toString() } : {}),
  }));

  if (answer.family === "organic") {
    return {
      ...base,
      family: "organic",
      why: `${answer.holder} holds ${answer.name} because it has the largest weight among providers whose score in epoch ${scoreEpoch} was at least ${floor}. Scores come from bonded probers' median availability and latency; no payment is involved.`,
      formula: `weight = 10000 * score^${sharpness} / sum of score^${sharpness} over providers scored at or above ${floor}; a cluster of providers counts as its best member; the rounding remainder goes to the top one`,
      floor,
      sharpness: sharpness.toString(),
      providers: rows,
    };
  }

  // sponsored: the weights are what the holders of the epoch's routing units held, or the ranking if none sold
  const key = intentKey(answer.intent);
  if (!d.market) return { ...base, family: "sponsored", why: "the hook names no sponsored market", providers: rows };
  const [sale, awarded] = await Promise.all([
    ctx.client.readContract({ address: d.market, abi: abi.market, functionName: "sales", args: [key, answer.epoch] }),
    ctx.client.readContract({ address: d.market, abi: abi.market, functionName: "awardedEpoch", args: [key] }),
  ]);
  const hasSale = !/^0x0*$/.test(sale[0]);
  const graduated = hasSale
    ? await ctx.client.readContract({ address: sale[0], abi: abi.auction, functionName: "isGraduated" }).catch(() => null)
    : null;
  const sold = answer.rankingRule === "sponsored-v1";
  return {
    ...base,
    family: "sponsored",
    why: sold
      ? `${answer.holder} holds ${answer.name} because the providers' routing units from the epoch's auction, weighed by how long they were held and by their score in epoch ${scoreEpoch}, gave it the largest share.`
      : `${answer.holder} holds ${answer.name} through the score ranking: ${hasSale ? "the auction did not sell units to anyone" : "no auction was held"} for this epoch, so the organic rule stands in.`,
    sold,
    sale: hasSale ? { auction: sale[0], units: sale[1], graduated, awardedEpoch: awarded.toString() } : null,
    floor,
    providers: rows,
  };
}

// list_intents

export const listSchema = z.object({}).strict();

export async function listIntents(ctx: Ctx): Promise<Done<Record<string, unknown>> | Refused> {
  const d = await ctx.discover();
  const live: Record<string, unknown>[] = [];
  let note: string | null = null;
  if (ctx.config.fromBlock === undefined) {
    note = "ETHER8_FROM_BLOCK is not configured, so the intents with a service pool are not listed";
  } else {
    const head = await ctx.client.getBlockNumber();
    const seen: string[] = [];
    for (let start = ctx.config.fromBlock; start <= head; start += 10_000n) {
      const logs = await ctx.client.getLogs({
        address: d.hook,
        event: abi.hookExtra.find((x) => x.type === "event" && x.name === "PoolCreated") as never,
        fromBlock: start,
        toBlock: start + 9_999n < head ? start + 9_999n : head,
      });
      for (const log of logs) seen.push((log as unknown as { args: { name: string } }).args.name);
    }
    for (const pool of [...new Set(seen)].slice(0, 32)) {
      const [epoch, version, price, fee, members] = await ctx.client.readContract({ address: d.hook, abi: hookAbi, functionName: "routing", args: [pool] });
      const sponsored = pool.startsWith("featured.");
      live.push({
        intent: sponsored ? pool.slice("featured.".length) : pool,
        qualifier: sponsored ? "featured" : "best",
        snapshotEpoch: epoch.toString(),
        rule: version,
        priceUsdc: formatUnits(price, 6),
        feeUsdc: formatUnits(fee, 6),
        providers: members.length,
        routable: epoch !== 0n,
      });
    }
  }
  return {
    status: "ok",
    root: ROOT,
    dictionary: {
      version: DICTIONARY.version,
      qualifiers: { organic: Object.keys(DICTIONARY.qualifiers.organic), sponsored: Object.keys(DICTIONARY.qualifiers.sponsored) },
      actions: Object.fromEntries(Object.entries(DICTIONARY.actions).map(([k, v]) => [k, { minAssets: v.minAssets, maxAssets: v.maxAssets }])),
      assets: Object.keys(DICTIONARY.assets),
      attributes: Object.keys(DICTIONARY.attributes),
    },
    live,
    note,
  };
}

// quote

export const quoteSchema = z.object({ intent: intentField, qualifier: qualifierField.optional() }).strict();

export async function quote(ctx: Ctx, input: z.infer<typeof quoteSchema>): Promise<Done<Record<string, unknown>> | Refused> {
  const d = await ctx.discover();
  const qualifier = input.qualifier ?? "best";
  const pool = poolIntent(input.intent, qualifier);
  const [epoch, version, price, fee, members, weights] = await ctx.client.readContract({ address: d.hook, abi: hookAbi, functionName: "routing", args: [pool] });
  if (epoch === 0n) return refuse("no_snapshot", `${pool} has no routing snapshot yet: nothing can be bought from it`);
  const rule = await ctx.client.readContract({ address: d.hook, abi: abi.hookExtra, functionName: "ruleOf", args: [pool, version] });
  return {
    status: "ok",
    intent: input.intent,
    qualifier,
    pool,
    snapshotEpoch: epoch.toString(),
    ruleVersion: version,
    priceUsdc: formatUnits(price, 6),
    feeUsdc: formatUnits(fee, 6),
    totalUsdc: formatUnits(price + fee, 6),
    price: price.toString(),
    fee: fee.toString(),
    currency: d.usdc,
    rule: {
      deliveryWindowSeconds: rule.deliveryWindow,
      challengeWindowSeconds: rule.challengeWindow,
      providerBondUsdc: formatUnits(rule.providerBond, 6),
      maxRequestBytes: rule.maxRequestBytes,
    },
    // the hook chooses the provider by weighted round-robin: the buyer does not
    routedTo: members.map((m, i) => ({ provider: getAddress(m), weight: Number(weights[i]) })).filter((m) => m.weight > 0).slice(0, MAX_PROVIDERS),
    note: "the price is paid in USDC through one swap of ETH; the hook picks the provider, and the payment is held until delivery",
  };
}
