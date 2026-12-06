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

/**
 * POST a JSON body (a JSON-RPC call or batch) with the same backoff as `getJson`.
 * `pause` overrides the fixed pause before each request. `maxBytes` refuses an answer larger than
 * that, counted as it arrives, so a hostile node cannot make one huge answer fill memory.
 */
export async function postJson(url: string, body: unknown, pause = DELAY_MS, maxBytes?: number): Promise<any> {
  let wait = pause;
  for (let attempt = 0; ; attempt++) {
    await sleep(wait);
    wait = 1000 * 2 ** (attempt + 1);
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "user-agent": USER_AGENT, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      if (attempt >= RETRIES) throw err;
      continue;
    }
    if (res.ok) return maxBytes === undefined ? res.json() : JSON.parse(await boundedText(res, maxBytes));
    await res.body?.cancel();
    if ((res.status === 429 || res.status >= 500) && attempt < RETRIES) {
      const retryAfter = Number(res.headers.get("retry-after"));
      if (retryAfter > 0) wait = Math.min(retryAfter, 60) * 1000;
      continue;
    }
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
}

// Liveness never reaches private, loopback, link-local, unspecified, multicast, reserved,
// documentation, benchmarking or IPv6 transition addresses.
const BLOCKED = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["198.51.100.0", 24], ["203.0.113.0", 24], ["198.18.0.0", 15],
  ["224.0.0.0", 4], ["240.0.0.0", 4], ["255.255.255.255", 32],
] as const) BLOCKED.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
  ["64:ff9b::", 96], ["2002::", 16], ["2001::", 32], ["100::", 64], ["2001:db8::", 32],
] as const) {
  BLOCKED.addSubnet(net, prefix, "ipv6");
}

/** The eight 16-bit groups of an IPv6 address (a trailing dotted quad allowed), or null. */
function hextets(ip: string): number[] | null {
  let text = ip.toLowerCase();
  const quad = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)?.[1];
  if (quad) {
    const [a, b, c, d] = quad.split(".").map(Number);
    text = text.slice(0, -quad.length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split("::");
  const parse = (s: string | undefined) => (s ? s.split(":").map((h) => parseInt(h, 16)) : []);
  const left = parse(head);
  const right = parse(tail);
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

const quad = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

/** The IPv4 address an IPv6 one carries: v4-mapped, NAT64 (64:ff9b::/96), 6to4 (2002::/16), Teredo (2001::/32). */
export function embeddedIpv4(ip: string): string | null {
  const g = hextets(ip);
  if (!g) return null;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return quad(g[6], g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return quad(g[6], g[7]);
  if (g[0] === 0x2002) return quad(g[1], g[2]);
  if (g[0] === 0x2001 && g[1] === 0) return quad(g[6] ^ 0xffff, g[7] ^ 0xffff);
  return null;
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  if (family === 6) {
    const v4 = embeddedIpv4(address);
    if (v4 !== null && BLOCKED.check(v4, "ipv4")) return false;
  }
  return !BLOCKED.check(address, family === 4 ? "ipv4" : "ipv6");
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

/**
 * A JSON document from a third party (an agent card): https only, public addresses only, no
 * redirects, at most `cap` bytes and 8 s. Null on any failure. Never pays.
 */
export async function getJsonGuarded(
  url: string,
  cap = MAX_MCP_BODY,
  resolve: Lookup = dnsLookup,
  get: typeof fetch = fetch,
): Promise<unknown | null> {
  try {
    if (!(await publicHttps(url, resolve))) return null;
    await sleep(DELAY_MS);
    const res = await get(url, {
      headers: { "user-agent": USER_AGENT, accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    if (res.status < 200 || res.status >= 300) {
      await res.body?.cancel();
      return null;
    }
    const text = await readCapped(res, cap);
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * A text document from one named host: https only, the host on the allow-list, public addresses only,
 * no redirects, at most `cap` bytes and 8 s. Null on any failure. Used for source files that
 * catalogues publish (DefiLlama's adapters); never for anything an entry points at.
 */
export async function getTextGuarded(
  url: string,
  hosts: readonly string[],
  cap = 1024 * 1024,
  resolve: Lookup = dnsLookup,
  get: typeof fetch = fetch,
): Promise<string | null> {
  try {
    if (!hosts.includes(new URL(url).hostname)) return null;
    if (!(await publicHttps(url, resolve))) return null;
    await sleep(DELAY_MS);
    const res = await get(url, {
      headers: { "user-agent": USER_AGENT },
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    if (res.status < 200 || res.status >= 300) {
      await res.body?.cancel();
      return null;
    }
    return await readCapped(res, cap);
  } catch {
    return null;
  }
}

export type ProbeKind = "get" | "mcp";

/** The probe that fits the endpoint kind. */
export function probe(kind: ProbeKind, url: string, resolve: Lookup = dnsLookup, request: typeof fetch = fetch) {
  return kind === "mcp" ? isLiveMcp(url, resolve, request) : isLive(url, resolve, request);
}

async function boundedText(res: Response, limit: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > limit) throw new Error(`the answer is over ${limit} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
