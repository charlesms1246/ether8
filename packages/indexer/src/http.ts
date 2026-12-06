import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

// Polite HTTP for public catalogues: one request at a time, a fixed pause before each,
// and exponential backoff on 429, 5xx and network errors.
const USER_AGENT = "ether8-indexer/0.1";
const DELAY_MS = 300;
const RETRIES = 4;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function getJson(url: string): Promise<any> {
  let wait = DELAY_MS;
  for (let attempt = 0; ; attempt++) {
    await sleep(wait);
    wait = 1000 * 2 ** (attempt + 1);
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { "user-agent": USER_AGENT, accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      if (attempt >= RETRIES) throw err;
      continue;
    }
    if (res.ok) return res.json();
    await res.body?.cancel();
    if ((res.status === 429 || res.status >= 500) && attempt < RETRIES) {
      const retryAfter = Number(res.headers.get("retry-after"));
      if (retryAfter > 0) wait = Math.min(retryAfter, 60) * 1000;
      continue;
    }
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
}

// Liveness never reaches private, loopback, link-local or unspecified addresses.
const BLOCKED = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16],
] as const) BLOCKED.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10]] as const) {
  BLOCKED.addSubnet(net, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  const ip = mapped ?? address;
  const family = isIP(ip);
  if (family === 0) return false;
  return !BLOCKED.check(ip, family === 4 ? "ipv4" : "ipv6");
}

export type Lookup = (host: string) => Promise<string[]>;

const dnsLookup: Lookup = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/** Resolves the host and checks every address is public; false for anything but https. */
async function publicHttps(url: string, resolve: Lookup): Promise<boolean> {
  const target = new URL(url);
  if (target.protocol !== "https:") return false;
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : await resolve(host);
  return addresses.length > 0 && addresses.every(isPublicAddress);
}

/**
 * Unpaid liveness check over https only: an x402 challenge (402) or any 2xx counts as live.
 * Redirects are not followed, and every address the host resolves to must be public. The
 * fetch resolves the name again, so a host that changes its answer in between is not caught.
 * Never pays.
 */
export async function isLive(url: string, resolve: Lookup = dnsLookup, get: typeof fetch = fetch): Promise<boolean> {
  try {
    if (!(await publicHttps(url, resolve))) return false;
    await sleep(DELAY_MS);
    const res = await get(url, {
      headers: { "user-agent": USER_AGENT },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel();
    return res.status === 402 || (res.status >= 200 && res.status < 300);
  } catch {
    return false;
  }
}

export const MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_MCP_BODY = 256 * 1024;

/**
 * The body as text, reading chunk by chunk and cancelling the stream once it passes `cap` bytes,
 * so an endpoint cannot stream into memory until the timeout. Null when over the cap.
 */
async function readCapped(res: Response, cap: number): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The JSON-RPC message in a response body: plain JSON, or the first `data:` event of an SSE stream. */
function jsonRpcMessage(text: string, contentType: string): unknown {
  if (contentType.includes("text/event-stream")) {
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith("data:")) return JSON.parse(line.slice(5).trim());
    }
    return null;
  }
  return JSON.parse(text);
}

/**
 * Liveness of an MCP endpoint (Streamable HTTP): a POST JSON-RPC `tools/list`. A 2xx whose body is a
 * JSON-RPC 2.0 response to that request with a `result`, or a 402 (the server asks to be paid),
 * counts as live. Same guards as `isLive`: https only, public addresses only, no redirects, never pays.
 */
export async function isLiveMcp(url: string, resolve: Lookup = dnsLookup, post: typeof fetch = fetch): Promise<boolean> {
  try {
    if (!(await publicHttps(url, resolve))) return false;
    await sleep(DELAY_MS);
    const res = await post(url, {
      method: "POST",
      headers: {
        "user-agent": USER_AGENT,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 402) {
      await res.body?.cancel();
      return true;
    }
    if (res.status < 200 || res.status >= 300) {
      await res.body?.cancel();
      return false;
    }
    const text = await readCapped(res, MAX_MCP_BODY);
    if (text === null) return false;
    const message = jsonRpcMessage(text, res.headers.get("content-type") ?? "") as
      | { jsonrpc?: unknown; id?: unknown; result?: unknown }
      | null;
    return (
      message !== null && typeof message === "object" && message.jsonrpc === "2.0" && message.id === 1 &&
      message.result !== null && typeof message.result === "object"
    );
  } catch {
    return false;
  }
}

export type ProbeKind = "get" | "mcp";

/** The probe that fits the endpoint kind. */
export function probe(kind: ProbeKind, url: string, resolve: Lookup = dnsLookup, request: typeof fetch = fetch) {
  return kind === "mcp" ? isLiveMcp(url, resolve, request) : isLive(url, resolve, request);
}
