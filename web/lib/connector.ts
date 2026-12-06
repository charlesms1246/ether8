// The auction page's link to the agent connector (packages/connector), mounted on this site at /mcp:
// the eligibility check and the calldata for a bid, an exit or a claim. The page calls the same
// endpoint any agent adds, as an MCP `tools/call`; the connector reads the chain and encodes, the
// visitor's wallet signs and sends each step, and the site never holds a key.
// Field names follow packages/connector/src (sale.ts eligibilitySchema, bid.ts bidSchema and exitSchema).
import { type Address, type Hex, isAddress, isHex } from "viem";

export type Step = { description: string; to: Address; data: Hex; value: bigint; fromBlock?: string };
export type Check = { check: string; ok: boolean; reason: string };

const isCheck = (c: unknown): c is Check =>
  !!c && typeof (c as Check).check === "string" && typeof (c as Check).ok === "boolean" && typeof (c as Check).reason === "string";

/** The connector answered, and turned the request down: its code and reason, and anything else it gave. */
export class ConnectorRefused extends Error {
  code: string;
  reason: string;
  /** The failing checks, for a bid the eligibility hook would turn away. */
  checks: Check[];
  detail: Record<string, unknown>;
  constructor(answer: Record<string, unknown>) {
    super(String(answer.reason ?? "refused"));
    this.code = String(answer.code ?? "refused");
    this.reason = String(answer.reason ?? "");
    this.checks = Array.isArray(answer.checks) ? answer.checks.filter(isCheck) : [];
    this.detail = answer;
  }
}

/** The connector could not be reached, or answered with something that is not a tool result. */
export class ConnectorUnavailable extends Error {}

let nextId = 1;

/** The JSON-RPC message in a response: plain JSON, or the last `data:` line of an event stream. */
function message(contentType: string, text: string): unknown {
  if (contentType.includes("text/event-stream")) {
    const data = text.split("\n").filter((l) => l.startsWith("data:")).pop();
    return data ? JSON.parse(data.slice(5)) : null;
  }
  return JSON.parse(text);
}

/** One MCP `tools/call` on this site's /mcp: the tool's structured content, or a refusal thrown. */
export async function callTool(name: string, args: Record<string, unknown>, endpoint = "/mcp"): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }),
    });
  } catch {
    throw new ConnectorUnavailable("the connector could not be reached");
  }
  let body: { error?: { message?: string }; result?: { structuredContent?: unknown } } | null;
  try {
    body = message(res.headers.get("content-type") ?? "", await res.text()) as typeof body;
  } catch {
    body = null;
  }
  if (body?.error) throw new ConnectorUnavailable(`the connector answered: ${body.error.message ?? "an error"}`);
  if (!res.ok) throw new ConnectorUnavailable(`the connector answered HTTP ${res.status}`);
  const out = body?.result?.structuredContent;
  if (!out || typeof out !== "object") throw new ConnectorUnavailable("the connector's answer has no result");
  const answer = out as Record<string, unknown>;
  if (answer.status === "refused") throw new ConnectorRefused(answer);
  if (answer.status !== "ok") throw new ConnectorUnavailable("the connector's answer has no status");
  return answer;
}

function steps(answer: Record<string, unknown>): Step[] {
  if (!Array.isArray(answer.steps)) throw new ConnectorUnavailable("the connector's answer has no steps");
  return answer.steps.map((s: Record<string, unknown>) => {
    const to = String(s.to);
    const data = String(s.data);
    const value = String(s.value ?? "0");
    if (!isAddress(to) || !isHex(data) || !/^\d+$/.test(value)) throw new ConnectorUnavailable("the connector returned a malformed step");
    return { description: String(s.description ?? ""), to, data, value: BigInt(value), ...(typeof s.fromBlock === "string" ? { fromBlock: s.fromBlock } : {}) };
  });
}

export type Eligibility = { eligible: boolean; checks: Check[]; auction: Address; saleEpoch: string; amount: string };

/** check_eligibility: the hook's checks for this bidder, one by one, and a dry run of the hook. */
export async function checkEligibility(input: { intent: string; provider: Address; bidder: Address; amount?: string }): Promise<Eligibility> {
  const a = await callTool("check_eligibility", { intent: input.intent, provider: input.provider, bidder: input.bidder, ...(input.amount ? { amount: input.amount } : {}) });
  if (!Array.isArray(a.checks)) throw new ConnectorUnavailable("the connector's answer has no checks");
  return { eligible: a.eligible === true, checks: a.checks.filter(isCheck), auction: String(a.auction) as Address, saleEpoch: String(a.saleEpoch), amount: String(a.amount) };
}

export type BidInput = {
  intent: string;
  /** The wallet that sends the bid and pays. */
  bidder: Address;
  /** The provider the bid is for: it owns the bid and receives the units. */
  owner: Address;
  /** USDC base units. */
  amount: string;
  /** USDC per whole unit, as typed; the connector snaps it down to a tick. */
  maxPrice: string;
};

/** prepare_bid: the approvals that are missing, then submitBid, in order; the price as snapped. */
export async function prepareBid(input: BidInput): Promise<{ steps: Step[]; maxPrice: string | null; note: string | null }> {
  const a = await callTool("prepare_bid", { intent: input.intent, bidder: input.bidder, owner: input.owner, amount: input.amount, maxPrice: input.maxPrice.trim() });
  const bid = a.bid as { maxPrice?: unknown } | undefined;
  return { steps: steps(a), maxPrice: typeof bid?.maxPrice === "string" ? bid.maxPrice : null, note: typeof a.note === "string" ? a.note : null };
}

/**
 * prepare_exit_and_claim: exit a bid, or claim its units, with the hints the auction needs. `ready`
 * is false when the auction must first be checkpointed to its end; prepare again once that is mined.
 */
export async function prepareExitAndClaim(input: { intent: string; bidId: string; saleEpoch?: string }): Promise<{ steps: Step[]; ready: boolean; note: string | null }> {
  const a = await callTool("prepare_exit_and_claim", { intent: input.intent, bidId: input.bidId, ...(input.saleEpoch ? { saleEpoch: input.saleEpoch } : {}) });
  return { steps: steps(a), ready: a.ready === true, note: typeof a.note === "string" ? a.note : null };
}
