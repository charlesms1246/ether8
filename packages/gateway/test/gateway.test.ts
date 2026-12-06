import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { makeEntry } from "@ether8/indexer/entry";
import { verify } from "@ether8/indexer/merkle";
import { dictionaryHash } from "@ether8/names/hash";
import { type Hex, encodeFunctionData, namehash, parseAbi, recoverAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { decodeMatch, matchDigest } from "../src/answer.ts";
import type { Chain } from "../src/chain.ts";
import { dnsDecode, dnsEncode } from "../src/dns.ts";
import { createGateway } from "../src/gateway.ts";
import { type Row, buildIndex, loadIndexDir } from "../src/index-data.ts";
import { createGatewayServer } from "../src/server.ts";

const signer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const RESOLVER = "0x00000000000000000000000000000000000e7e08" as const;
const NOW = 1_800_000_000n;
const resolveAbi = parseAbi(["function resolve(bytes name, bytes data) view returns (bytes)"]);
const addrAbi = parseAbi(["function addr(bytes32 node) view returns (address)"]);

function row(endpoint: string, description: string, status: "listed" | "live"): Row {
  const entry = makeEntry({ source: "cdp", endpoint, networks: ["eip155:11155111"], description, intent: null });
  const intent = description.startsWith("intent:") ? description.slice("intent:".length) : null;
  return { key: `|${endpoint}|`, ...entry, intent, status };
}

const rows = [
  row("https://alpha.example/mcp", "intent:swap-eth-usd", "live"),
  row("https://zeta.example/mcp", "intent:swap-eth-usd", "live"),
  row("https://dead.example/mcp", "intent:bridge-eth", "listed"),
  row("https://lend.example/mcp", "intent:lend-dai", "live"),
  row("https://other.example/mcp", "no intent", "live"),
];
const index = buildIndex(rows);

function fakeChain(over: Partial<Chain> = {}, live = new Set(["best.swap-eth-usd.ether8.eth", "best.bridge-eth.ether8.eth"])): Chain {
  return {
    chainId: 11155111,
    resolver: RESOLVER,
    signer: async () => signer.address,
    dictionary: async () => dictionaryHash(),
    roots: async () => [
      { epoch: 9n, root: `0x${"11".repeat(32)}` },
      { epoch: 8n, root: index.root },
    ],
    isLive: async (canonical) => live.has(canonical),
    ...over,
  };
}

const gateway = (chain = fakeChain()) => createGateway({ chain, index, signer, ttl: 300, now: () => NOW });
const request = (name: string) =>
  encodeFunctionData({ abi: resolveAbi, functionName: "resolve", args: [dnsEncode(name), encodeFunctionData({ abi: addrAbi, args: [namehash(name)] })] });

test("DNS names round-trip and malformed ones are refused", () => {
  assert.equal(dnsEncode("best.swap-eth-usd.ether8.eth"), "0x04626573740c737761702d6574682d7573640665746865723803657468" + "00");
  assert.equal(dnsDecode(dnsEncode("a.b.eth")), "a.b.eth");
  assert.throws(() => dnsDecode("0x0461"));
  assert.throws(() => dnsDecode("0x00ff"));
});

test("a typo gets a signed match with a proof of the lowest-keyed live entry", async () => {
  const query = "best.swpethusd.ether8.eth";
  const { data, lookup } = await gateway().handle(request(query));
  const m = decodeMatch(data);
  assert.equal(dnsDecode(m.canonical), "best.swap-eth-usd.ether8.eth");
  assert.equal(m.epoch, 8n);
  assert.equal(m.intent, "swap-eth-usd");
  assert.equal(m.endpoint, "https://alpha.example/mcp");
  assert.equal(m.status, 1);
  assert.equal(m.dictionary, dictionaryHash());
  assert.equal(m.expires, NOW + 300n);
  assert.equal(lookup.epoch, 8n);

  const leaf = index.entryFor("swap-eth-usd")!.leaf;
  assert.ok(verify(m.proof, index.root, leaf));
  const digest = matchDigest(11155111, RESOLVER, dnsEncode(query), m, leaf);
  assert.equal(await recoverAddress({ hash: digest, signature: m.signature }), signer.address);
});

const noMatch = async (query: string, reason: string, chain?: Chain) => {
  const { data, lookup } = await gateway(chain).handle(request(query));
  assert.equal(decodeMatch(data).canonical, "0x");
  assert.equal(decodeMatch(data).signature, "0x");
  assert.equal((lookup.result as { reason: string }).reason, reason);
};

test("no match is an empty answer", async () => {
  await noMatch("best.xyzzy.ether8.eth", "unknown_intent");
  await noMatch("audt.ether8.eth", "low_confidence");
});

test("dead entries are not routable", async () => {
  // bridge-eth is live on chain but its only index entry is listed, not live
  await noMatch("best.brigde-eth.ether8.eth", "not_indexed");
});

test("a canonical name that is not live is no match", async () => {
  await noMatch("best.lnd-dai.ether8.eth", "not_live");
});

test("an index the chain has not committed is never served", async () => {
  await noMatch("best.swpethusd.ether8.eth", "index_mismatch", fakeChain({ roots: async () => [{ epoch: 9n, root: `0x${"11".repeat(32)}` }] }));
});

test("a gateway whose key or dictionary the resolver does not trust answers no match", async () => {
  await noMatch("best.swpethusd.ether8.eth", "misconfigured", fakeChain({ signer: async () => RESOLVER }));
  await noMatch("best.swpethusd.ether8.eth", "misconfigured", fakeChain({ dictionary: async () => `0x${"00".repeat(32)}` as Hex }));
});

test("the HTTP front serves both EIP-3668 forms", async () => {
  const files = { "/index/root.json": { type: "application/json", body: '{"root":"0x1"}' } };
  const server = createGatewayServer({ gateway: gateway(), files });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const data = request("best.swpethusd.ether8.eth");
    const post = await fetch(`${base}/lookup`, { method: "POST", body: JSON.stringify({ sender: RESOLVER, data }) });
    assert.equal(post.status, 200);
    assert.equal(post.headers.get("access-control-allow-origin"), "*");
    const posted = (await post.json()) as { data: Hex };
    const get = await fetch(`${base}/lookup/${RESOLVER}/${data}.json`);
    assert.deepEqual(await get.json(), posted);
    assert.equal(dnsDecode(decodeMatch(posted.data).canonical), "best.swap-eth-usd.ether8.eth");

    const bad = await fetch(`${base}/lookup`, { method: "POST", body: JSON.stringify({ data: "0x1234" }) });
    assert.equal(bad.status, 400);
    assert.equal((await fetch(`${base}/elsewhere`)).status, 404);
    const root = await fetch(`${base}/index/root.json`);
    assert.equal(root.status, 200);
    assert.equal(await root.text(), '{"root":"0x1"}');
  } finally {
    server.close();
  }
});

test("an index directory is served only if complete and consistent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-index-"));
  const write = (meta: object) => {
    writeFileSync(join(dir, "entries.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(join(dir, "root.json"), JSON.stringify(meta));
  };
  write({ root: index.root, count: index.count, incomplete: false });
  assert.equal((await loadIndexDir(dir)).index.root, index.root);
  write({ root: index.root, count: index.count, incomplete: true });
  await assert.rejects(loadIndexDir(dir), /complete/);
  write({ root: `0x${"22".repeat(32)}`, count: index.count, incomplete: false });
  await assert.rejects(loadIndexDir(dir), /does not match/);
});
