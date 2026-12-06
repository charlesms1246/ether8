// Search as resolution: a query is tokenised into its canonical name, which is read live
// through the Universal Resolver. Nothing is cached and nothing is assumed.
import { checkAnswer } from "@ether8/names/answer";
import { type Family, type NoMatch, parseName } from "@ether8/names";
import {
  type Address,
  type Hex,
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  decodeAbiParameters,
  decodeFunctionResult,
  encodeFunctionData,
  http,
  parseAbi,
  toHex,
  zeroAddress,
} from "viem";
import { namehash, packetToBytes } from "viem/ens";

const abi = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes result, address resolver)",
  "function multicall(bytes[] calls) returns (bytes[])",
  "function text(bytes32 node, string key) view returns (string)",
  "function data(bytes32 node, string key) view returns (bytes)",
  "function addr(bytes32 node) view returns (address)",
  "error ResolverNotFound(bytes name)",
]);

const TEXT_KEYS = ["status", "canonical", "root", "ranking", "rankingRule", "epoch", "search"] as const;
const DATA_KEYS = ["weights", "validUntil"] as const;
const TOTAL_WEIGHT = 10_000;

export type Config = {
  rpcUrl: string;
  /** The ENS Universal Resolver. */
  universalResolver: Address;
};

export type Refusal =
  | "canonical_mismatch"
  | "family_mismatch"
  | "untrusted_root"
  | "no_validity"
  | "expired"
  | "bad_record";

export type Answer =
  /** The query has no single reading; nothing was looked up. */
  | { state: "no_match"; reason: NoMatch }
  /** No record, or the default one. It never carries an address. */
  | { state: "unresolved"; name: string; search?: string }
  /** Reserved, with no holder yet. */
  | { state: "pending"; name: string }
  /** A record that must not be acted on. */
  | { state: "refused"; name: string; reason: Refusal }
  | {
      state: "live";
      name: string;
      qualifier: string;
      intent: string;
      family: Family;
      holder: Address;
      providers: { address: Address; weight: number }[];
      rankingRule: string;
      epoch: bigint;
      /** Resolve again from this time; never pay on this answer at or after it. */
      validUntil: bigint;
      blockNumber: bigint;
    };

type Records = {
  text: Record<(typeof TEXT_KEYS)[number], string | undefined>;
  data: Record<(typeof DATA_KEYS)[number], Hex | undefined>;
  addr: Address | undefined;
};

/**
 * Run resolver `calls` for `name` through the Universal Resolver in one multicall, or null if no
 * resolver serves it. A call the resolver rejected comes back as its error data.
 */
export async function readMulticall(
  client: ReturnType<typeof createPublicClient>,
  universalResolver: Address,
  name: string,
  calls: readonly Hex[],
  blockNumber?: bigint,
): Promise<readonly Hex[] | null> {
  let result: Hex;
  try {
    [result] = await client.readContract({
      address: universalResolver,
      abi,
      functionName: "resolve",
      args: [toHex(packetToBytes(name)), encodeFunctionData({ abi, functionName: "multicall", args: [calls] })],
      blockNumber,
    });
  } catch (error) {
    const revert =
      error instanceof BaseError ? error.walk((e) => e instanceof ContractFunctionRevertedError) : null;
    if (revert instanceof ContractFunctionRevertedError && revert.data?.errorName === "ResolverNotFound") {
      return null;
    }
    // Anything else, transport faults included, is not an answer.
    throw error;
  }
  return decodeFunctionResult({ abi, functionName: "multicall", data: result });
}

/** Read every record of `name` in one call, or null if no resolver serves it. */
async function readRecords(
  client: ReturnType<typeof createPublicClient>,
  universalResolver: Address,
  name: string,
  blockNumber: bigint,
): Promise<Records | null> {
  const node = namehash(name);
  const calls = [
    ...TEXT_KEYS.map((key) => encodeFunctionData({ abi, functionName: "text", args: [node, key] })),
    ...DATA_KEYS.map((key) => encodeFunctionData({ abi, functionName: "data", args: [node, key] })),
    encodeFunctionData({ abi, functionName: "addr", args: [node] }),
  ];
  const parts = await readMulticall(client, universalResolver, name, calls, blockNumber);
  if (!parts) return null;
  // A call the resolver rejected comes back as error data; treat that record as absent.
  const read = <T>(index: number, functionName: "text" | "data" | "addr"): T | undefined => {
    try {
      return decodeFunctionResult({ abi, functionName, data: parts[index] }) as T;
    } catch {
      return undefined;
    }
  };
  return {
    text: Object.fromEntries(TEXT_KEYS.map((key, i) => [key, read<string>(i, "text")])) as Records["text"],
    data: Object.fromEntries(
      DATA_KEYS.map((key, i) => [key, read<Hex>(TEXT_KEYS.length + i, "data")]),
    ) as Records["data"],
    addr: read<Address>(TEXT_KEYS.length + DATA_KEYS.length, "addr"),
  };
}

/** `abi.encode(address[], uint32[])` in basis points, or null if it is not a routing table. */
function decodeWeights(data: Hex | undefined): { address: Address; weight: number }[] | null {
  if (!data || data === "0x") return null;
  let addresses: readonly Address[];
  let weights: readonly number[];
  try {
    [addresses, weights] = decodeAbiParameters([{ type: "address[]" }, { type: "uint32[]" }], data);
  } catch {
    return null;
  }
  if (addresses.length === 0 || addresses.length !== weights.length) return null;
  if (addresses.includes(zeroAddress)) return null;
  if (new Set(addresses).size !== addresses.length) return null;
  if (weights.reduce((sum, w) => sum + w, 0) !== TOTAL_WEIGHT) return null;
  return addresses.map((address, i) => ({ address, weight: weights[i] }));
}

export async function resolve(query: string, config: Config): Promise<Answer> {
  const parsed = parseName(query);
  if (!parsed.match) return { state: "no_match", reason: parsed.reason };
  const { name, qualifier, intent, family } = parsed;

  // CCIP-Read stays off: an answer comes from chain state, never from a URL a contract names.
  const client = createPublicClient({ transport: http(config.rpcUrl), ccipRead: false });
  const read = async () => {
    const block = await client.getBlock();
    return { block, records: await readRecords(client, config.universalResolver, name, block.number) };
  };
  // A load-balanced RPC can serve the call from a node that has not seen the block yet.
  const { block, records } = await read().catch((error) => {
    if (error instanceof Error && /(block|header) not found/i.test(error.message)) return read();
    throw error;
  });
  if (!records) return { state: "unresolved", name };

  const { text, data, addr } = records;
  if (text.status === "pending") return { state: "pending", name };
  if (text.status !== "live") return { state: "unresolved", name, search: text.search || undefined };

  const refuse = (reason: Refusal): Answer => ({ state: "refused", name, reason });
  // The record must be the one for this name: a link to another record is not an answer.
  if (text.canonical !== name) return refuse("canonical_mismatch");
  // A sponsored result never appears under an organic name, or the reverse.
  if (text.ranking !== family) return refuse("family_mismatch");
  const validity = checkAnswer({ status: text.status, root: text.root, validUntil: data.validUntil }, block.timestamp);
  if (!validity.usable) return refuse(validity.reason === "not_live" ? "bad_record" : validity.reason);

  const providers = decodeWeights(data.weights);
  if (!providers || !addr || addr === zeroAddress || !text.rankingRule || !/^\d+$/.test(text.epoch ?? "")) {
    return refuse("bad_record");
  }
  return {
    state: "live",
    name,
    qualifier,
    intent,
    family,
    holder: addr,
    providers,
    rankingRule: text.rankingRule,
    epoch: BigInt(text.epoch!),
    validUntil: validity.reResolveAt,
    blockNumber: block.number,
  };
}
