// Buyer-side verification of a routed provider before any call or payment. In order:
//   1. endpoint (ENSIP-26): the name's address is the provider and it publishes an https endpoint;
//   2. registry link (ENSIP-25): the name links its ERC-8004 registration, whose owner is the
//      provider and which names the same ENS name;
//   3. accounts (ENSIP-28): the provider is listed with a valid consent, and so is every other
//      listed account;
//   4. tree integrity: the watcher covers the provider, and no open alarm is on its records or its
//      registries (the coverage part is checked first, before any chain read).
// Before them all, validity: the answer that routed to it is still within `validUntil`, by the chain's
// time. A provider that fails any check is refused.
import { type AccountChain, MAX_ACCOUNTS, type Verdict, decodeProof, verifyAll } from "@ether8/ensip28";
import { rpcAccountChain } from "@ether8/ensip28/chain";
import {
  type Address,
  type Hex,
  type PublicClient,
  decodeFunctionResult,
  encodeFunctionData,
  isAddressEqual,
  keccak256,
  namehash,
  parseAbi,
  parseAbiItem,
  zeroAddress,
} from "viem";
import { type AlarmView, providerAlarm } from "./alarms.ts";
import { readMulticall } from "./resolve.ts";

const recordAbi = parseAbi([
  "function text(bytes32 node, string key) view returns (string)",
  "function data(bytes32 node, string key) view returns (bytes)",
  "function addr(bytes32 node) view returns (address)",
]);
const identityAbi = parseAbi([
  "function ownerOf(uint256 agentId) view returns (address)",
  "function tokenURI(uint256 agentId) view returns (string)",
]);
const minted = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)");
const claimed = parseAbiItem("event Claimed(address indexed provider, string label, address indexed payee, uint256 cluster)");

export type Check = "name" | "endpoint" | "registry_link" | "accounts" | "tree_integrity" | "valid_until" | "unavailable";

/**
 * Logs of one range. A range the node has pruned gives none; any other failure is retried, then
 * thrown: a lookup that failed must not read as "nothing there".
 */
export async function logsOrPruned<T>(read: () => Promise<T[]>, attempts = 4): Promise<T[]> {
  for (let i = 1; ; i++) {
    try {
      return await read();
    } catch (error) {
      const e = error as { details?: string; message?: string };
      if (/prun/i.test(`${e.details ?? ""} ${e.message ?? ""}`)) return [];
      if (i >= attempts) throw error;
      await new Promise((done) => setTimeout(done, 300 * i));
    }
  }
}

export type Verified = {
  ok: true;
  provider: Address;
  name: string;
  endpoint: string;
  agentId: bigint;
  accounts: Address[];
};
export type Rejected = { ok: false; provider: Address; check: Check; reason: string };
export type Verification = Verified | Rejected;

/** Where a provider's name and agent id come from. */
export interface Directory {
  labelOf(provider: Address): Promise<string | null>;
  agentIdOf(provider: Address): Promise<bigint | null>;
}

/** Cached ENSIP-28 verdicts per name, account and proof record; cleared per provider. */
export class ConsentCache {
  private readonly entries = new Map<string, { provider: Address; expiresAt: bigint; verdict: Verdict }>();
  get(key: string, now: bigint): Verdict | undefined {
    const e = this.entries.get(key);
    if (!e || e.expiresAt <= now) return undefined;
    return e.verdict;
  }
  set(key: string, provider: Address, expiresAt: bigint, verdict: Verdict) {
    this.entries.set(key, { provider: provider.toLowerCase() as Address, expiresAt, verdict });
  }
  invalidate(provider: Address) {
    const p = provider.toLowerCase();
    for (const [key, e] of this.entries) if (e.provider === p) this.entries.delete(key);
  }
  get size() {
    return this.entries.size;
  }
}

export type VerifyContext = {
  client: PublicClient;
  universalResolver: Address;
  /** e.g. `ether8.eth`: provider names are `<label>.providers.<root>`. */
  rootName: string;
  /** The ERC-8004 identity registry. */
  identityRegistry: Address;
  directory: Directory;
  alarms: AlarmView;
  consents: ConsentCache;
  /** Chain time, in seconds. */
  now(): Promise<bigint>;
  accountChain?: AccountChain;
};

/** ERC-7930 interoperable address of `account` on EVM chain `chainId`, as ENSIP-25 keys spell it. */
export function erc7930(chainId: number, account: Address): Hex {
  let chain = BigInt(chainId).toString(16);
  if (chain.length % 2) chain = `0${chain}`;
  const length = (chain.length / 2).toString(16).padStart(2, "0");
  return `0x00010000${length}${chain}14${account.slice(2).toLowerCase()}` as Hex;
}

function decodeRegistration(uri: string): { services?: { name?: string; endpoint?: string }[] } | null {
  const match = /^data:application\/json(;charset=utf-8)?(;base64)?,(.*)$/s.exec(uri);
  if (!match) return null;
  try {
    return JSON.parse(match[2] ? Buffer.from(match[3], "base64").toString("utf8") : decodeURIComponent(match[3]));
  } catch {
    return null;
  }
}

const reject = (provider: Address, check: Check, reason: string): Rejected => ({ ok: false, provider, check, reason });

export async function verifyProvider(
  ctx: VerifyContext,
  answer: { validUntil: bigint },
  provider: Address,
  /** Chain time, if the caller read it already: a route reads it once for all its providers. */
  at?: bigint | Promise<bigint>,
): Promise<Verification> {
  // first, as the cheapest check and the one that makes the rest pointless: the chain's own time
  // against the answer's validity
  const now = await (at ?? ctx.now());
  if (now >= answer.validUntil) return reject(provider, "valid_until", "the answer has expired; resolve again");
  const label = await ctx.directory.labelOf(provider);
  if (!label) return reject(provider, "name", "no provider name is known for this address");
  // a provider the watcher does not watch has no integrity guarantee: fail closed
  if (!ctx.alarms.covers(provider)) return reject(provider, "tree_integrity", "the integrity watcher does not cover this provider");
  const name = `${label}.providers.${ctx.rootName}`;
  const node = namehash(name);
  const [chainId, agentId] = await Promise.all([ctx.client.getChainId(), ctx.directory.agentIdOf(provider)]);
  const listKey = `accounts[${chainId}]`;
  const linkKey = agentId === null ? null : `agent-registration[${erc7930(chainId, ctx.identityRegistry)}][${agentId}]`;

  const calls = [
    encodeFunctionData({ abi: recordAbi, functionName: "addr", args: [node] }),
    encodeFunctionData({ abi: recordAbi, functionName: "text", args: [node, "agent-endpoint[mcp]"] }),
    encodeFunctionData({ abi: recordAbi, functionName: "data", args: [node, listKey] }),
    ...(linkKey ? [encodeFunctionData({ abi: recordAbi, functionName: "text", args: [node, linkKey] })] : []),
  ];
  const parts = await readMulticall(ctx.client, ctx.universalResolver, name, calls);
  if (!parts) return reject(provider, "name", `${name} has no resolver`);
  const read = <T>(i: number, functionName: "text" | "data" | "addr"): T | undefined => {
    try {
      return decodeFunctionResult({ abi: recordAbi, functionName, data: parts[i] }) as T;
    } catch {
      return undefined;
    }
  };

  // 1. endpoint
  const addr = read<Address>(0, "addr");
  if (!addr || addr === zeroAddress || !isAddressEqual(addr, provider)) {
    return reject(provider, "endpoint", `${name} does not resolve to the provider`);
  }
  const endpoint = read<string>(1, "text") ?? "";
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return reject(provider, "endpoint", "no agent-endpoint[mcp] record");
  }
  if (url.protocol !== "https:") return reject(provider, "endpoint", "endpoint is not https");

  // 2. registry link
  if (agentId === null) return reject(provider, "registry_link", "no ERC-8004 agent found for the provider");
  if (!read<string>(3, "text")) return reject(provider, "registry_link", `${name} does not link agent ${agentId}`);
  const [owner, uri] = await Promise.all([
    ctx.client.readContract({ address: ctx.identityRegistry, abi: identityAbi, functionName: "ownerOf", args: [agentId] }),
    ctx.client.readContract({ address: ctx.identityRegistry, abi: identityAbi, functionName: "tokenURI", args: [agentId] }),
  ]).catch(() => [null, null] as const);
  if (!owner || !isAddressEqual(owner, provider)) {
    return reject(provider, "registry_link", `agent ${agentId} is not owned by the provider`);
  }
  const registration = uri ? decodeRegistration(uri) : null;
  if (!registration?.services?.some((s) => s.name === "ENS" && s.endpoint === name)) {
    return reject(provider, "registry_link", `agent ${agentId}'s registration does not name ${name}`);
  }

  // 3. accounts
  const listed = read<Hex>(2, "data") ?? "0x";
  // The provider writes this list and each account costs a call: too long a one is refused unread.
  if ((listed.length - 2) / 64 > MAX_ACCOUNTS) {
    return reject(provider, "accounts", `more than ${MAX_ACCOUNTS} accounts are listed under ENSIP-28`);
  }
  const accounts: Address[] = [];
  for (let i = 2; i + 64 <= listed.length; i += 64) accounts.push(`0x${listed.slice(i + 24, i + 64)}` as Address);
  if (!accounts.some((a) => isAddressEqual(a, provider))) {
    return reject(provider, "accounts", "the provider's own account is not listed under ENSIP-28");
  }
  const proofCalls = accounts.map((a) =>
    encodeFunctionData({ abi: recordAbi, functionName: "data", args: [node, `${listKey}[${a.toLowerCase()}]`] }),
  );
  const proofs = (await readMulticall(ctx.client, ctx.universalResolver, name, proofCalls)) ?? [];
  const records = accounts.map((account, i) => {
    let record: Hex = "0x";
    try {
      record = decodeFunctionResult({ abi: recordAbi, functionName: "data", data: proofs[i] }) as Hex;
    } catch {}
    return { account, record, key: `${node}|${account.toLowerCase()}|${keccak256(record)}` };
  });
  const missing = records.filter((r) => !ctx.consents.get(r.key, now));
  if (missing.length > 0) {
    const chain = ctx.accountChain ?? (await rpcAccountChain(ctx.client));
    const verdicts = await verifyAll(chain, { recordsChainId: BigInt(chainId), node, accountChainId: BigInt(chainId), now }, missing);
    missing.forEach((r, i) => {
      // a failure is not cached: the next attempt reads it again
      if (verdicts[i].verified) ctx.consents.set(r.key, provider, decodeProof(r.record)!.expiresAt, verdicts[i]);
      else r.key = `failed:${verdicts[i].reason}`;
    });
  }
  const failed = records.find((r) => r.key.startsWith("failed:"));
  if (failed) return reject(provider, "accounts", `consent of ${failed.account} fails: ${failed.key.slice(7)}`);

  // 4. tree integrity
  const open = ctx.alarms.open();
  const alarm =
    providerAlarm(open, provider) ??
    open.find((a) => a.role === "provider-registry" || a.role === "root-registry");
  if (alarm) return reject(provider, "tree_integrity", `open alarm ${alarm.id}: ${alarm.reason}`);


  return { ok: true, provider, name, endpoint, agentId, accounts };
}

/** A context whose consent cache is cleared on the watcher's invalidations. */
export function buyerContext(options: Omit<VerifyContext, "consents"> & { consents?: ConsentCache }): VerifyContext {
  const consents = options.consents ?? new ConsentCache();
  options.alarms.onInvalidate((provider) => consents.invalidate(provider));
  return { ...options, consents };
}

/**
 * Names from `Claimed` logs of the provider book and labels given up front; agent ids from the
 * identity registry's mints, scanned back from the head. Ranges a node has pruned are skipped, so
 * `labels` and `agentIds` cover what the node no longer serves.
 */
export function chainDirectory(
  client: PublicClient,
  options: {
    providerBook: Address;
    identityRegistry: Address;
    universalResolver: Address;
    rootName: string;
    fromBlock?: bigint;
    labels?: readonly string[];
    agentIds?: Readonly<Record<string, bigint>>;
    /** How far back to look for an agent's mint. Default 100,000 blocks. */
    scanBlocks?: bigint;
  },
): Directory {
  const CHUNK = 5_000n;
  let labels: Promise<Map<string, string>> | undefined;
  const agentIds = new Map<string, bigint>(Object.entries(options.agentIds ?? {}).map(([k, v]) => [k.toLowerCase(), v]));

  async function loadLabels() {
    const found = new Set(options.labels ?? []);
    if (options.fromBlock !== undefined) {
      const head = await client.getBlockNumber();
      for (let start = options.fromBlock; start <= head; start += CHUNK) {
        const end = start + CHUNK - 1n > head ? head : start + CHUNK - 1n;
        const logs = await logsOrPruned(() => client.getLogs({ address: options.providerBook, event: claimed, fromBlock: start, toBlock: end }));
        for (const log of logs) found.add(log.args.label!);
      }
    }
    // a label counts for the address its name resolves to now
    const byAddress = new Map<string, string>();
    for (const label of found) {
      const name = `${label}.providers.${options.rootName}`;
      const addr = await client.getEnsAddress({ name, universalResolverAddress: options.universalResolver }).catch(() => null);
      if (addr) byAddress.set(addr.toLowerCase(), label);
    }
    return byAddress;
  }

  return {
    async labelOf(provider) {
      // one load shared by every caller; one that failed is not kept, so the next call tries again
      labels ??= loadLabels().catch((error) => {
        labels = undefined;
        throw error;
      });
      return (await labels).get(provider.toLowerCase()) ?? null;
    },
    async agentIdOf(provider) {
      const key = provider.toLowerCase();
      if (agentIds.has(key)) return agentIds.get(key)!;
      const head = await client.getBlockNumber();
      const floor = head > (options.scanBlocks ?? 100_000n) ? head - (options.scanBlocks ?? 100_000n) : 0n;
      for (let end = head; end > floor; end -= CHUNK) {
        const start = end - CHUNK + 1n > floor ? end - CHUNK + 1n : floor;
        const logs = await logsOrPruned(() =>
          client.getLogs({ address: options.identityRegistry, event: minted, args: { from: zeroAddress, to: provider }, fromBlock: start, toBlock: end }),
        );
        if (logs.length > 0) {
          const id = logs[logs.length - 1].args.tokenId!;
          agentIds.set(key, id);
          return id;
        }
      }
      return null;
    },
  };
}
