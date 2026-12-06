import assert from "node:assert/strict";
import { test } from "node:test";
import { type Lookup, MCP_PROTOCOL_VERSION, isLiveMcp, probe } from "../src/http.ts";
import { ether8Source } from "../src/sources/ether8.ts";
import { mcp } from "../src/sources/mcp.ts";

const resolvesTo = (...addresses: string[]): Lookup => async () => addresses;
const PUBLIC = resolvesTo("93.184.216.34");
const URL_ = "https://agents.example.com/agents/alpha/mcp";

function stub(status: number, body: string | null = null, type = "application/json") {
  const calls: { url: string; init?: RequestInit }[] = [];
  const request = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(body, { status, headers: { "content-type": type } });
  }) as typeof fetch;
  return { request, calls };
}

const result = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "quote" }] } });

test("an MCP probe is a POST JSON-RPC tools/list with the Streamable HTTP headers", async () => {
  const { request, calls } = stub(200, result);
  assert.equal(await isLiveMcp(URL_, PUBLIC, request), true);
  assert.equal(calls.length, 1);
  const init = calls[0].init!;
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  const headers = init.headers as Record<string, string>;
  assert.equal(headers["content-type"], "application/json");
  assert.equal(headers.accept, "application/json, text/event-stream");
  assert.equal(headers["mcp-protocol-version"], MCP_PROTOCOL_VERSION);
  assert.deepEqual(JSON.parse(init.body as string), { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
});

test("a result in an SSE stream and a 402 are live", async () => {
  const sse = `event: message\ndata: ${result}\n\n`;
  assert.equal(await isLiveMcp(URL_, PUBLIC, stub(200, sse, "text/event-stream").request), true);
  assert.equal(await isLiveMcp(URL_, PUBLIC, stub(402).request), true);
});

test("errors, other answers and non-results are not live", async () => {
  const cases: [number, string | null][] = [
    [200, JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "method not found" } })],
    [200, JSON.stringify({ jsonrpc: "2.0", id: 2, result: {} })],
    [200, JSON.stringify({ id: 1, result: {} })],
    [200, "<html>ok</html>"],
    [200, null],
    [202, null],
    [405, null],
    [302, null],
    [500, result],
  ];
  for (const [status, body] of cases) {
    assert.equal(await isLiveMcp(URL_, PUBLIC, stub(status, body).request), false, `${status} ${body}`);
  }
});

test("the SSRF guard applies to MCP probes too", async () => {
  for (const [url, lookup] of [
    ["http://agents.example.com/mcp", PUBLIC],
    [URL_, resolvesTo("127.0.0.1")],
    [URL_, resolvesTo("93.184.216.34", "10.0.0.1")],
    ["https://169.254.169.254/mcp", PUBLIC],
  ] as const) {
    const { request, calls } = stub(200, result);
    assert.equal(await isLiveMcp(url, lookup, request), false, url);
    assert.equal(calls.length, 0, url);
  }
});

test("the probe kind picks GET or POST", async () => {
  const get = stub(402);
  assert.equal(await probe("get", URL_, PUBLIC, get.request), true);
  assert.equal(get.calls[0].init?.method, undefined);
  // our providers answer GET with 405, and the MCP probe with a result
  assert.equal(await probe("get", URL_, PUBLIC, stub(405).request), false);
  const post = stub(200, result);
  assert.equal(await probe("mcp", URL_, PUBLIC, post.request), true);
  assert.equal(post.calls[0].init?.method, "POST");
});

test("sources choose the probe by endpoint kind", () => {
  const server = (type: string) => ({ server: { name: "x", remotes: [{ type, url: "https://x.example/mcp" }] } });
  assert.equal(mcp.probeKind?.(server("streamable-http")), "mcp");
  assert.equal(mcp.probeKind?.(server("sse")), "get");
  assert.equal(mcp.probeKind?.({ server: { name: "x" } }), "get");
  const ours = ether8Source(() => { throw new Error("unused"); }, () => []);
  assert.equal(ours.probeKind?.({}), "mcp");
});

test("an MCP body is read under a cap: an endless stream is cut off, not buffered", async () => {
  let pulled = 0;
  let cancelled = false;
  const chunk = new TextEncoder().encode(`{"jsonrpc":"2.0","id":1,"result":{"pad":"${"x".repeat(16 * 1024)}`);
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = (async () => new Response(endless, { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  assert.equal(await isLiveMcp(URL_, PUBLIC, request), false);
  assert.ok(cancelled);
  assert.ok(pulled <= 20, `pulled ${pulled} chunks`);
});
