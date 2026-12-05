// OpenZeppelin-compatible commitment: double-hashed leaves and sorted-pair keccak nodes, so
// `MerkleProof.verify(proof, root, leaf)` in Solidity accepts the proofs built here.
import { type Hex, concat, encodeAbiParameters, keccak256, toBytes } from "viem";
import { type Entry, canonicalJson } from "./entry.ts";

export const STATUS_CODE = { listed: 0, live: 1 } as const;

/** keccak256 of the canonical JSON of the entry without its status. */
export function entryHash(entry: Entry): Hex {
  const { status: _status, ...rest } = entry;
  return keccak256(toBytes(canonicalJson(rest)));
}

/**
 * Leaf tuple, ABI-encoded: (string intent, string endpoint, uint8 status, bytes32 entryHash).
 * A null intent is the empty string. Solidity side:
 *   keccak256(bytes.concat(keccak256(abi.encode(intent, endpoint, status, entryHash))))
 */
export function leafHash(entry: Entry): Hex {
  const encoded = encodeAbiParameters(
    [{ type: "string" }, { type: "string" }, { type: "uint8" }, { type: "bytes32" }],
    [entry.intent ?? "", entry.endpoint, STATUS_CODE[entry.status], entryHash(entry)],
  );
  return keccak256(keccak256(encoded));
}

export function hashPair(a: Hex, b: Hex): Hex {
  return a < b ? keccak256(concat([a, b])) : keccak256(concat([b, a]));
}

export const EMPTY_ROOT: Hex = `0x${"00".repeat(32)}`;

/** Tree over leaves sorted by key; an odd node at the end of a layer moves up unchanged. */
export function buildTree(items: { key: string; leaf: Hex }[]) {
  const sorted = [...items].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const index = new Map(sorted.map((item, i) => [item.key, i]));
  const layers: Hex[][] = [sorted.map((item) => item.leaf)];
  while (layers[layers.length - 1].length > 1) {
    const prev = layers[layers.length - 1];
    const next: Hex[] = [];
    for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? hashPair(prev[i], prev[i + 1]) : prev[i]);
    layers.push(next);
  }
  const root = layers[layers.length - 1][0] ?? EMPTY_ROOT;

  function proof(key: string): { leaf: Hex; proof: Hex[] } | null {
    let i = index.get(key);
    if (i === undefined) return null;
    const leaf = layers[0][i];
    const path: Hex[] = [];
    for (const layer of layers.slice(0, -1)) {
      if ((i ^ 1) < layer.length) path.push(layer[i ^ 1]);
      i >>= 1;
    }
    return { leaf, proof: path };
  }
  return { root, proof };
}

export function verify(proof: Hex[], root: Hex, leaf: Hex): boolean {
  return proof.reduce(hashPair, leaf) === root;
}
