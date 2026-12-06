// The server as an MCP client meets it: over streamable HTTP, stateless, with the limits in front.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Answer } from "@ether8/sdk";
import { MAX_OUTPUT, tools } from "../src/server.ts";
import { a, connector, world } from "./fake.ts";

const URL_ = new URL("https://connector.test/mcp");
const answer: Answer = { state: "no_match", reason: "unknown_intent" };

/** An MCP client whose HTTP goes straight to the handler. */
async function client(c: ReturnType<typeof connector>, ip = "203.0.113.7") {
  const transport = new StreamableHTTPClientTransport(URL_, {
    fetch: ((url: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("x-forwarded-for", ip);
      return c.handler(new Request(url, { ...init, headers }));
    }) as typeof fetch,
  });
  const mcp = new Client({ name: "test", version: "1" });
  await mcp.connect(transport);
  return mcp;
}

test("every tool is listed, read-only by annotation, with a bounded input schema", async () => {
  const c = connector(world(), { resolve: async () => answer });
  const mcp = await client(c);
  const { tools: listed } = await mcp.listTools();
  assert.deepEqual(listed.map((t) => t.name).sort(), tools.map((t) => t.name).sort());
  assert.equal(listed.length, 13);
  for (const t of listed) {
    assert.ok(t.description && t.description.length > 40, `${t.name} says what it does`);
    assert.equal(t.annotations?.readOnlyHint, true, `${t.name} changes nothing`);
    assert.equal(t.inputSchema.type, "object");
    for (const [key, schema] of Object.entries(t.inputSchema.properties ?? {}) as [string, any][]) {
      if (schema.type === "string") assert.ok(schema.maxLength || schema.pattern || schema.enum, `${t.name}.${key} is a bounded string`);
      if (schema.type === "array") assert.ok(schema.maxItems, `${t.name}.${key} is a bounded array`);
    }
  }
  await mcp.close();
});

test("a call returns text and the same as structured content; a refusal is flagged as an error", async () => {
  const w = world();
  const c = connector(w, { resolve: async () => answer });
  const mcp = await client(c);
  const ok = await mcp.callTool({ name: "search", arguments: { query: "nonsense words" } });
  assert.equal(ok.isError, false);
  assert.deepEqual(JSON.parse((ok.content as any)[0].text), ok.structuredContent);
  assert.equal((ok.structuredContent as any).state, "no_match");

  const refused = await mcp.callTool({ name: "resolve", arguments: { name: "vitalik.eth" } });
  assert.equal(refused.isError, true);
  assert.equal((refused.structuredContent as any).code, "outside_root");
  await mcp.close();
});

test("an input with a key the schema does not name is refused over the wire too", async () => {
  const mcp = await client(connector(world(), { resolve: async () => answer }));
  const r = await mcp.callTool({ name: "search", arguments: { query: "swap", unexpected: "x" } });
  // the protocol layer rejects it before a tool runs (the strict schema is what is registered)
  assert.equal(r.isError, true);
  assert.match((r.content as any)[0].text, /unrecognized|unexpected/i);
  await mcp.close();
});

test("no session is opened, and only POST is taken", async () => {
  const c = connector(world(), { resolve: async () => answer });
  const init = await c.handler(new Request(URL_, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) }));
  assert.equal(init.status, 200);
  assert.equal(init.headers.get("mcp-session-id"), null, "stateless: nothing to remember");
  assert.equal(init.headers.get("access-control-allow-origin"), "*");
  for (const method of ["GET", "DELETE", "PUT"]) {
    const r = await c.handler(new Request(URL_, { method }));
    assert.equal(r.status, 405, method);
    assert.match(r.headers.get("allow") ?? "", /POST/);
  }
  const options = await c.handler(new Request(URL_, { method: "OPTIONS" }));
  assert.equal(options.status, 204);
});

test("a client is limited per minute by the address the proxy names, and others are not", async () => {
  const c = connector(world(), { resolve: async () => answer }, { perMinute: 3 });
  const post = (ip: string) =>
    c.handler(new Request(URL_, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-forwarded-for": `10.0.0.1, ${ip}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }));
  const first = [await post("198.51.100.1"), await post("198.51.100.1"), await post("198.51.100.1")];
  assert.ok(first.every((r) => r.status !== 429));
  const limited = await post("198.51.100.1");
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.notEqual((await post("198.51.100.2")).status, 429, "another client is not limited");
});

test("a request over the size limit is refused before it is read", async () => {
  const c = connector(world());
  const r = await c.handler(new Request(URL_, { method: "POST", headers: { "content-length": String(200_000), "content-type": "application/json" }, body: "{}" }));
  assert.equal(r.status, 413);
});

test("reads are kept for a few seconds, and what prepares a transaction is not", async () => {
  const w = world();
  let resolved = 0;
  const c = connector(w, { resolve: async () => (resolved++, answer) });
  for (let i = 0; i < 3; i++) await c.call("search", { query: "swap eth usd" });
  assert.equal(resolved, 1, "three identical searches read the chain once");
  await c.call("search", { query: "another one" });
  assert.equal(resolved, 2);
  assert.equal(tools.filter((t) => !t.cached).map((t) => t.name).sort().join(), "assemble_purchase,prepare_bid,prepare_exit_and_claim,prepare_open,prepare_purchase,prepare_settlement");
});

test("an answer larger than the bound is refused, not cut", async () => {
  const w = world();
  const c = connector(w, { resolve: async () => ({ state: "unresolved", name: "x".repeat(MAX_OUTPUT), reason: "no_search_match" }) as Answer });
  const r = await c.call("search", { query: "huge" });
  assert.equal((r.structuredContent as any).code, "too_large");
  assert.ok(JSON.stringify(r.structuredContent).length < 1_000);
  void a;
});

test("a spoofed first X-Forwarded-For entry does not buy a fresh limit", async () => {
  const c = connector(world(), { resolve: async () => answer }, { perMinute: 2 });
  const post = (spoof: string) =>
    c.handler(new Request(URL_, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-forwarded-for": `${spoof}, 198.51.100.9` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }));
  await post("1.1.1.1");
  await post("2.2.2.2");
  assert.equal((await post("3.3.3.3")).status, 429);
});

test("a body over the bound is refused by its bytes, with no Content-Length", async () => {
  const c = connector(world(), { resolve: async () => answer });
  const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
  const body = new ReadableStream({ start(ctl) { for (let i = 0; i < 5; i++) ctl.enqueue(chunk); ctl.close(); } });
  const res = await c.handler(new Request(URL_, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body, duplex: "half" } as RequestInit));
  assert.equal(res.status, 413);
});
