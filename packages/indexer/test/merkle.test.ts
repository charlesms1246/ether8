import assert from "node:assert/strict";
import { test } from "node:test";
import { type Hex, concat, encodeAbiParameters, keccak256, numberToHex, padHex, stringToHex } from "viem";
import { type Entry, entryKey, makeEntry } from "../src/entry.ts";
import { EMPTY_ROOT, buildTree, entryHash, hashPair, leafHash, verify } from "../src/merkle.ts";

const entry = (i: number, status: Entry["status"] = "listed"): Entry => ({
  ...makeEntry({
    source: "cdp",
    endpoint: `https://e${i}.example.com/x`,
    networks: ["eip155:8453"],
    payTo: `0x${i.toString(16).padStart(40, "0")}`,
    description: `entry ${i}`,
    intent: i % 2 ? "swap-eth-usdc" : null,
  }),
  status,
});

// What Solidity's MerkleProof.processProof computes, written out independently.
function ozProcessProof(proof: Hex[], leaf: Hex): Hex {
  let computed = leaf;
  for (const p of proof) {
    computed = BigInt(computed) < BigInt(p) ? keccak256(concat([computed, p])) : keccak256(concat([p, computed]));
  }
  return computed;
}

// abi.encode(string, string, uint8, bytes32) laid out by hand: four head words, then each string.
function word(hex: Hex): Hex {
  return padHex(hex, { size: 32, dir: "left" });
}
function tail(s: string): Hex {
  const data = stringToHex(s);
  const len = (data.length - 2) / 2;
  const padded = len === 0 ? "0x" : padHex(data, { size: Math.ceil(len / 32) * 32, dir: "right" });
  return concat([word(numberToHex(len)), padded]);
}
function manualEncode(intent: string, endpoint: string, status: number, hash: Hex): Hex {
  const a = tail(intent);
  const offsetB = 128 + (a.length - 2) / 2;
  return concat([word(numberToHex(128)), word(numberToHex(offsetB)), word(numberToHex(status)), hash, a, tail(endpoint)]);
}

test("leaf equals keccak256(bytes.concat(keccak256(abi.encode(...))))", () => {
  for (const e of [entry(1), entry(2, "live")]) {
    const status = e.status === "live" ? 1 : 0;
    const encoded = encodeAbiParameters(
      [{ type: "string" }, { type: "string" }, { type: "uint8" }, { type: "bytes32" }],
      [e.intent ?? "", e.endpoint, status, entryHash(e)],
    );
    assert.equal(manualEncode(e.intent ?? "", e.endpoint, status, entryHash(e)), encoded);
    assert.equal(leafHash(e), keccak256(concat([keccak256(encoded)])));
  }
});

test("status changes the leaf but not the entry hash", () => {
  assert.equal(entryHash(entry(3)), entryHash(entry(3, "live")));
  assert.notEqual(leafHash(entry(3)), leafHash(entry(3, "live")));
});

test("root and proofs round-trip for every size up to 9", () => {
  assert.equal(buildTree([]).root, EMPTY_ROOT);
  for (let n = 1; n <= 9; n++) {
    const items = Array.from({ length: n }, (_, i) => entry(i)).map((e) => ({ key: entryKey(e), leaf: leafHash(e) }));
    const tree = buildTree(items);
    // Input order does not matter: leaves are sorted by key.
    assert.equal(buildTree([...items].reverse()).root, tree.root);
    for (const { key, leaf } of items) {
      const p = tree.proof(key)!;
      assert.equal(p.leaf, leaf);
      assert.ok(verify(p.proof, tree.root, leaf));
      assert.equal(ozProcessProof(p.proof, leaf), tree.root);
      assert.ok(!verify(p.proof, tree.root, leafHash(entry(100))));
    }
    assert.equal(tree.proof("missing"), null);
  }
});

test("pair hashing is commutative and sorted", () => {
  const a = keccak256("0x01");
  const b = keccak256("0x02");
  assert.equal(hashPair(a, b), hashPair(b, a));
  const [lo, hi] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  assert.equal(hashPair(a, b), keccak256(concat([lo, hi])));
});
