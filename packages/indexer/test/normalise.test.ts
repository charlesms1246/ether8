import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Entry, type Source, canonicalJson, entryKey, intentFor } from "../src/entry.ts";
import { cdp } from "../src/sources/cdp.ts";
import { circle } from "../src/sources/circle.ts";
import { defillama } from "../src/sources/defillama.ts";
import { mcp } from "../src/sources/mcp.ts";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), "utf8"));
const run = (source: Source, items: unknown[]) => items.map((item) => source.normalise(item));

test("cdp items normalise to x402 entries", () => {
  const [swap, verdict, missing] = run(cdp, fixture("cdp").items);
  assert.equal(missing, null);
  assert.deepEqual({ ...swap!, ioSchemaHash: undefined }, {
    source: "cdp",
    endpoint: "https://swap.example.com/api/quote",
    host: "swap.example.com",
    networks: ["eip155:8453"],
    price: { amount: "50000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", network: "eip155:8453" },
    payTo: "0x17cd53C04D707eF0Dd615EF56c633f02915a7905",
    ioSchemaHash: undefined,
    description: "Swap ETH to USDC on Base, best route",
    intent: "swap-eth-usdc",
    sources: ["cdp"],
    status: "listed",
    claimed: false,
  });
  assert.match(swap!.ioSchemaHash!, /^0x[0-9a-f]{64}$/);
  assert.equal(verdict!.ioSchemaHash, undefined);
  assert.equal(verdict!.intent, null);
});

test("circle items keep every network and hash metadata input/output", () => {
  const [captcha, signal] = run(circle, fixture("circle").items);
  assert.deepEqual(captcha!.networks, ["eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]);
  assert.equal(captcha!.payTo, "0x6302D9e6DBB22fEC3c350551568Bb39B4b35Ad57");
  assert.equal(captcha!.description, "Create a CAPTCHA solve task");
  assert.match(captcha!.ioSchemaHash!, /^0x[0-9a-f]{64}$/);
  assert.equal(captcha!.intent, null);
  assert.equal(signal!.ioSchemaHash, undefined);
  assert.equal(signal!.intent, "signal-btc");
});

test("mcp servers use the first remote, else the registry name", () => {
  const [remote, pkg] = run(mcp, fixture("mcp").servers);
  assert.equal(remote!.endpoint, "https://compare.ac/api/mcp");
  assert.equal(remote!.host, "compare.ac");
  assert.equal(pkg!.endpoint, "io.example/perps-mcp");
  assert.equal(pkg!.host, "");
  // "market" outside "prediction market" is not an action, so "perps" is the only one.
  assert.equal(pkg!.intent, "perp-btc-eth");
  assert.equal(run(mcp, [{}])[0], null);
});

test("defillama protocols use slug, chains and the category's action", () => {
  const [dex, lend, cex, noSlug] = run(defillama, fixture("defillama"));
  assert.equal(dex!.endpoint, "uniswap-v3");
  assert.equal(dex!.host, "app.uniswap.org");
  assert.deepEqual(dex!.networks, ["Ethereum", "Base"]);
  // A swap needs at least one asset; none is named, so no intent.
  assert.equal(dex!.intent, null);
  assert.equal(lend!.intent, "lend-usdc");
  assert.equal(cex!.intent, null);
  assert.equal(noSlug, null);
});

test("dedup key: payTo case, query string and schema hash", () => {
  const base = cdp.normalise(fixture("cdp").items[1]) as Entry;
  const sameish = { ...base, payTo: base.payTo!.toLowerCase(), endpoint: "https://verdict.example.com/api/q-verdict?x=2" };
  assert.equal(entryKey(base), entryKey(sameish));
  // With a payTo the schema hash plays no part; without one it separates entries.
  assert.equal(entryKey(base), entryKey({ ...base, ioSchemaHash: "0x01" }));
  const unpaid = { ...base, payTo: undefined };
  assert.notEqual(entryKey(unpaid), entryKey({ ...unpaid, ioSchemaHash: "0x01" }));
  assert.notEqual(entryKey(base), entryKey(unpaid));
  assert.notEqual(entryKey(base), entryKey({ ...base, endpoint: "https://verdict.example.com/other" }));
  const slug = defillama.normalise(fixture("defillama")[0]) as Entry;
  assert.equal(entryKey(slug), "|uniswap-v3|");
});

test("the same paid resource on CDP and Circle has one key despite different schemas", () => {
  const url = "https://pay.example.com/api/report";
  const payTo = "0xAbCdEf0000000000000000000000000000000001";
  const accept = { scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "1000", payTo };
  const fromCdp = cdp.normalise({
    resource: url,
    description: "Daily report",
    accepts: [accept],
    extensions: { bazaar: { schema: { properties: { input: { type: "object" } } } } },
  })!;
  const fromCircle = circle.normalise({
    resource: url + "?ref=circle",
    accepts: [{ ...accept, payTo: payTo.toLowerCase() }],
    metadata: { description: "Daily report", input: { type: "http", method: "GET" } },
  })!;
  assert.notEqual(fromCdp.ioSchemaHash, fromCircle.ioSchemaHash);
  assert.equal(entryKey(fromCdp), entryKey(fromCircle));
  assert.equal(entryKey(fromCdp), `${payTo.toLowerCase()}|pay.example.com/api/report`);
});

test("intent mapping is deterministic and dictionary-bound", () => {
  const text = "Fast private swap from USDT to DAI and ETH";
  const first = intentFor(text);
  assert.equal(first, "swap-usdt-dai-fast-private");
  for (let i = 0; i < 5; i++) assert.equal(intentFor(text), first);
  assert.equal(intentFor("Lending market for ETH"), "lend-eth");
  assert.equal(intentFor("Real-time ETH market data and news"), null);
  assert.equal(intentFor("Prediction market odds for BTC"), "market-btc");
  assert.equal(intentFor("ETH price feed", "market"), "market-eth");
  assert.equal(intentFor("audit market"), "audit");
  assert.equal(intentFor("security audit"), "audit");
  assert.equal(intentFor("ethereum swaps"), null);
  assert.equal(intentFor("anything about weth", "lend"), "lend-weth");
});

test("canonical JSON sorts keys and drops undefined", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [1, { z: 0, y: undefined }], c: null } }), '{"a":{"c":null,"d":[1,{"z":0}]},"b":1}');
});
