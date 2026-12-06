import assert from "node:assert/strict";
import { test } from "node:test";
import { type Address, type Hex, toFunctionSelector } from "viem";
import type { BlockAccessList } from "../src/bal.ts";
import { IMPLEMENTATION_SLOT, type Tx, type WatchSet, classify } from "../src/policy.ts";

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const w = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const RANKER = a(1);
const RESOLVER = a(2);
const PROVIDER_RESOLVER = a(3);
const PROVIDER = a(4);
const OPERATOR = a(5);
const KEEPER = a(6);
const STRANGER = a(7);
const FACTORY = a(8);
const SCORES = a(9);

const set: WatchSet = {
  watched: new Map([
    [RESOLVER, { address: RESOLVER, role: "title-resolver" }],
    [PROVIDER_RESOLVER, { address: PROVIDER_RESOLVER, role: "provider-resolver", provider: PROVIDER, label: "alpha" }],
  ]),
  rules: [
    { name: "ranker close", to: RANKER, selectors: [toFunctionSelector("close(string)")], from: "any", writes: [RESOLVER] },
    {
      name: "provider records",
      to: PROVIDER_RESOLVER,
      selectors: [toFunctionSelector("setText(bytes,string,string)")],
      from: [PROVIDER],
      writes: [PROVIDER_RESOLVER],
    },
    { name: "deploy", to: FACTORY, selectors: [], from: [OPERATOR], writes: [RESOLVER, PROVIDER_RESOLVER], code: true },
  ],
  consentAccounts: new Map([[PROVIDER, [PROVIDER]]]),
  timing: [{ name: "scorebook", address: SCORES, period: 300 }],
  scoreBook: SCORES,
  reloadOn: [PROVIDER_RESOLVER],
};

const block = { number: 100n, hash: w(1), timestamp: 3_000_123n };
const tx = (index: number, to: Address, signature: string, from: Address): Tx => ({
  index,
  hash: w(1000 + index),
  from,
  to,
  input: `${toFunctionSelector(signature)}00`,
});
const write = (address: Address, slot: Hex, index: number): BlockAccessList[number] => ({
  address,
  storageChanges: [{ slot, changes: [{ index, value: w(1) }] }],
  storageReads: [],
  codeChanges: [],
});

test("a keeper's ranker close explains its writes to the title resolver", () => {
  const txs = [tx(0, RANKER, "close(string)", KEEPER)];
  const r = classify(block, [write(RESOLVER, w(3), 1)], txs, set);
  assert.deepEqual(r.findings, []);
});

test("the same write from any other flow is an alarm carrying block, address, slot, tx and reason", () => {
  const txs = [tx(0, RESOLVER, "setText(bytes,string,string)", STRANGER)];
  const [f] = classify(block, [write(RESOLVER, w(3), 1)], txs, set).findings;
  assert.equal(f.kind, "unexpected_write");
  assert.equal(f.blocking, true);
  assert.equal(f.block, 100);
  assert.equal(f.address, RESOLVER);
  assert.equal(f.slot, w(3));
  assert.equal(f.tx, w(1000));
  assert.equal(f.role, "title-resolver");
  assert.match(f.reason, /no known flow/);
});

test("a known contract called with another selector, or by another sender, is not explained", () => {
  const wrongSelector = [tx(0, RANKER, "rank(string,uint64)", KEEPER)];
  assert.equal(classify(block, [write(RESOLVER, w(3), 1)], wrongSelector, set).findings[0].kind, "unexpected_write");
  const wrongSender = [tx(0, PROVIDER_RESOLVER, "setText(bytes,string,string)", STRANGER)];
  assert.equal(classify(block, [write(PROVIDER_RESOLVER, w(3), 1)], wrongSender, set).findings[0].kind, "unexpected_write");
});

test("a provider's own record write is expected but voids its cached consents", () => {
  const txs = [tx(0, PROVIDER_RESOLVER, "setText(bytes,string,string)", PROVIDER)];
  const r = classify(block, [write(PROVIDER_RESOLVER, w(3), 1)], txs, set);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].kind, "consent_invalidated");
  assert.equal(r.findings[0].blocking, false);
  assert.equal(r.reload, true);
});

test("writes by system calls or withdrawals are alarms", () => {
  const r = classify(block, [write(RESOLVER, w(3), 0), write(PROVIDER_RESOLVER, w(3), 2)], [tx(0, RANKER, "close(string)", KEEPER)], set);
  assert.deepEqual(
    r.findings.map((f) => f.kind),
    ["unexpected_write", "unexpected_write"],
  );
});

test("the implementation slot may only be set by the transaction that deploys the proxy", () => {
  const deploy = [{ index: 0, hash: w(9), from: OPERATOR, to: FACTORY, input: "0x12345678" as Hex }];
  const created = { ...write(RESOLVER, IMPLEMENTATION_SLOT, 1), codeChanges: [{ index: 1, code: "0x60" as Hex }] };
  assert.deepEqual(classify(block, [created], deploy, set).findings, []);
  // an upgrade, even by the operator through the factory, is not a deployment
  const [f] = classify(block, [write(RESOLVER, IMPLEMENTATION_SLOT, 1)], deploy, set).findings;
  assert.equal(f.kind, "implementation_changed");
});

test("code appearing outside a deployment flow is an alarm", () => {
  const entry = { address: RESOLVER, storageChanges: [], storageReads: [], codeChanges: [{ index: 1, code: "0xef0100" as Hex }] };
  const [f] = classify(block, [entry], [tx(0, RANKER, "close(string)", KEEPER)], set).findings;
  assert.equal(f.kind, "code_change");
});

test("code changes on a listed ENSIP-28 account invalidate the provider's consents", () => {
  const entry = { address: PROVIDER, storageChanges: [], storageReads: [], codeChanges: [{ index: 1, code: "0xef0100" as Hex }] };
  const [f] = classify(block, [entry], [tx(0, PROVIDER, "x()", PROVIDER)], set).findings;
  assert.equal(f.kind, "consent_invalidated");
  assert.equal(f.provider, PROVIDER);
});

test("timing rows give the writer's tx index, the reads, and the phase in the cycle", () => {
  const entry = { ...write(SCORES, w(1), 2), storageReads: [w(5), w(6)] };
  const txs = [tx(0, STRANGER, "x()", STRANGER), tx(1, SCORES, "close(uint64)", KEEPER)];
  const rows = classify(block, [entry], txs, set).timing;
  assert.deepEqual(
    rows.map((r) => [r.txIndex, r.writes, r.reads, r.phase, r.from]),
    [
      [1, 1, 0, 123, KEEPER],
      [null, 0, 2, 123, null],
    ],
  );
});

// The root name's entry in the .eth registry
const ETH_REGISTRY = a(20);
const ROOT_REGISTRY = a(21);
const ROOT_RESOLVER = a(22);
const anchored: WatchSet = {
  ...set,
  operator: OPERATOR,
  anchor: { address: ETH_REGISTRY, subregistrySlot: w(100), resolverSlot: w(101), subregistry: ROOT_REGISTRY, resolver: ROOT_RESOLVER },
};
/** A packed entry word: `address` at bits 64..223 above `low` (versions or expiry). */
const packedHex = (address: Address, low = 0n) => `0x${((BigInt(address) << 64n) | low).toString(16).padStart(64, "0")}` as Hex;
const entryWrite = (slot: Hex, value: Hex, index = 1): BlockAccessList[number] => ({
  address: ETH_REGISTRY,
  storageChanges: [{ slot, changes: [{ index, value }] }],
  storageReads: [],
  codeChanges: [],
});
const setResolverTx = (from: Address) => [tx(0, ETH_REGISTRY, "setResolver(uint256,address)", from)];

test("repointing the root name's resolver or subregistry is a blocking alarm", () => {
  const r = classify(block, [entryWrite(w(101), packedHex(STRANGER, 99n))], setResolverTx(OPERATOR), anchored);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].kind, "anchor_changed");
  assert.equal(r.findings[0].role, "eth-anchor");
  assert.equal(r.findings[0].blocking, true);
  assert.equal(r.reload, true);
  const sub = classify(block, [entryWrite(w(100), packedHex(STRANGER))], setResolverTx(OPERATOR), anchored);
  assert.match(sub.findings[0].reason, /subregistry changed/);
});

test("a renewal that keeps the pointers, and the rest of the .eth registry, raise nothing", () => {
  assert.deepEqual(classify(block, [entryWrite(w(101), packedHex(ROOT_RESOLVER, 12345n))], setResolverTx(STRANGER), anchored).findings, []);
  assert.deepEqual(classify(block, [entryWrite(w(7), packedHex(STRANGER))], setResolverTx(STRANGER), anchored).findings, []);
});

test("a planned operator call is expected; the same call from anyone else is not", () => {
  const planned = (t: Tx) => t.from === OPERATOR && t.hash === w(1000);
  assert.deepEqual(classify(block, [entryWrite(w(101), packedHex(STRANGER))], setResolverTx(OPERATOR), anchored, planned).findings, []);
  assert.equal(classify(block, [entryWrite(w(101), packedHex(STRANGER))], setResolverTx(STRANGER), anchored, planned).findings.length, 1);
  // planned calls also cover tree writes no rule explains
  const txs = [tx(0, RESOLVER, "setText(bytes,string,string)", OPERATOR)];
  assert.deepEqual(classify(block, [write(RESOLVER, w(3), 1)], txs, anchored, planned).findings, []);
});

test("rules scoped to slots explain only those slots", () => {
  const scoped: WatchSet = {
    ...set,
    rules: [{ name: "scoped", to: RANKER, selectors: [], from: "any", writes: [RESOLVER], slots: () => [w(3)] }],
  };
  const txs = [tx(0, RANKER, "x()", STRANGER)];
  assert.deepEqual(classify(block, [write(RESOLVER, w(3), 1)], txs, scoped).findings, []);
  assert.equal(classify(block, [write(RESOLVER, w(4), 1)], txs, scoped).findings[0].kind, "unexpected_write");
});
