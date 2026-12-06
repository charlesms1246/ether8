// Search as resolution. A query is read by the published tokenizer, then resolved as typed through
// the Universal Resolver with CCIP-Read on. If the name's resolver asks for an offchain lookup,
// the search gateway's signed answer is fetched and shown as the proof the resolver checks.
import "server-only";
import { type Answer, resolve as sdkResolve } from "@ether8/sdk";
import { parseName } from "@ether8/names";
import { type Address, type Hex, BaseError, ContractFunctionRevertedError, ccipRequest, decodeAbiParameters, decodeErrorResult, encodeFunctionData, fromHex, getAddress } from "viem";
import { resolverAbi, searchResolverAbi, universalResolverAbi } from "./abi";
import { CHAIN, ccipClient, client, describe } from "./chain";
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
  sdk: { ok: true; answer: Answer } | { ok: false; error: string } | null;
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
    const [sender, urls, callData] = decoded.args as readonly [Address, readonly string[], Hex, Hex, Hex];
    return { sender: getAddress(sender), urls: [...urls], callData };
  } catch {
    return null;
  }
}

/** Resolves `name`, which lib/query.ts has already validated and normalised from `query`. */
export async function search(query: string, name: string): Promise<Search> {
  const cfg = config();
  if (!cfg.universalResolver) throw new Error("ENS_UNIVERSAL_RESOLVER is not configured");
  const ur = cfg.universalResolver;
  const reading = parseName(name);
  const c = client();
  const block = await c.getBlockNumber();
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
  // through the gateway; a plain return means it is on chain.
  let path: Search["path"] = "unknown";
  let gateway: Gateway = { state: "not_asked", reason: "no resolver" };
  if (resolver) {
    try {
      await c.readContract({ address: resolver, abi: resolverAbi, functionName: "resolve", args: [dns, request] });
      path = "onchain";
      gateway = { state: "not_asked", reason: "the resolver answered on chain; no offchain lookup was requested" };
    } catch (error) {
      const lookup = offchainLookup(error);
      if (!lookup) {
        gateway = { state: "not_asked", reason: `the resolver reverted: ${describe(error)}` };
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
        } catch (error) {
          gateway = { state: "offline", urls: lookup.urls, sender: lookup.sender, reason: describe(error) };
        }
      }
    }
  }

  // The answer an ENS client gets: the Universal Resolver, following any offchain lookup.
  let records: Records | null = null;
  let recordsError: string | null = null;
  if (gateway.state === "offline") {
    recordsError = "gateway offline: the resolver needs the search gateway to answer this name";
  } else {
    try {
      const read = () =>
        ccipClient().readContract({ address: ur, abi: universalResolverAbi, functionName: "resolve", args: [dns, request] });
      // Following the lookup fetches the gateway again, so it takes a slot too.
      const [result, answeredBy] = path === "gateway" ? await withGatewaySlot(() => withTimeout(read(), GATEWAY_TIMEOUT_MS * 2)) : await read();
      records = decodeRecords(DETAIL_SPEC, result, answeredBy);
    } catch (error) {
      recordsError = describe(error);
    }
  }

  // A name with no record of its own is what the search gateway is for. If the resolver that
  // answered it has no gateway on chain, search degrades to the default record: say so.
  if (path === "onchain" && resolver && records && records.text.status === "unresolved" && !records.text.canonical) {
    const urls = await c
      .readContract({ address: resolver, abi: searchResolverAbi, functionName: "gateways" })
      .then((u) => [...u])
      .catch(() => null);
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

  // The SDK's verdict on the canonical reading: what an agent would act on.
  let sdk: Search["sdk"] = null;
  if (reading.match && cfg.rpcUrls[0]) {
    try {
      sdk = { ok: true, answer: await sdkResolve(reading.name, { rpcUrl: cfg.rpcUrls[0], universalResolver: ur }) };
    } catch (error) {
      sdk = { ok: false, error: describe(error) };
    }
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
