// Record reads through the ENS Universal Resolver: one `resolve(name, multicall(...))` per name,
// and several names batched into one Multicall3 call by the client.
import "server-only";
import {
  type Address,
  type Hex,
  decodeAbiParameters,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  namehash,
  toHex,
  zeroAddress,
} from "viem";
import { packetToBytes } from "viem/ens";
import { resolverAbi, universalResolverAbi } from "./abi";
import { client } from "./chain";

export type RecordSpec = { text?: readonly string[]; data?: readonly string[]; addr?: boolean };

export type Records = {
  text: Record<string, string | null>;
  data: Record<string, Hex | null>;
  addr: Address | null;
  /** The resolver the Universal Resolver answered from. */
  resolver: Address;
};

export const dnsEncode = (name: string): Hex => toHex(packetToBytes(name));

export function recordCalls(name: string, spec: RecordSpec): Hex[] {
  const node = namehash(name);
  return [
    ...(spec.text ?? []).map((key) => encodeFunctionData({ abi: resolverAbi, functionName: "text", args: [node, key] })),
    ...(spec.data ?? []).map((key) => encodeFunctionData({ abi: resolverAbi, functionName: "data", args: [node, key] })),
    ...(spec.addr ? [encodeFunctionData({ abi: resolverAbi, functionName: "addr", args: [node] })] : []),
  ];
}

/** Decodes the answer to `recordCalls`. A call the resolver rejected reads as absent. */
export function decodeRecords(spec: RecordSpec, result: Hex, resolver: Address): Records {
  const parts = decodeFunctionResult({ abi: resolverAbi, functionName: "multicall", data: result }) as readonly Hex[];
  const read = <T>(index: number, functionName: "text" | "data" | "addr"): T | null => {
    try {
      return decodeFunctionResult({ abi: resolverAbi, functionName, data: parts[index] }) as T;
    } catch {
      return null;
    }
  };
  const textKeys = spec.text ?? [];
  const dataKeys = spec.data ?? [];
  const text = Object.fromEntries(textKeys.map((key, i) => [key, read<string>(i, "text") || null]));
  const data = Object.fromEntries(
    dataKeys.map((key, i) => {
      const value = read<Hex>(textKeys.length + i, "data");
      return [key, value && value !== "0x" ? value : null];
    }),
  );
  let addr: Address | null = null;
  if (spec.addr) {
    const value = read<Address>(textKeys.length + dataKeys.length, "addr");
    addr = value && value !== zeroAddress ? getAddress(value) : null;
  }
  return { text, data, addr, resolver: getAddress(resolver) };
}

/**
 * Reads the records of many names in one round trip. Names whose resolution fails (no resolver,
 * or an offchain lookup, which a multicall cannot follow) come back as an error string.
 */
export async function readMany(
  universalResolver: Address,
  names: readonly string[],
  spec: RecordSpec,
  blockNumber?: bigint,
): Promise<(Records | { error: string })[]> {
  const c = client();
  const results = await c.multicall({
    contracts: names.map((name) => ({
      address: universalResolver,
      abi: universalResolverAbi,
      functionName: "resolve" as const,
      args: [
        dnsEncode(name),
        encodeFunctionData({ abi: resolverAbi, functionName: "multicall", args: [recordCalls(name, spec)] }),
      ] as const,
    })),
    allowFailure: true,
    blockNumber,
  });
  return results.map((r) => {
    if (r.status !== "success") return { error: (r.error as { shortMessage?: string })?.shortMessage ?? "resolution failed" };
    const [result, resolver] = r.result as readonly [Hex, Address];
    try {
      return decodeRecords(spec, result, resolver);
    } catch {
      return { error: "the resolver's answer could not be decoded" };
    }
  });
}

export type Weight = { address: Address; weight: number };

/** `abi.encode(address[], uint32[])` in basis points, or null if it is not a routing table. */
export function decodeWeights(data: Hex | null): Weight[] | null {
  if (!data) return null;
  try {
    const [addresses, weights] = decodeAbiParameters([{ type: "address[]" }, { type: "uint32[]" }], data);
    if (addresses.length === 0 || addresses.length !== weights.length) return null;
    return addresses.map((address, i) => ({ address: getAddress(address), weight: weights[i] }));
  } catch {
    return null;
  }
}

/** `abi.encode(uint64)`, as `validUntil` is written. */
export function decodeUint(data: Hex | null): bigint | null {
  if (!data || data.length !== 66) return null;
  return BigInt(data);
}
