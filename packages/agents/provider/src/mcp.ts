// A stateless MCP server over HTTP with one tool. Only calling the tool costs money.
import { MAX_AMOUNT_IN, type Quote } from "./quote.ts";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26"];

export const TOOL = {
  name: "quote_swap",
  description: "Quote an exact amount of ETH into USDC on Uniswap v4 (Sepolia).",
  inputSchema: {
    type: "object",
    properties: { amountInWei: { type: "string", description: "ETH amount in wei, at most 1 ETH" } },
    required: ["amountInWei"],
  },
} as const;

type Id = string | number | null;
export type Reply = { jsonrpc: "2.0"; id: Id; result?: unknown; error?: { code: number; message: string } };

export const failure = (id: Id, code: number, message: string): Reply => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

export type Routed =
  /** A notification: nothing to answer. */
  | { kind: "none" }
  /** Answered without payment. */
  | { kind: "free"; reply: Reply }
  /** A well-formed tool call, to be paid for. */
  | { kind: "call"; id: Id; amountIn: bigint };

/** Everything that can be refused is refused here, before any payment is asked. */
export function route(message: unknown, serverName: string): Routed {
  const free = (reply: Reply): Routed => ({ kind: "free", reply });
  const m = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: any };
  if (typeof m !== "object" || m === null || m.jsonrpc !== "2.0" || typeof m.method !== "string") {
    return free(failure(null, -32600, "invalid request"));
  }
  if (m.id === undefined) return { kind: "none" };
  const id = typeof m.id === "string" || typeof m.id === "number" ? m.id : null;
  const result = (value: unknown) => free({ jsonrpc: "2.0", id, result: value });
  switch (m.method) {
    case "initialize": {
      const asked = m.params?.protocolVersion;
      return result({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: serverName, version: "1" },
      });
    }
    case "ping":
      return result({});
    case "tools/list":
      return result({ tools: [TOOL] });
    case "tools/call": {
      if (m.params?.name !== TOOL.name) return free(failure(id, -32602, "unknown tool"));
      const amount = m.params.arguments?.amountInWei;
      if (typeof amount !== "string" || !/^[1-9]\d{0,18}$/.test(amount) || BigInt(amount) > MAX_AMOUNT_IN) {
        return free(failure(id, -32602, "amountInWei must be a wei amount of at most 1 ETH"));
      }
      return { kind: "call", id, amountIn: BigInt(amount) };
    }
    default:
      return free(failure(id, -32601, "method not found"));
  }
}

export const toolResult = (id: Id, quote: Quote): Reply => ({
  jsonrpc: "2.0",
  id,
  result: { content: [{ type: "text", text: JSON.stringify(quote) }], structuredContent: quote },
});
