// readTree and the tree's rules against a scripted chain: no node needed.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Address,
  type Hex,
  encodeAbiParameters,
  encodeFunctionData,
  hexToBigInt,
  labelhash,
  namehash,
  pad,
  toFunctionSelector,
  toHex,
} from "viem";
import { packetToBytes } from "viem/ens";
import { classify } from "../src/policy.ts";
import { dnsNamehash, mappingSlot, readTree, treeRules, watchSet } from "../src/tree.ts";

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const RANKER = a(1), AWARDER = a(2), TITLE_RESOLVER = a(3), ROOT_REGISTRY = a(4), ALIASES = a(5), SCORES = a(6), BOOK = a(7);
const ETH = a(8), SEARCH = a(9), OPERATOR = a(10), PROVIDER_REGISTRY = a(11), TITLES = a(12), SPONSOR = a(13), FACTORY = a(14);
const ANCHOR_INDEX = 264n, RECORD_IDS_INDEX = 259n;

/** A chain where the root name is answered by a search resolver in front of the tree resolver. */
function chain(rootResolver: Address, sponsor: Address | null) {
  const reads: Record<string, unknown> = {
    [`${RANKER}:AWARDER`]: AWARDER,
    [`${RANKER}:SCORES`]: SCORES,
    [`${RANKER}:PROVIDERS`]: BOOK,
    [`${AWARDER}:RESOLVER`]: TITLE_RESOLVER,
    [`${AWARDER}:ROOT_REGISTRY`]: ROOT_REGISTRY,
    [`${AWARDER}:ALIASES`]: ALIASES,
    [`${AWARDER}:owner`]: RANKER,
    [`${ETH}:getSubregistry`]: ROOT_REGISTRY,
    [`${ETH}:getResolver`]: rootResolver,
    [`${SEARCH}:RESOLVER`]: TITLE_RESOLVER,
    [`${SEARCH}:ALIASES`]: ALIASES,
    [`${ALIASES}:owner`]: OPERATOR,
    [`${ROOT_REGISTRY}:getSubregistry`]: (label: string) => (label === "providers" ? PROVIDER_REGISTRY : TITLES),
    [`${SCORES}:EPOCH_SECONDS`]: 300,
    [`${TITLE_RESOLVER}:getRecordId`]: 2n,
  };
  if (sponsor) reads[`${AWARDER}:sponsor`] = sponsor;
  const key = toHex(hexToBigInt(labelhash("ether8")) & ~0xffffffffn, { size: 32 });
  const entry = mappingSlot(key, ANCHOR_INDEX);
  const storage: Record<string, Hex> = {
    [`${ETH}:${entry}`]: pad(toHex(BigInt(ROOT_REGISTRY) << 64n)),
    [`${ETH}:${pad(toHex(hexToBigInt(entry) + 1n))}`]: pad(toHex(BigInt(rootResolver) << 64n)),
    [`${TITLE_RESOLVER}:${mappingSlot(namehash("best.swap-eth-usd.ether8.eth"), RECORD_IDS_INDEX)}`]: pad(toHex(2n)),
  };
  return {
    readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args?: unknown[] }) => {
      const value = reads[`${address}:${functionName}`];
      if (value === undefined) throw new Error(`reverted: ${address}.${functionName}`);
      return typeof value === "function" ? value(...(args ?? [])) : value;
    },
    getStorageAt: async ({ address, slot }: { address: Address; slot: Hex }) => storage[`${address}:${slot}`] ?? pad("0x0"),
    getChainId: async () => 11155111,
    getBlockNumber: async () => 1n,
    getLogs: async () => [],
  } as never;
}
const cfg = { ranker: RANKER, ethRegistry: ETH, rootLabel: "ether8", intents: ["swap-eth-usd"], verifiableFactory: FACTORY };

test("a search resolver at the root is accepted when it forwards to the tree's resolver", async () => {
  const tree = await readTree(chain(SEARCH, SPONSOR), cfg);
  assert.equal(tree.rootResolver, SEARCH);
  assert.equal(tree.searchResolver, SEARCH);
  assert.equal(tree.recordIdsIndex, RECORD_IDS_INDEX);
  assert.equal(tree.anchor.resolver, SEARCH);
  assert.equal(tree.sponsor, SPONSOR);
  const { set } = await watchSet(chain(SEARCH, SPONSOR), cfg);
  assert.equal(set.watched.get(SEARCH)?.role, "search-resolver");
});

test("a root resolver that neither is nor forwards to the tree's resolver is refused", async () => {
  await assert.rejects(readTree(chain(a(99), null), cfg), /neither is nor forwards/);
  const plain = await readTree(chain(TITLE_RESOLVER, null), cfg);
  assert.equal(plain.searchResolver, undefined);
  assert.equal(plain.sponsor, undefined);
});

test("DNS-encoded names hash like their text form", () => {
  const name = "teh-swpa.ether8.eth";
  assert.equal(dnsNamehash(toHex(packetToBytes(name))), namehash(name));
});

test("materialise from anyone may write only the linked name's record id; the sponsor's award may write titles", async () => {
  const tree = await readTree(chain(SEARCH, SPONSOR), cfg);
  const rules = treeRules(tree, cfg);
  const { set } = await watchSet(chain(SEARCH, SPONSOR), cfg);
  set.rules = rules;
  const alias = toHex(packetToBytes("teh-swpa.ether8.eth"));
  const input = `${toFunctionSelector("materialise(bytes,bytes)")}${encodeAbiParameters([{ type: "bytes" }, { type: "bytes" }], [alias, "0x01"]).slice(2)}` as Hex;
  const txs = [{ index: 0, hash: pad("0x1"), from: a(77), to: SEARCH, input }];
  const block = { number: 1n, hash: pad("0x1"), timestamp: 1n };
  const write = (slot: Hex) => [{ address: TITLE_RESOLVER, storageChanges: [{ slot, changes: [{ index: 1, value: pad("0x2") }] }], storageReads: [], codeChanges: [] }];

  const aliasSlot = mappingSlot(namehash("teh-swpa.ether8.eth"), RECORD_IDS_INDEX);
  assert.deepEqual(classify(block, write(aliasSlot), txs, set).findings, []);
  const other = classify(block, write(mappingSlot(namehash("best.swap-eth-usd.ether8.eth"), RECORD_IDS_INDEX)), txs, set).findings;
  assert.equal(other[0].kind, "unexpected_write", "materialise cannot repoint a canonical name");

  const award = [{ index: 0, hash: pad("0x2"), from: a(78), to: SPONSOR, input: encodeFunctionData({ abi: [{ type: "function", name: "award", inputs: [{ type: "string" }], outputs: [], stateMutability: "nonpayable" }], functionName: "award", args: ["swap-eth-usd"] }) }];
  assert.deepEqual(classify(block, write(pad("0x1234")), award, set).findings, []);
});
