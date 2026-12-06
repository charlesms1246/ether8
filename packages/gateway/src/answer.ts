// The gateway's answer: an ABI-encoded `SearchResolver.Match`, signed by the gateway signer.
import { type Address, type Hex, concat, decodeAbiParameters, encodeAbiParameters, keccak256 } from "viem";

export const MATCH_TYPE = [
  {
    type: "tuple",
    components: [
      { name: "canonical", type: "bytes" },
      { name: "epoch", type: "uint64" },
      { name: "intent", type: "string" },
      { name: "endpoint", type: "string" },
      { name: "status", type: "uint8" },
      { name: "entryHash", type: "bytes32" },
      { name: "proof", type: "bytes32[]" },
      { name: "dictionary", type: "bytes32" },
      { name: "expires", type: "uint64" },
      { name: "signature", type: "bytes" },
    ],
  },
] as const;

export type Match = {
  canonical: Hex;
  epoch: bigint;
  intent: string;
  endpoint: string;
  status: number;
  entryHash: Hex;
  proof: Hex[];
  dictionary: Hex;
  expires: bigint;
  signature: Hex;
};

const ZERO: Hex = `0x${"00".repeat(32)}`;

/** "No match": an empty canonical name. The resolver then answers the default record. */
export const NO_MATCH: Match = {
  canonical: "0x",
  epoch: 0n,
  intent: "",
  endpoint: "",
  status: 0,
  entryHash: ZERO,
  proof: [],
  dictionary: ZERO,
  expires: 0n,
  signature: "0x",
};

export function encodeMatch(m: Match): Hex {
  return encodeAbiParameters(MATCH_TYPE, [m]);
}

export function decodeMatch(data: Hex): Match {
  const [m] = decodeAbiParameters(MATCH_TYPE, data);
  return { ...m, proof: [...m.proof] };
}

/** `SearchResolver.matchDigest`: EIP-191 version 0x00, the search resolver as validator. */
export function matchDigest(chainId: number, resolver: Address, query: Hex, m: Omit<Match, "signature">, leaf: Hex): Hex {
  const body = keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint64" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint64" }],
      [BigInt(chainId), keccak256(query), keccak256(m.canonical), m.epoch, leaf, m.dictionary, m.expires],
    ),
  );
  return keccak256(concat(["0x1900", resolver, body]));
}
