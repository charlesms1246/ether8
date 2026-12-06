// CCIP-Read held to the gateways the chain lists: nothing else is fetched.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ccipRequest, gatewayOrigins } from "../src/ccip.ts";
import { a } from "./fake.ts";

const SENDER = a(0x5e);
const DATA = "0xabcdef";
const allowed = async () => new Set(["https://gateway.example"]);

function fetcher(reply: (url: string, init?: RequestInit) => Response) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const get = (async (url: string, init?: RequestInit) => (calls.push({ url, init }), reply(url, init))) as unknown as typeof fetch;
  return { calls, get };
}
const ok = () => new Response(JSON.stringify({ data: "0x1234" }));

test("a gateway the chain lists is asked, as EIP-3668 says: GET with {data}, POST without", async () => {
  const f = fetcher(ok);
  const request = ccipRequest(allowed, f.get);
  assert.equal(await request({ data: DATA, sender: SENDER, urls: ["https://gateway.example/lookup/{sender}/{data}.json"] }), "0x1234");
  assert.equal(f.calls[0].url, `https://gateway.example/lookup/${SENDER}/${DATA}.json`);
  assert.equal(f.calls[0].init?.method, "GET");
  assert.equal(f.calls[0].init?.redirect, "error");

  await request({ data: DATA, sender: SENDER, urls: ["https://gateway.example/lookup"] });
  assert.equal(f.calls[1].init?.method, "POST");
  assert.deepEqual(JSON.parse(f.calls[1].init?.body as string), { data: DATA, sender: SENDER });
});

test("a URL the chain does not list is never fetched, even among listed ones", async () => {
  const f = fetcher(ok);
  const request = ccipRequest(allowed, f.get);
  for (const url of ["https://evil.example/{data}", "http://gateway.example/{data}", "https://gateway.example.evil.example/{data}", "https://169.254.169.254/latest", "file:///etc/passwd"]) {
    await assert.rejects(request({ data: DATA, sender: SENDER, urls: [url] }), /does not list/);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(await request({ data: DATA, sender: SENDER, urls: ["https://evil.example/x", "https://gateway.example/{data}"] }), "0x1234", "the listed one is still used");
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].url, /^https:\/\/gateway\.example\//);
});

test("a refusal from the gateway is its answer; a failure moves on to the next URL; a bad body is refused", async () => {
  let n = 0;
  const f = fetcher(() => (++n === 1 ? new Response("down", { status: 503 }) : ok()));
  const two = ["https://gateway.example/a/{data}", "https://gateway.example/b/{data}"];
  assert.equal(await ccipRequest(allowed, f.get)({ data: DATA, sender: SENDER, urls: two }), "0x1234");
  assert.equal(f.calls.length, 2);

  const refused = fetcher(() => new Response("no", { status: 404 }));
  await assert.rejects(ccipRequest(allowed, refused.get)({ data: DATA, sender: SENDER, urls: two }), /refused: HTTP 404/);
  assert.equal(refused.calls.length, 1, "another URL would not change a 404");

  await assert.rejects(ccipRequest(allowed, fetcher(() => new Response(JSON.stringify({ data: "nothex" }))).get)({ data: DATA, sender: SENDER, urls: two }), /no data/);
  await assert.rejects(ccipRequest(allowed, fetcher(() => new Response("x".repeat(70_000))).get)({ data: DATA, sender: SENDER, urls: two }), /too large/);
});

test("the listed origins are read from the root resolver's gateways, https only", async () => {
  const client = { readContract: async () => ["https://one.example/lookup", "https://two.example:8443/x/{sender}/{data}.json", "http://plain.example/x", "not a url"] } as never;
  assert.deepEqual([...(await gatewayOrigins(client, a(1)))].sort(), ["https://one.example", "https://two.example:8443"]);
});
