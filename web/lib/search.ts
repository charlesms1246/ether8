// Search as resolution. A query is read by the published tokenizer, then resolved as typed through
// the Universal Resolver with CCIP-Read on. If the name's resolver asks for an offchain lookup,
// the search gateway's signed answer is fetched and shown as the proof the resolver checks.
import "server-only";
import { type Answer, resolve as sdkResolve } from "@ether8/sdk";
import { parseName } from "@ether8/names";
import { cacheLife } from "next/cache";
import {
  type Address,
  type Hex,
  BaseError,
  ContractFunctionRevertedError,
  ccipRequest,
  concat,
  decodeAbiParameters,
  decodeErrorResult,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  fromHex,
  getAddress,
} from "viem";
import { resolverAbi, searchResolverAbi, universalResolverAbi } from "./abi";
import { CHAIN, client, describe } from "./chain";
import { config } from "./config";
import { type RecordSpec, type Records, decodeRecords, decodeWeights, dnsEncode, recordCalls } from "./records";

const GATEWAY_TIMEOUT_MS = 8_000;

export const DETAIL_SPEC: RecordSpec = {
  text: [
    "status",
    "canonical",
    "root",
    "ranking",
    "rankingRule",
    "epoch",
    "claimed",
    "search",
    "agent-context",
    "agent-endpoint[mcp]",
    "agent-endpoint[a2a]",
    "agent-endpoint[web]",
    "parent",
  ],
  data: ["weights", "validUntil", `accounts[${CHAIN.id}]`, "payment-preference"],
  addr: true,
};

/** `SearchResolver.Match`, the gateway's answer (packages/gateway/src/answer.ts). */
const MATCH_TYPE = [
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

export type GatewayAnswer = {
  canonical: string;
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

export type Gateway =
  | { state: "not_asked"; reason: string }
  | { state: "offline"; urls: string[]; sender: Address | null; reason: string }
  | { state: "answered"; urls: string[]; sender: Address; answer: GatewayAnswer | null; raw: Hex };

export type Search = {
  query: string;
  name: string;
  reading: ReturnType<typeof parseName>;
  resolver: Address | null;
  resolverError: string | null;
  path: "onchain" | "gateway" | "unknown";
  gateway: Gateway;
  records: Records | null;
  recordsError: string | null;
  weights: { address: Address; weight: number }[] | null;
  /** The SDK's verdict on `name`: the dictionary's canonical reading, else the gateway's canonical name. */
  sdk: ({ ok: true; answer: Answer } | { ok: false; error: string }) & { name: string } | null;
  block: bigint;
};

/** Labels from DNS wire format, for showing the canonical name a gateway answered with. */
function dnsDecode(bytes: Hex): string {
  const raw = fromHex(bytes, "bytes");
  const labels: string[] = [];
  for (let i = 0; i < raw.length && raw[i] !== 0; i += raw[i] + 1) {
    labels.push(new TextDecoder().decode(raw.slice(i + 1, i + 1 + raw[i])));
  }
  return labels.join(".");
}

/** At most this many gateway fetches run at once in this process; the rest wait their turn. */
const GATEWAY_CONCURRENCY = 4;
let gatewayActive = 0;
const gatewayWaiting: (() => void)[] = [];

async function withGatewaySlot<T>(run: () => Promise<T>): Promise<T> {
  if (gatewayActive >= GATEWAY_CONCURRENCY) await new Promise<void>((ready) => gatewayWaiting.push(ready));
  gatewayActive++;
  try {
    return await run();
  } finally {
    gatewayActive--;
    gatewayWaiting.shift()?.();
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return Promise.race([work, new Promise<never>((_, fail) => setTimeout(() => fail(new Error("timed out")), ms))]);
}

function offchainLookup(error: unknown) {
  if (!(error instanceof BaseError)) return null;
  const revert = error.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  const raw = revert?.raw;
  if (!raw) return null;
  try {
    const decoded = decodeErrorResult({ abi: searchResolverAbi, data: raw });
    if (decoded.errorName !== "OffchainLookup") return null;
    const [sender, urls, callData, callback, extraData] = decoded.args as readonly [Address, readonly string[], Hex, Hex, Hex];
    return { sender: getAddress(sender), urls: [...urls], callData, callback, extraData };
  } catch {
    return null;
  }
}

/** A resolver's gateway URLs, or null if it has none to give; the same for every query. */
async function resolverGateways(resolver: Address): Promise<string[] | null> {
  "use cache";
  cacheLife("chain");
  return client()
    .readContract({ address: resolver, abi: searchResolverAbi, functionName: "gateways" })
    .then((u) => [...u])
    .catch(() => null);
}

/** The chain head, shared by every query for a few seconds. */
async function head(): Promise<bigint> {
  "use cache";
  cacheLife("block");
  return client().getBlockNumber();
}

/** Resolves `name`, which lib/query.ts has already validated and normalised from `query`. */
export async function search(query: string, name: string): Promise<Search> {
  const cfg = config();
  if (!cfg.universalResolver) throw new Error("ENS_UNIVERSAL_RESOLVER is not configured");
  const ur = cfg.universalResolver;
  const reading = parseName(name);
  const c = client();
  const block = await head();
  const dns = dnsEncode(name);
  const request = encodeFunctionData({ abi: resolverAbi, functionName: "multicall", args: [recordCalls(name, DETAIL_SPEC)] });

  let resolver: Address | null = null;
  let resolverError: string | null = null;
  try {
    const [found] = await c.readContract({ address: ur, abi: universalResolverAbi, functionName: "findResolver", args: [dns] });
    resolver = getAddress(found);
  } catch (error) {
    resolverError = describe(error);
  }

  // Ask the resolver directly, CCIP-Read off: an OffchainLookup revert means the answer comes
  // through the gateway; a plain return means it is on chain, and is the answer itself.
  let path: Search["path"] = "unknown";
  let gateway: Gateway = { state: "not_asked", reason: "no resolver" };
  let records: Records | null = null;
  let recordsError: string | null = resolverError ? `no resolver: ${resolverError}` : null;
  if (resolver) {
    try {
      const result = await c.readContract({ address: resolver, abi: resolverAbi, functionName: "resolve", args: [dns, request] });
      path = "onchain";
      gateway = { state: "not_asked", reason: "the resolver answered on chain; no offchain lookup was requested" };
      records = decodeRecords(DETAIL_SPEC, result, resolver);
    } catch (error) {
      const lookup = offchainLookup(error);
      if (!lookup) {
        gateway = { state: "not_asked", reason: `the resolver reverted: ${describe(error)}` };
        recordsError = `the resolver reverted: ${describe(error)}`;
      } else {
        path = "gateway";
        try {
          const raw = await withGatewaySlot(() =>
            withTimeout(ccipRequest({ data: lookup.callData, sender: lookup.sender, urls: lookup.urls }), GATEWAY_TIMEOUT_MS),
          );
          let answer: GatewayAnswer | null = null;
          try {
            const [m] = decodeAbiParameters(MATCH_TYPE, raw);
            answer = { ...m, canonical: m.canonical === "0x" ? "" : dnsDecode(m.canonical), proof: [...m.proof] };
          } catch {
            answer = null;
          }
          gateway = { state: "answered", urls: lookup.urls, sender: lookup.sender, answer, raw };
          // EIP-3668: hand the gateway's answer to the resolver's callback, which checks the
          // signature and the proof, exactly as the Universal Resolver would; no second fetch.
          try {
            const { data } = await c.call({
              to: lookup.sender,
              data: concat([lookup.callback, encodeAbiParameters([{ type: "bytes" }, { type: "bytes" }], [raw, lookup.extraData])]),
            });
            const result = decodeFunctionResult({ abi: resolverAbi, functionName: "resolve", data: data ?? "0x" });
            records = decodeRecords(DETAIL_SPEC, result, resolver);
          } catch (error) {
            recordsError = `the resolver refused the gateway's answer: ${describe(error)}`;
          }
        } catch (error) {
          gateway = { state: "offline", urls: lookup.urls, sender: lookup.sender, reason: describe(error) };
          recordsError = "gateway offline: the resolver needs the search gateway to answer this name";
        }
      }
    }
  }

  // A name with no record of its own is what the search gateway is for. If the resolver that
  // answered it has no gateway on chain, search degrades to the default record: say so.
  if (path === "onchain" && resolver && records && records.text.status === "unresolved" && !records.text.canonical) {
    const urls = await resolverGateways(resolver);
    if (!urls || urls.length === 0) {
      gateway = {
        state: "offline",
        urls: [],
        sender: null,
        reason: urls
          ? "the SearchResolver has no gateway URL set, so this name gets the default record"
          : `no search gateway is configured on chain: the resolver ${resolver} is not a SearchResolver, so a name without its own record gets the default record`,
      };
    }
  }

  // The SDK's verdict: what an agent would act on. A misspelling has no dictionary reading, so the
  // gateway's canonical name is the one an agent re-resolves (the page tells it to).
  const sdkName = reading.match
    ? reading.name
    : gateway.state === "answered" && gateway.answer?.canonical
      ? gateway.answer.canonical
      : null;
  let sdk: Search["sdk"] = null;
  if (sdkName) {
    let last = "no RPC endpoint is configured";
    for (const rpcUrl of cfg.rpcUrls) {
      try {
        sdk = { ok: true, name: sdkName, answer: await sdkResolve(sdkName, { rpcUrl, universalResolver: ur }) };
        break;
      } catch (error) {
        last = describe(error);
      }
    }
    sdk ??= { ok: false, name: sdkName, error: last };
  }

  return {
    query,
    name,
    reading,
    resolver,
    resolverError,
    path,
    gateway,
    records,
    recordsError,
    weights: records ? decodeWeights(records.data.weights) : null,
    sdk,
    block,
  };
}
