// The connector as an MCP server over streamable HTTP, stateless: every request gets its own server
// object and nothing is kept between calls but the caches in front of the chain. `handler(req)` takes
// a web `Request` and returns a `Response`, so the site can mount it at /mcp in a few lines.
import { boundedText } from "./bounded.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { type Config } from "./config.ts";
import { type Ctx, createCtx, refuse } from "./ctx.ts";
import { RateLimiter, TtlCache } from "./limits.ts";
import { assembleSchema, assemblePurchase, preparePurchase, prepareSchema } from "./purchase.ts";
import { eligibilitySchema, checkEligibility, auctionStatus, statusSchema } from "./sale.ts";
import { bidSchema, exitSchema, openSchema, prepareBid, prepareExitAndClaim, prepareOpen } from "./bid.ts";
import { explain, explainSchema, listIntents, listSchema, quote, quoteSchema, resolveName, resolveSchema, search, searchSchema } from "./read.ts";
import { prepareSettlement, settlementSchema } from "./settlement.ts";

/** The largest answer a tool returns, in characters of JSON. */
export const MAX_OUTPUT = 32_000;
const MAX_BODY = 128 * 1024;

type Tool<S extends z.ZodObject<z.ZodRawShape>> = {
  name: string;
  title: string;
  description: string;
  schema: S;
  run: (ctx: Ctx, input: z.infer<S>) => Promise<{ status: string; [k: string]: unknown }>;
  /** Reads are kept for a few seconds; anything that prepares a transaction is read afresh. */
  cached: boolean;
};

const tool = <S extends z.ZodObject<z.ZodRawShape>>(t: Tool<S>) => t;

export const tools = [
  tool({ name: "search", title: "Search Ether8", cached: true, schema: searchSchema, run: search,
    description: "Find the provider for a service. Give a name (best.swap-eth-usd.ether8.eth, a misspelling of one) or a few words; get the canonical name, how it was matched and the live answer: holder, ranking rule, epoch, weights and validity. Read only." }),
  tool({ name: "resolve", title: "Resolve a name's records", cached: true, schema: resolveSchema, run: resolveName,
    description: "The raw ENS records of a name under ether8.eth through the Universal Resolver, following CCIP-Read to the gateways the chain lists. Not checked as an answer; use search for that. Read only." }),
  tool({ name: "explain", title: "Why this holder", cached: true, schema: explainSchema, run: explain,
    description: "Why a name resolves to its holder: the probe scores of the epoch and the rule that turns them into weights, or for a sponsored name the auction's award. Read live. Read only." }),
  tool({ name: "list_intents", title: "List intents", cached: true, schema: listSchema, run: listIntents,
    description: "The services the dictionary can name, and the ones with a live service pool now, with their price and number of providers. Read only." }),
  tool({ name: "quote", title: "Quote a purchase", cached: true, schema: quoteSchema, run: quote,
    description: "The price, fee and rule (delivery and challenge windows, bond, request size) for buying one call of an intent through RouteHook, read live. Read only." }),
  tool({ name: "prepare_purchase", title: "Prepare a purchase", cached: false, schema: prepareSchema, run: preparePurchase,
    description: "Check the providers as the buyer SDK does (name records, ENSIP-28 accounts, the watcher's alarms) and, if all pass, return the order the buyer's wallet must sign (EIP-712) and the steps to follow. Refuses expired, non-live or alarm-blocked answers. Signs and sends nothing." }),
  tool({ name: "assemble_purchase", title: "Assemble the purchase transaction", cached: false, schema: assembleSchema, run: assemblePurchase,
    description: "Given the order from prepare_purchase and the buyer's signature, return the Universal Router transaction (to, value, data) for the buyer's wallet to send. The router call carries the signature, so it can only be built after signing. Sends nothing." }),
  tool({ name: "prepare_settlement", title: "Prepare settlement of an order", cached: false, schema: settlementSchema, run: prepareSettlement,
    description: "For an order opened on the hook: its status and timing windows (action status), or the calldata to deliver, release (co-signed receipt), claim, dispute, resolve or refund. Refuses an action whose window is not open, and says when it opens. Sends nothing." }),
  tool({ name: "auction_status", title: "Sponsored auction status", cached: true, schema: statusSchema, run: auctionStatus,
    description: "The sponsored sale of an intent: its auction, blocks, clearing and floor price, amount raised, graduation, bids so far, the eligibility rules and the sale's status. Read only." }),
  tool({ name: "check_eligibility", title: "Would this bid be admitted", cached: true, schema: eligibilitySchema, run: checkEligibility,
    description: "Dry-run the eligibility hook for a bid (answers are cached for 10 seconds) by a provider from a wallet: each check (auction, minimum, name, probation, score floor, ENSIP-28 listing and consent, caps) with its reason, and the hook itself asked in a simulation. Read only." }),
  tool({ name: "prepare_bid", title: "Prepare a bid", cached: false, schema: bidSchema, run: prepareBid,
    description: "Calldata to bid in the sponsored auction: any missing USDC and Permit2 approvals, then submitBid with the hook data the eligibility hook expects. Runs check_eligibility first and refuses with the reasons if the hook would turn the bid away. Sends nothing." }),
  tool({ name: "prepare_exit_and_claim", title: "Prepare exit and claim", cached: false, schema: exitSchema, run: prepareExitAndClaim,
    description: "Calldata to bring a bid to its end after the auction: a checkpoint if needed, exitBid or exitPartiallyFilledBid with the hints found from the checkpoints, and claimTokens. Refuses while the auction is running. Sends nothing." }),
  tool({ name: "prepare_open", title: "Prepare opening the next sale", cached: false, schema: openSchema, run: prepareOpen,
    description: "Calldata to open the next epoch's sale, where the market lets anyone (not on the current market, whose owner opens it); refuses with the reason otherwise. Sends nothing." }),
];

/** An error as the caller may see it: no URL, since an RPC endpoint can carry a key. */
export function describe(error: unknown): string {
  const e = error as { shortMessage?: string; message?: string };
  const text = e?.shortMessage ?? e?.message ?? String(error);
  return text.replace(/https?:\/\/\S+/g, "<url>").split("\n")[0].slice(0, 240);
}

const json = (value: unknown) => JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

/** What an MCP client gets for a tool's result: text, the same as structured content, and an error flag for a refusal. */
function present(result: { status: string; [k: string]: unknown }) {
  let text = json(result);
  if (text.length > MAX_OUTPUT) {
    result = refuse("too_large", "the answer is larger than this connector returns; ask for less");
    text = json(result);
  }
  return { content: [{ type: "text" as const, text }], structuredContent: JSON.parse(text) as Record<string, unknown>, isError: result.status === "refused" };
}

export type Connector = {
  handler(req: Request): Promise<Response>;
  ctx: Ctx;
  /** Runs a tool as the MCP server does, without the HTTP: for tests and in-process use. */
  call(name: string, input: unknown): Promise<ReturnType<typeof present>>;
};

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type, accept, mcp-protocol-version, mcp-session-id, authorization",
  "access-control-max-age": "600",
};

function rpcError(status: number, code: number, message: string, headers: Record<string, string> = {}) {
  return new Response(json({ jsonrpc: "2.0", error: { code, message }, id: null }), { status, headers: { "content-type": "application/json", ...CORS, ...headers } });
}

/** The client behind a proxy, from the header the platform sets; one shared bucket if there is none. */
export function clientIp(req: Request, header = "x-forwarded-for", trustedHops = 1): string {
  if (header.toLowerCase() !== "x-forwarded-for") return (req.headers.get(header) ?? "").trim().slice(0, 64) || "unknown";
  // each proxy appends the address it saw, so the client's own entries are on the left and cannot be trusted:
  // count `trustedHops` from the right (1 = the address the nearest proxy saw)
  const hops = (req.headers.get("x-forwarded-for") ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  return hops[hops.length - Math.max(1, trustedHops)]?.slice(0, 64) || (req.headers.get("x-real-ip") ?? "").trim().slice(0, 64) || "unknown";
}


export function createConnector(config: Config, overrides: Parameters<typeof createCtx>[1] = {}): Connector {
  const ctx = createCtx(config, overrides);
  const limiter = new RateLimiter(config.perMinute ?? 60);
  const cache = new TtlCache((config.cacheSeconds ?? 10) * 1000);

  async function run(t: (typeof tools)[number], input: unknown) {
    const parsed = t.schema.safeParse(input);
    if (!parsed.success) {
      return present(refuse("bad_input", parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")));
    }
    try {
      const go = () => (t.run as (c: Ctx, i: unknown) => Promise<{ status: string }>)(ctx, parsed.data);
      return present(t.cached ? await cache.get(`${t.name}:${json(parsed.data)}`, go) : await go());
    } catch (error) {
      return present(refuse("unavailable", describe(error)));
    }
  }

  function build() {
    const server = new McpServer({ name: "ether8-connector", version: "0.1.0" }, {
      instructions: "Search Ether8 and prepare purchases and sponsored-auction bids. Read and prepare only: every transaction and signature is made by the agent's own wallet, and this server holds no key.",
    });
    for (const t of tools) {
      server.registerTool(
        t.name,
        { title: t.title, description: t.description, inputSchema: t.schema, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
        async (args: unknown) => run(t, args),
      );
    }
    return server;
  }

  async function handler(request: Request): Promise<Response> {
    let req = request;
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    // stateless: no stream to open, nothing to delete
    if (req.method !== "POST") return rpcError(405, -32000, "this endpoint takes POST", { allow: "POST, OPTIONS" });
    if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return rpcError(413, -32000, "the request is too large");
    if (!limiter.allow(clientIp(req, config.ipHeader, config.trustedHops))) return rpcError(429, -32000, "too many requests", { "retry-after": String(limiter.retryAfter()) });
    const text = await boundedText(req, MAX_BODY);
    if (text === null) return rpcError(413, -32000, "the request is too large");
    req = new Request(req.url, { method: req.method, headers: req.headers, body: text });

    const server = build();
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      const response = await transport.handleRequest(req);
      const headers = new Headers(response.headers);
      for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
      return new Response(response.body, { status: response.status, headers });
    } finally {
      // the response is complete in JSON mode: release the server object
      queueMicrotask(() => void server.close().catch(() => {}));
    }
  }

  return { handler, ctx, call: (name, input) => {
    const t = tools.find((x) => x.name === name);
    return t ? run(t, input) : Promise.resolve(present(refuse("unknown_tool", `no tool ${name}`)));
  } };
}
