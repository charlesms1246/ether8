// Our own tree as a source: the members of each canonical intent in ProviderBook, with the endpoint
// each provider publishes on its name `<label>.providers.<root>`. Read-only RPC, no key.
// Environment: SEPOLIA_RPC_URL, PROVIDERBOOK_ADDRESS, ENS_UNIVERSAL_RESOLVER and ETHER8_FROM_BLOCK (the
// ProviderBook's deployment block; required, since claims before it would drop out silently);
// optional ETHER8_INTENTS (comma-separated intents beyond the ones the dictionary spells without attributes).
import { DICTIONARY, parseName } from "@ether8/names";
import { type Address, createPublicClient, getAddress, http, parseAbi, parseAbiItem } from "viem";
import { sepolia } from "viem/chains";
import { type Entry, type Source, makeEntry } from "../entry.ts";

const CHAIN = `eip155:${sepolia.id}`;
const LOG_SPAN = 10_000n;
const ENDPOINT_KEY = "agent-endpoint[mcp]";

/** One provider in one intent, with what its name says. */
export type Membership = {
  intent: string;
  provider: Address;
  /** The label it claimed with; listed providers that never claimed have none. */
  label: string | null;
  /** The name's address record. */
  addr: Address | null;
  endpoint: string | null;
};

export type Ether8Reader = {
  /** Members of each intent, in joining order. */
  members(intents: string[]): Promise<Map<string, Address[]>>;
  /** The label each claimed provider claimed with. */
  labels(): Promise<Map<Address, string>>;
  /** addr and the endpoint text of `<label>.providers.<root>`. */
  records(label: string): Promise<{ addr: Address | null; endpoint: string | null }>;
};

/**
 * Every canonical intent the dictionary spells without attributes: each action with each ordered
 * run of distinct assets its asset bounds allow. Attributed intents come from ETHER8_INTENTS.
 */
export function dictionaryIntents(extra: string[] = []): string[] {
  const assets = Object.keys(DICTIONARY.assets);
  const runs = (n: number): string[][] =>
    n === 0 ? [[]] : runs(n - 1).flatMap((run) => assets.filter((a) => !run.includes(a)).map((a) => [...run, a]));
  const labels = new Set<string>(extra);
  for (const [action, { minAssets, maxAssets }] of Object.entries(DICTIONARY.actions)) {
    for (let n = minAssets; n <= maxAssets; n++) for (const run of runs(n)) labels.add([action, ...run].join("-"));
  }
  const intents = new Set<string>();
  for (const label of labels) {
    const parsed = parseName(`${label}.${DICTIONARY.root}`);
    if (parsed.match) intents.add(parsed.intent);
  }
  return [...intents].sort();
}

export async function memberships(reader: Ether8Reader, intents: string[]): Promise<Membership[]> {
  const [members, labels] = await Promise.all([reader.members(intents), reader.labels()]);
  const records = new Map<string, Promise<{ addr: Address | null; endpoint: string | null }>>();
  const out: Membership[] = [];
  for (const intent of intents) {
    for (const provider of members.get(intent) ?? []) {
      const label = labels.get(getAddress(provider)) ?? null;
      if (label && !records.has(label)) records.set(label, reader.records(label));
      const record = label ? await records.get(label)! : { addr: null, endpoint: null };
      out.push({ intent, provider: getAddress(provider), label, ...record });
    }
  }
  return out;
}

/**
 * An entry per provider and intent. Only a claimed provider whose name still points at it and that
 * publishes an https endpoint is indexed: a listed one came from a catalogue, which indexes it.
 */
export function normaliseMembership(m: Membership): Entry | null {
  if (!m.label || !m.addr || getAddress(m.addr) !== m.provider) return null;
  if (!m.endpoint?.startsWith("https://")) return null;
  return makeEntry({
    source: "ether8",
    endpoint: m.endpoint,
    networks: [CHAIN],
    payTo: m.provider,
    description: `Ether8 provider ${m.label}.providers.${DICTIONARY.root} in ${m.intent}`,
    intent: m.intent,
  });
}

export function ether8Source(reader: () => Ether8Reader, intents: () => string[]): Source {
  return {
    name: "ether8",
    async *pages() {
      const list = await memberships(reader(), intents());
      if (list.length > 0) yield list;
    },
    normalise: (item) => normaliseMembership(item as Membership),
    // Our providers serve MCP over Streamable HTTP, POST only.
    probeKind: () => "mcp",
  };
}

const BOOK_ABI = parseAbi(["function membersOf(string intent) view returns (address[])"]);
const CLAIMED = parseAbiItem("event Claimed(address indexed provider, string label, address indexed payee, uint256 cluster)");

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/**
 * Retry with backoff. The keyless Sepolia RPC load-balances over nodes, some of which answer
 * "pruned history unavailable" for older log ranges (measured 2026-12-06); another try usually
 * reaches one that has them.
 */
async function retry<T>(call: () => Promise<T>, tries = 8): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (attempt >= tries) throw err;
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
}

/** The reader over a live chain, configured from the environment. */
export function rpcReader(): Ether8Reader {
  const client = createPublicClient({ chain: sepolia, transport: http(env("SEPOLIA_RPC_URL")) });
  const book = env("PROVIDERBOOK_ADDRESS") as Address;
  const universalResolverAddress = env("ENS_UNIVERSAL_RESOLVER") as Address;
  return {
    async members(intents) {
      const results = await client.multicall({
        contracts: intents.map((intent) => ({ address: book, abi: BOOK_ABI, functionName: "membersOf", args: [intent] }) as const),
        allowFailure: false,
      });
      return new Map(intents.map((intent, i) => [intent, [...(results[i] as readonly Address[])]]));
    },
    async labels() {
      const latest = await client.getBlockNumber();
      const from = BigInt(env("ETHER8_FROM_BLOCK"));
      const labels = new Map<Address, string>();
      // Public RPCs cap the range of one log query; later claims overwrite earlier ones.
      for (let start = from; start <= latest; start += LOG_SPAN) {
        const end = start + LOG_SPAN - 1n < latest ? start + LOG_SPAN - 1n : latest;
        const logs = await retry(() => client.getLogs({ address: book, event: CLAIMED, fromBlock: start, toBlock: end }));
        for (const log of logs) if (log.args.provider && log.args.label) labels.set(getAddress(log.args.provider), log.args.label);
      }
      return labels;
    },
    async records(label) {
      const name = `${label}.providers.${DICTIONARY.root}`;
      const [addr, endpoint] = await Promise.all([
        client.getEnsAddress({ name, universalResolverAddress }),
        client.getEnsText({ name, key: ENDPOINT_KEY, universalResolverAddress }),
      ]);
      return { addr: addr ?? null, endpoint: endpoint ?? null };
    },
  };
}

export const ether8 = ether8Source(rpcReader, () =>
  dictionaryIntents((process.env.ETHER8_INTENTS ?? "").split(",").map((s) => s.trim()).filter(Boolean)),
);
