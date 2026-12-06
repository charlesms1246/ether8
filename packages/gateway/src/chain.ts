// What the gateway reads on chain, all through the search resolver's own pointers, so the only
// address it is configured with is the search resolver's.
import { type Address, type Hex, decodeAbiParameters, encodeFunctionData, namehash, parseAbi } from "viem";

export const SEARCH_ABI = parseAbi([
  "function RESOLVER() view returns (address)",
  "function ALIASES() view returns (address)",
  "function INDEX() view returns (address)",
  "function COMMIT_WINDOW() view returns (uint256)",
  "function signer() view returns (address)",
  "function dictionary() view returns (bytes32)",
  "function materialise(bytes name, bytes response)",
]);
const INDEX_ABI = parseAbi([
  "function lastEpoch() view returns (uint64)",
  "function rootOf(uint64 epoch) view returns (bytes32)",
  "function previousOf(uint64 epoch) view returns (uint64)",
]);
const ALIASES_ABI = parseAbi(["function isCanonical(bytes32 node) view returns (bool)"]);
const RESOLVER_ABI = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes)",
  "function getRecordId(bytes32 node) view returns (uint256)",
]);
const PROFILE_ABI = parseAbi([
  "function text(bytes32 node, string key) view returns (string)",
  "function data(bytes32 node, string key) view returns (bytes)",
]);

export type Chain = {
  chainId: number;
  resolver: Address;
  signer(): Promise<Address>;
  dictionary(): Promise<Hex>;
  /** The commitments a proof may use: the latest and up to COMMIT_WINDOW before it, newest first. */
  roots(): Promise<{ epoch: bigint; root: Hex }[]>;
  /** Reserved, `status` live and `validUntil` in the future, the rule the callback applies. */
  isLive(canonical: string, dnsName: Hex, now: bigint): Promise<boolean>;
};

/** The two calls the gateway makes; any viem public client has them. */
export type Reader = {
  getChainId(): Promise<number>;
  readContract(args: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[] }): Promise<unknown>;
};

export async function onchain(client: Reader, resolver: Address): Promise<Chain> {
  const read = <T>(address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = []) =>
    client.readContract({ address, abi, functionName, args }) as Promise<T>;
  const [chainId, tree, aliases, index, window] = await Promise.all([
    client.getChainId(),
    read<Address>(resolver, SEARCH_ABI, "RESOLVER"),
    read<Address>(resolver, SEARCH_ABI, "ALIASES"),
    read<Address>(resolver, SEARCH_ABI, "INDEX"),
    read<bigint>(resolver, SEARCH_ABI, "COMMIT_WINDOW"),
  ]);
  const profile = async (dnsName: Hex, data: Hex) => read<Hex>(tree, RESOLVER_ABI, "resolve", [dnsName, data]);

  return {
    chainId,
    resolver,
    signer: () => read<Address>(resolver, SEARCH_ABI, "signer"),
    dictionary: () => read<Hex>(resolver, SEARCH_ABI, "dictionary"),
    async roots() {
      const out: { epoch: bigint; root: Hex }[] = [];
      let epoch = await read<bigint>(index, INDEX_ABI, "lastEpoch");
      for (let lag = 0n; epoch !== 0n && lag <= window; lag++) {
        const [root, previous] = await Promise.all([
          read<Hex>(index, INDEX_ABI, "rootOf", [epoch]),
          read<bigint>(index, INDEX_ABI, "previousOf", [epoch]),
        ]);
        out.push({ epoch, root });
        epoch = previous;
      }
      return out;
    },
    async isLive(canonical, dnsName, now) {
      const node = namehash(canonical);
      if (!(await read<boolean>(aliases, ALIASES_ABI, "isCanonical", [node]))) return false;
      const [status, validUntil] = await Promise.all([
        profile(dnsName, encodeFunctionData({ abi: PROFILE_ABI, functionName: "text", args: [node, "status"] })),
        profile(dnsName, encodeFunctionData({ abi: PROFILE_ABI, functionName: "data", args: [node, "validUntil"] })),
      ]);
      if (decodeAbiParameters([{ type: "string" }], status)[0] !== "live") return false;
      const [until] = decodeAbiParameters([{ type: "bytes" }], validUntil);
      return until.length === 66 && BigInt(until) > now;
    },
  };
}
