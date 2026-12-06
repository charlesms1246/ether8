// The provider console's derivations: the records check (W11), settlement outcome counts, the
// probe report behind a score, rank and title shares, and the sparkline. Pure, so the tests run
// the same rules the page shows; every input is read live by lib/provider-console.ts.
import { type Address, type Hex, getAddress, isAddressEqual } from "viem";

export type CheckState = "pass" | "fail" | "unavailable";
export type Check = { id: string; standard: string; label: string; state: CheckState; reason: string };

/** What the records check needs from a provider (the `Provider` of lib/providers.ts, or a test's). */
export type RecordsInput = {
  address: Address;
  name: string | null;
  records: {
    context: string | null;
    endpoints: { key: string; value: string }[];
    paymentPreference: Hex | null;
  } | null;
  recordsError: string | null;
  /** How many accounts the ENSIP-28 list names; null when the list was not read. */
  listed: number | null;
  accounts: { account: Address; verified: boolean; reason: string | null }[];
  accountsError: string | null;
  agent: {
    agentId: bigint;
    ensRecord: string | null;
    ensError: string | null;
    ownerIsProvider: boolean | null;
    namesEns: boolean | null;
  } | null;
  agentNote: string | null;
};

/** The endpoint probe's outcome, decided by the caller (it may not run at all). */
export type Liveness = { state: CheckState; reason: string };

export type RecordsContext = { chainId: number; maxAccounts: number; usdc: Address | null; mcp: Liveness };

export const MCP_KEY = "agent-endpoint[mcp]";

/** An ERC-7930 interoperable address: version 1, chain type eip155, a chain reference and a 20-byte address. */
export function parseErc7930(value: Hex): { chainId: number; address: Address } | { error: string } {
  const hex = value.slice(2).toLowerCase();
  if (!/^[0-9a-f]*$/.test(hex) || hex.length % 2) return { error: "not hex bytes" };
  const bytes = hex.match(/../g)?.map((b) => parseInt(b, 16)) ?? [];
  if (bytes.length < 6) return { error: `${bytes.length} bytes, too short for an ERC-7930 address` };
  const version = (bytes[0] << 8) | bytes[1];
  if (version !== 1) return { error: `ERC-7930 version ${version}, expected 1` };
  const chainType = (bytes[2] << 8) | bytes[3];
  if (chainType !== 0) return { error: `chain type 0x${chainType.toString(16).padStart(4, "0")}, expected eip155 (0x0000)` };
  const refLength = bytes[4];
  if (refLength === 0 || refLength > 32) return { error: `chain reference of ${refLength} bytes` };
  const addrAt = 5 + refLength;
  if (bytes.length <= addrAt) return { error: "ends inside the chain reference" };
  const chainId = bytes.slice(5, addrAt).reduce((n, b) => n * 256 + b, 0);
  const addrLength = bytes[addrAt];
  if (addrLength !== 20) return { error: `address of ${addrLength} bytes, expected 20` };
  const end = addrAt + 1 + 20;
  if (bytes.length < end) return { error: "ends inside the address" };
  if (bytes.length > end) return { error: `${bytes.length - end} bytes after the address (one entry expected)` };
  return { chainId, address: getAddress(`0x${hex.slice((addrAt + 1) * 2, end * 2)}`) };
}

/** The "rich results test" for a provider's agent records: ENSIP-26, -25, -28 and -31, each with its reason. */
export function recordsChecks(p: RecordsInput, ctx: RecordsContext): Check[] {
  const unread = (id: string, standard: string, label: string): Check => ({
    id,
    standard,
    label,
    state: "unavailable",
    reason: p.recordsError ?? "the records could not be read",
  });
  const checks: Check[] = [];

  // ENSIP-26
  if (!p.records) {
    checks.push(unread("context", "ENSIP-26", "agent-context"), unread("endpoint", "ENSIP-26", MCP_KEY));
    checks.push({ id: "mcp", standard: "ENSIP-26", label: "Endpoint answers MCP tools/list", state: "unavailable", reason: "no endpoint record was read" });
  } else {
    const ctxValue = p.records.context;
    checks.push({
      id: "context",
      standard: "ENSIP-26",
      label: "agent-context",
      state: ctxValue ? "pass" : "fail",
      reason: ctxValue ? `set: "${ctxValue}"` : "the record is not set",
    });
    const endpoint = p.records.endpoints.find((e) => e.key === MCP_KEY)?.value ?? null;
    let endpointOk = false;
    let endpointWhy = "the record is not set";
    if (endpoint) {
      if (!URL.canParse(endpoint)) endpointWhy = `"${endpoint}" is not a URL`;
      else if (new URL(endpoint).protocol !== "https:") endpointWhy = `${endpoint} is not https`;
      else {
        endpointOk = true;
        endpointWhy = endpoint;
      }
    }
    checks.push({ id: "endpoint", standard: "ENSIP-26", label: MCP_KEY, state: endpointOk ? "pass" : "fail", reason: endpointWhy });
    checks.push(
      endpointOk
        ? { id: "mcp", standard: "ENSIP-26", label: "Endpoint answers MCP tools/list", ...ctx.mcp }
        : { id: "mcp", standard: "ENSIP-26", label: "Endpoint answers MCP tools/list", state: "unavailable", reason: "no https endpoint to ask" },
    );
  }

  // ENSIP-25: the name names the registration, and the registration names the name.
  const link = { id: "link", standard: "ENSIP-25", label: "ERC-8004 registration linked both ways" };
  // With no agent, only a record history that was read and holds no registration key is a failure.
  if (!p.agent) {
    const missing = Boolean(p.records && p.agentNote?.startsWith("no agent-registration"));
    checks.push({ ...link, state: missing ? "fail" : "unavailable", reason: p.agentNote ?? p.recordsError ?? "not read" });
  }
  else {
    const a = p.agent;
    const failed: string[] = [];
    const unknown: string[] = [];
    if (a.ensError) unknown.push(`name → registration unreadable: ${a.ensError}`);
    else if (!a.ensRecord) failed.push("the name's agent-registration record is unset");
    if (a.namesEns === null) unknown.push("the registration file could not be read");
    else if (!a.namesEns) failed.push("the registration does not list this name");
    if (a.ownerIsProvider === null) unknown.push("ownerOf could not be read");
    else if (!a.ownerIsProvider) failed.push("the agent is owned by another address");
    checks.push({
      ...link,
      state: failed.length ? "fail" : unknown.length ? "unavailable" : "pass",
      reason:
        failed.length || unknown.length
          ? [...failed, ...unknown].join("; ")
          : `agent #${a.agentId}: the name names it, it lists the name, and its owner is the provider`,
    });
  }

  // ENSIP-28
  const accounts = { id: "accounts", standard: "ENSIP-28", label: `Accounts valid (at most ${ctx.maxAccounts})` };
  if (!p.records || p.listed === null) checks.push({ ...accounts, state: "unavailable", reason: p.recordsError ?? p.accountsError ?? "the list was not read" });
  else if (p.listed === 0) checks.push({ ...accounts, state: "fail", reason: `no accounts[${ctx.chainId}] record` });
  else if (p.listed > ctx.maxAccounts) checks.push({ ...accounts, state: "fail", reason: `${p.listed} of ${ctx.maxAccounts} accounts listed: a list over the cap is refused whole` });
  else if (p.accounts.length !== p.listed) checks.push({ ...accounts, state: "unavailable", reason: p.accountsError ?? "the proofs were not verified" });
  else {
    const bad = p.accounts.filter((a) => !a.verified);
    checks.push({
      ...accounts,
      state: bad.length ? "fail" : "pass",
      reason: bad.length
        ? `${p.listed - bad.length} of ${p.listed} verified; ${bad.map((a) => `${a.account.slice(0, 8)}…: ${(a.reason ?? "unverified").replace(/_/g, " ")}`).join("; ")}`
        : `${p.listed} of ${ctx.maxAccounts} accounts listed, every consent proof verified`,
    });
  }

  // ENSIP-31
  const pay = { id: "payment", standard: "ENSIP-31", label: "payment-preference parses" };
  if (!p.records) checks.push({ ...pay, state: "unavailable", reason: p.recordsError ?? "not read" });
  else if (!p.records.paymentPreference) checks.push({ ...pay, state: "fail", reason: "the record is not set" });
  else {
    const parsed = parseErc7930(p.records.paymentPreference);
    if ("error" in parsed) checks.push({ ...pay, state: "fail", reason: `not one ERC-7930 address: ${parsed.error}` });
    else if (parsed.chainId !== ctx.chainId) checks.push({ ...pay, state: "fail", reason: `asks for payment on chain ${parsed.chainId}, not ${ctx.chainId}` });
    else {
      const token = ctx.usdc && isAddressEqual(parsed.address, ctx.usdc) ? "the RouteHook's USDC" : `${parsed.address} (not the RouteHook's USDC${ctx.usdc ? "" : ", which could not be read"})`;
      checks.push({ ...pay, state: "pass", reason: `eip155:${parsed.chainId}, ${token}` });
    }
  }
  return checks;
}

/** A RouteHook event, as lib/chain.ts decodes it. */
export type HookEvent = { eventName: string; args: Record<string, unknown> };

export type Outcomes = {
  routed: number;
  released: number;
  refunded: number;
  burned: number;
  disputed: number;
  /** Routed to the provider and not yet released, refunded or burned. */
  open: number;
  releasedAmount: bigint;
  refundedAmount: bigint;
  burnedAmount: bigint;
};

/** Counts a provider's orders by how they ended, from the hook's events. */
export function outcomeCounts(events: readonly HookEvent[], provider: Address): Outcomes {
  const out: Outcomes = { routed: 0, released: 0, refunded: 0, burned: 0, disputed: 0, open: 0, releasedAmount: 0n, refundedAmount: 0n, burnedAmount: 0n };
  const routed = new Set<string>();
  const settled = new Set<string>();
  for (const e of events) {
    const who = e.args.provider;
    if (typeof who !== "string" || !isAddressEqual(who as Address, provider)) continue;
    const id = String(e.args.orderId);
    if (e.eventName === "Routed") {
      if (!routed.has(id)) out.routed++;
      routed.add(id);
    } else if (e.eventName === "Released") {
      out.released++;
      out.releasedAmount += BigInt(e.args.price as bigint);
      settled.add(id);
    } else if (e.eventName === "Refunded") {
      out.refunded++;
      out.refundedAmount += BigInt(e.args.amount as bigint);
      settled.add(id);
    } else if (e.eventName === "Burned") {
      out.burned++;
      out.burnedAmount += BigInt(e.args.price as bigint);
      settled.add(id);
    } else if (e.eventName === "Disputed") out.disputed++;
  }
  out.open = [...routed].filter((id) => !settled.has(id)).length;
  return out;
}

export type Reveal = { latencyP50: number; availabilityBps: number; schemaOk: boolean };

/**
 * The median report the ScoreBook scores (ScoreBook._medianReport): the lower median of latency and
 * availability, schema OK by strict majority, and the score it gives
 * (availability × ref / (ref + latency), 0 without the schema, at most 10,000).
 */
export function medianReport(reveals: readonly Reveal[], latencyRef: number): (Reveal & { score: number }) | null {
  if (reveals.length === 0) return null;
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)];
  const latencyP50 = median(reveals.map((r) => r.latencyP50));
  const availabilityBps = median(reveals.map((r) => r.availabilityBps));
  const schemaOk = reveals.filter((r) => r.schemaOk).length * 2 > reveals.length;
  const score = schemaOk ? Math.min(10_000, Math.floor((availabilityBps * latencyRef) / (latencyRef + latencyP50))) : 0;
  return { latencyP50, availabilityBps, schemaOk, score };
}

/** A competition rank (1 + how many scored higher) among the scored providers; null if unscored. */
export function rankOf(scores: readonly { provider: Address; score: number | null }[], provider: Address) {
  const scored = scores.filter((s): s is { provider: Address; score: number } => s.score !== null);
  const own = scored.find((s) => isAddressEqual(s.provider, provider));
  if (!own) return null;
  return { rank: 1 + scored.filter((s) => s.score > own.score).length, of: scored.length };
}

export type TitleLike = { name: string; qualifier: string; family: "organic" | "sponsored"; holder: Address | null; weights: { address: Address; weight: number }[] | null };

/** The titles a provider is routed by, with its share of each title's traffic in basis points. */
export function titleShares<T extends TitleLike>(titles: readonly T[], provider: Address): (T & { share: number })[] {
  return titles.flatMap((t) => {
    const w = t.weights?.find((x) => isAddressEqual(x.address, provider));
    if (w && w.weight > 0) return [{ ...t, share: w.weight }];
    if (!t.weights && t.holder && isAddressEqual(t.holder, provider)) return [{ ...t, share: 10_000 }];
    return [];
  });
}

/** Sparkline points: `values` oldest first, scaled to 0..max on a `width` × `height` box with `pad` inside; null where missing. */
export function sparkPoints(values: readonly (number | null)[], width: number, height: number, max = 10_000, pad = 2) {
  const step = values.length > 1 ? (width - 2 * pad) / (values.length - 1) : 0;
  return values.map((v, i) =>
    v === null
      ? null
      : { x: values.length > 1 ? pad + i * step : width / 2, y: pad + (height - 2 * pad) * (1 - Math.min(Math.max(v, 0), max) / max) },
  );
}

/** The sparkline's SVG path: a gap where a value is missing. */
export function sparkPath(values: readonly (number | null)[], width: number, height: number, max = 10_000, pad = 2): string {
  let drawing = false;
  return sparkPoints(values, width, height, max, pad)
    .map((p) => {
      if (!p) {
        drawing = false;
        return "";
      }
      const move = drawing ? "L" : "M";
      drawing = true;
      return `${move}${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
    })
    .filter(Boolean)
    .join(" ");
}

/** One provider's report, in the shape of @ether8/signals' computeSignals output. */
export type SignalReport = {
  provider: Address;
  label?: string;
  status: string;
  signals: { kind: string; reason: string; with: Address[]; evidence: { addresses: Address[]; txs: Hex[]; blocks?: number[] } }[];
  note: string;
};

const isAddressText = (x: unknown): x is Address => typeof x === "string" && /^0x[0-9a-fA-F]{40}$/.test(x);

/** Checks the answer has the computeSignals shape; anything else is refused whole, never shown in part. */
export function parseSignals(body: unknown): { reports: SignalReport[]; computedAt: string | null } | { error: string } {
  const list = Array.isArray(body) ? body : (body as { reports?: unknown })?.reports;
  const computedAt = !Array.isArray(body) && typeof (body as { computedAt?: unknown })?.computedAt === "string" ? (body as { computedAt: string }).computedAt : null;
  if (!Array.isArray(list)) return { error: "the answer is not a list of reports (nor { computedAt, reports })" };
  for (const r of list as Record<string, unknown>[]) {
    if (!r || !isAddressText(r.provider) || !Array.isArray(r.signals) || typeof r.note !== "string") return { error: "a report lacks provider, signals or note" };
    for (const x of r.signals as Record<string, unknown>[]) {
      const evidence = x?.evidence as Record<string, unknown> | undefined;
      if (typeof x?.kind !== "string" || typeof x.reason !== "string" || !Array.isArray(x.with) || !x.with.every(isAddressText) || !evidence || !Array.isArray(evidence.txs) || !evidence.txs.every((t) => typeof t === "string" && /^0x[0-9a-fA-F]{64}$/.test(t)))
        return { error: "a signal lacks kind, reason, with or evidence" };
    }
  }
  return { reports: list as SignalReport[], computedAt };
}

