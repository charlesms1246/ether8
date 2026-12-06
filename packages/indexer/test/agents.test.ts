import assert from "node:assert/strict";
import { test } from "node:test";
import { type Address, decodeFunctionData, encodeAbiParameters, encodeFunctionResult, parseAbi } from "viem";
import { entryKey } from "../src/entry.ts";
import { getJsonGuarded } from "../src/http.ts";
import {
  type AgentDeps,
  type CallReader,
  agentItems,
  agentsSource,
  chooseEndpoint,
  decodeDataUri,
  fetchUrl,
  normaliseAgent,
  parseCard,
  registries,
  rpcCalls,
  topAgentId,
} from "../src/sources/agents.ts";

const abi = parseAbi([
  "function ownerOf(uint256 agentId) view returns (address)",
  "function tokenURI(uint256 agentId) view returns (string)",
  "function getIdentityRegistry() view returns (address)",
  "function getClients(uint256 agentId) view returns (address[])",
  "function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)",
]);

const ID = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" as Address;
const REP = "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63" as Address;
const OTHER = "0x8004A818BFB912233c491871b3d84c89A494BD9e" as Address;
const OWNER = "0x17cd53C04D707eF0Dd615EF56c633f02915a7905" as Address;
const CLIENT = "0x6302D9e6DBB22fEC3c350551568Bb39B4b35Ad57" as Address;

const card = (extra: object) => `data:application/json;base64,${Buffer.from(JSON.stringify({ type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1", ...extra })).toString("base64")}`;

/** A fake registry pair: ids 0..top exist except `burned`; URIs from `uris`; id 2 has two feedbacks. */
function fakeChain(top: number, uris: Record<number, string>, opts: { burned?: number[]; repFor?: Address } = {}): { read: CallReader; calls: number[] } {
  const calls: number[] = [];
  const read: CallReader = async (_chain, list) => {
    calls.push(list.length);
    return list.map(({ to, data }) => {
      const { functionName, args } = decodeFunctionData({ abi, data });
      const id = args && typeof args[0] === "bigint" ? Number(args[0]) : -1;
      if (to === ID) {
        if (id < 0 || id > top || opts.burned?.includes(id)) return null;
        if (functionName === "ownerOf") return encodeFunctionResult({ abi, functionName, result: OWNER });
        if (functionName === "tokenURI") return encodeFunctionResult({ abi, functionName, result: uris[id] ?? "" });
      }
      if (to === REP) {
        if (functionName === "getIdentityRegistry") return encodeFunctionResult({ abi, functionName, result: opts.repFor ?? ID });
        if (functionName === "getClients") return encodeFunctionResult({ abi, functionName, result: id === 2 ? [CLIENT] : [] });
        if (functionName === "getSummary") return encodeAbiParameters([{ type: "uint64" }, { type: "int128" }, { type: "uint8" }], [2n, 150n, 2]);
      }
      return null;
    });
  };
  return { read, calls };
}

function deps(read: CallReader, over: Partial<AgentDeps> = {}): AgentDeps {
  return {
    read,
    fetchJson: async () => null,
    registries: () => [{ chainId: 1, identity: ID, reputation: REP }],
    maxPerChain: 100,
    maxFetch: 10,
    maxFetchPerHost: 10,
    ipfsGateway: "https://gw.example/ipfs/",
    ...over,
  };
}

test("topAgentId finds the newest id by binary search, and -1 for an empty registry", async () => {
  for (const top of [0, 1, 2, 5, 1000, 1234325]) {
    assert.equal(await topAgentId(fakeChain(top, {}).read, 1, ID), BigInt(top), String(top));
  }
  assert.equal(await topAgentId(fakeChain(-1, {}).read, 1, ID), -1n);
});

test("cards: data URIs decode, services or legacy endpoints, malformed members dropped", () => {
  assert.deepEqual(decodeDataUri(card({ name: "a" })), { type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1", name: "a" });
  assert.deepEqual(decodeDataUri(`data:application/json,${encodeURIComponent('{"name":"b"}')}`), { name: "b" });
  assert.deepEqual(decodeDataUri('data:application/json;charset=utf-8,{"name":"c"}'), { name: "c" });
  assert.equal(decodeDataUri("data:application/json;base64,!!!"), null);
  assert.equal(decodeDataUri("https://x.example/a.json"), null);
  assert.deepEqual(parseCard({ name: "n", endpoints: [{ name: "MCP", endpoint: "https://m" }, { name: 1 }], supportedTrust: ["reputation", 3] }), {
    name: "n",
    description: undefined,
    services: [{ name: "MCP", endpoint: "https://m" }],
    supportedTrust: ["reputation"],
  });
  assert.equal(parseCard([1]), null);
  assert.equal(fetchUrl("ipfs://bafyabc/card.json", "https://gw/ipfs/"), "https://gw/ipfs/bafyabc/card.json");
  assert.equal(fetchUrl("https://a/b", "https://gw/"), "https://a/b");
  assert.equal(fetchUrl("http://a/b", "https://gw/"), null);
});

test("attacker-written cards are bounded: data URI size, services, trust models, ENS, endpoint length and credentials", () => {
  assert.equal(decodeDataUri(`data:application/json,${JSON.stringify({ name: "x".repeat(300 * 1024) })}`), null);
  const big = parseCard({
    services: [
      { name: "n".repeat(65), endpoint: "https://long-name" },
      { name: "web", endpoint: `https://x/${"a".repeat(2048)}` },
      ...Array.from({ length: 20 }, (_, i) => ({ name: `s${i}`, endpoint: `https://s${i}` })),
    ],
    supportedTrust: ["t".repeat(65), ...Array.from({ length: 10 }, (_, i) => `t${i}`)],
  })!;
  assert.equal(big.services.length, 16);
  assert.equal(big.services[0].name, "s0");
  assert.deepEqual(big.supportedTrust, ["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7"]);
  assert.equal(chooseEndpoint([{ name: "MCP", endpoint: "https://user:pass@mcp.example/" }]), null);
  assert.equal(chooseEndpoint([{ name: "MCP", endpoint: "https://user@mcp.example/" }]), null);
  const entry = (ens: string) =>
    normaliseAgent({ chainId: 1, registry: ID, id: "1", owner: OWNER, cardSource: "data", card: { services: [{ name: "ENS", endpoint: ens }] } })!;
  assert.equal(entry(`${"a".repeat(252)}.eth`).agent!.ens, undefined);
  assert.equal(entry("ok.eth").agent!.ens, "ok.eth");
});

test("endpoint choice: https only, MCP before A2A before web, ENS is never an endpoint", () => {
  assert.deepEqual(
    chooseEndpoint([
      { name: "web", endpoint: "https://site" },
      { name: "A2A", endpoint: "https://a2a/.well-known/agent-card.json" },
      { name: "MCP", endpoint: "https://mcp" },
      { name: "ENS", endpoint: "https://not-an-endpoint.eth" },
    ]),
    { endpoint: "https://mcp", probe: "mcp" },
  );
  assert.deepEqual(chooseEndpoint([{ name: "A2A", endpoint: "https://a2a" }, { name: "MCP", endpoint: "http://insecure" }]), { endpoint: "https://a2a", probe: "get" });
  assert.equal(chooseEndpoint([{ name: "ENS", endpoint: "x.eth" }]), null);
});

test("agent items: newest first, burned ids skipped, cards read within the fetch budget, reputation counted", async () => {
  const uris = {
    5: card({ name: "Swapper", description: "Swap ETH to USDC with the best route", services: [{ name: "MCP", endpoint: "https://swapper.example/mcp" }, { name: "ENS", endpoint: "swapper.eth" }], supportedTrust: ["reputation"] }),
    4: "https://cards.example/4.json",
    3: "https://cards.example/3.json",
    2: "ipfs://bafy2",
    1: "http://insecure.example/1.json",
  };
  const fetched: string[] = [];
  const { read } = fakeChain(5, uris, { burned: [0] });
  const items = await agentItems(
    deps(read, {
      maxFetchPerHost: 1,
      fetchJson: async (url) => {
        fetched.push(url);
        return url.includes("bafy2") ? { name: "Signal", description: "BTC signal", services: [{ name: "A2A", endpoint: "https://sig.example/a2a" }] } : { name: "Four" };
      },
    }),
  );
  assert.deepEqual(items.map((i) => i.id), ["5", "4", "3", "2", "1"]);
  assert.deepEqual(fetched, ["https://cards.example/4.json", "https://gw.example/ipfs/bafy2"]);
  assert.deepEqual(items.map((i) => i.cardSource), ["data", "https", "unfetched", "ipfs", "unreadable"]);
  assert.deepEqual(items[3].reputation, { clients: 1, feedback: 2 });
  assert.deepEqual(items[0].reputation, { clients: 0, feedback: 0 });

  const [swapper, four, three, signal] = items.map(normaliseAgent).map((e) => e!);
  assert.equal(swapper.endpoint, "https://swapper.example/mcp");
  assert.equal(swapper.intent, "swap-eth-usdc");
  assert.equal(swapper.agent!.ens, "swapper.eth");
  assert.deepEqual(swapper.agent!.services, ["MCP", "ENS"]);
  assert.deepEqual(swapper.agent!.supportedTrust, ["reputation"]);
  assert.equal(swapper.address, ID);
  assert.deepEqual(swapper.networks, ["eip155:1"]);
  assert.equal(entryKey(swapper), `agents|eip155:1|${ID.toLowerCase()}|5`);
  assert.equal(four.endpoint, `eip155:1:${ID}#4`);
  assert.equal(three.intent, null);
  assert.equal(signal.intent, "signal-btc");
  assert.equal(agentsSource(() => deps(read)).probeKind!(items[0]), "mcp");
  assert.equal(agentsSource(() => deps(read)).probeKind!(items[3]), "get");
});

test("a reputation registry paired with another identity registry is not read", async () => {
  const { read } = fakeChain(2, {}, { repFor: OTHER });
  const items = await agentItems(deps(read));
  assert.ok(items.every((i) => i.reputation === undefined));
});

test("chains interleave, and the per-chain bound splits between a chain's registries", async () => {
  const { read } = fakeChain(50, {});
  const items = await agentItems(
    deps(read, {
      maxPerChain: 10,
      registries: () => [
        { chainId: 1, identity: ID },
        { chainId: 1, identity: ID },
        { chainId: 8453, identity: ID },
      ],
    }),
  );
  assert.equal(items.filter((i) => i.chainId === 1).length, 10);
  assert.equal(items.filter((i) => i.chainId === 8453).length, 10);
  assert.deepEqual(items.slice(0, 4).map((i) => i.chainId), [1, 8453, 1, 8453]);
});

test("registries: measured defaults, Sepolia from the environment, or an override", () => {
  const def = registries({ ERC8004_IDENTITY_REGISTRY: OTHER.toLowerCase() });
  assert.deepEqual(def.map((r) => r.chainId), [1, 1, 8453, 11155111]);
  assert.equal(def[3].identity, OTHER);
  assert.deepEqual(registries({ AGENTS_REGISTRIES: `8453:${ID}:${REP}` }), [{ chainId: 8453, identity: ID, reputation: REP }]);
});

test("rpcCalls batches eth_call and reads reverts as null", async () => {
  const real = globalThis.fetch;
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    return Response.json(body.map((c: any, i: number) => (i % 2 ? { jsonrpc: "2.0", id: c.id, error: { code: 3, message: "execution reverted" } } : { jsonrpc: "2.0", id: c.id, result: "0x01" })));
  }) as typeof fetch;
  try {
    const out = await rpcCalls(8453, Array.from({ length: 45 }, () => ({ to: ID, data: "0x6352211e" as const })));
    assert.equal(out.length, 45);
    assert.equal(out[0], "0x01");
    assert.equal(out[1], null);
    assert.deepEqual(bodies.map((b) => b.length), [40, 5]);
    assert.equal(bodies[0][0].method, "eth_call");
  } finally {
    globalThis.fetch = real;
  }
});

test("agent cards are fetched only from public https hosts, capped", async () => {
  const pub = async () => ["93.184.216.34"];
  const ok = (async () => Response.json({ name: "x" })) as unknown as typeof fetch;
  assert.deepEqual(await getJsonGuarded("https://a.example/c.json", 1000, pub, ok), { name: "x" });
  assert.equal(await getJsonGuarded("http://a.example/c.json", 1000, pub, ok), null);
  assert.equal(await getJsonGuarded("https://a.example/c.json", 1000, async () => ["10.0.0.1"], ok), null);
  assert.equal(await getJsonGuarded("https://a.example/c.json", 4, pub, ok), null);
  const redirect = (async () => new Response(null, { status: 302, headers: { location: "https://b" } })) as unknown as typeof fetch;
  assert.equal(await getJsonGuarded("https://a.example/c.json", 1000, pub, redirect), null);
});

// Opt-in: ETHER8_LIVE=1 reads the newest 5 agents on Base and Sepolia.
test("live: the newest agents on Base and Sepolia read from the registries", { skip: process.env.ETHER8_LIVE !== "1" }, async () => {
  const items = await agentItems({
    read: rpcCalls,
    fetchJson: (url) => getJsonGuarded(url),
    registries: () => registries().filter((r) => r.chainId !== 1),
    maxPerChain: 5,
    maxFetch: 2,
    maxFetchPerHost: 1,
    ipfsGateway: "https://ipfs.io/ipfs/",
  });
  assert.ok(items.filter((i) => i.chainId === 8453).length >= 1);
  assert.ok(items.filter((i) => i.chainId === 11155111).length >= 1);
  assert.ok(items.every((i) => /^0x[0-9a-fA-F]{40}$/.test(i.owner)));
});
