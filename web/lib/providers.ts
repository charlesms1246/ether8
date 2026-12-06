// Providers: their ProviderBook listing, the records of `<label>.providers.<root>`, the ENSIP-28
// verdict on every account they list, and the ENSIP-25 link to their ERC-8004 registration.
import "server-only";
import { rpcAccountChain } from "@ether8/ensip28/chain";
import { MAX_ACCOUNTS, type Reason, verifyAll } from "@ether8/ensip28";
import { type Address, type Hex, getAddress, isAddressEqual, namehash } from "viem";
import { claimed, identityAbi, providerBookAbi, textUpdated } from "./abi";
import { CHAIN, client, describe, scanLogs } from "./chain";
import { config } from "./config";
import { readMany } from "./records";
import type { Tree } from "./tree";

const STATUS = ["none", "listed", "claimed", "delisted"] as const;
const ENDPOINT_KEYS = ["agent-endpoint[mcp]", "agent-endpoint[a2a]", "agent-endpoint[web]"] as const;

export type AccountVerdict = { account: Address; verified: boolean; reason: Reason | null; expiresAt: bigint | null };

export type Provider = {
  address: Address;
  status: (typeof STATUS)[number];
  joinedEpoch: bigint;
  bond: bigint;
  cluster: bigint | null;
  intents: string[];
  label: string | null;
  name: string | null;
  records: {
    addr: Address | null;
    context: string | null;
    parent: string | null;
    endpoints: { key: string; value: string }[];
    paymentPreference: Hex | null;
  } | null;
  recordsError: string | null;
  accounts: AccountVerdict[];
  /** How many accounts the ENSIP-28 list names; null when the records were not read. */
  listed: number | null;
  accountsError: string | null;
  agent:
    | {
        agentId: bigint;
        registry: Address;
        key: string;
        ensRecord: string | null;
        /** Why the record could not be read; null when it was read (set or not). */
        ensError: string | null;
        owner: Address | null;
        /** ownerOf(agentId) is the provider: the registration really belongs to it. */
        ownerIsProvider: boolean | null;
        namesEns: boolean | null;
      }
    | null;
  agentNote: string | null;
};

export type Providers = { providers: Provider[]; labelSource: string; minBond: bigint };

/** ERC-7930 interoperable address of `account` on an EVM chain (version 1, eip155). */
export function erc7930(chainId: number, account: Address): Hex {
  let chain = BigInt(chainId).toString(16);
  if (chain.length % 2) chain = `0${chain}`;
  const length = (chain.length / 2).toString(16).padStart(2, "0");
  return `0x00010000${length}${chain}14${account.slice(2).toLowerCase()}` as Hex;
}

/** ENSIP-28 lists accounts as one address per 32-byte word, in its low 20 bytes. */
function listedAccounts(list: Hex | null): Address[] {
  if (!list) return [];
  const out: Address[] = [];
  for (let i = 2; i + 64 <= list.length; i += 64) out.push(getAddress(`0x${list.slice(i + 24, i + 64)}`));
  return out;
}

function proofExpiry(record: Hex | null): bigint | null {
  if (!record || record.length < 66) return null;
  return BigInt(record.slice(0, 66));
}

/** Whether an ERC-8004 registration file lists `name` as its ENS service. */
function registrationNames(uri: string, name: string): boolean | null {
  const prefix = "data:application/json;base64,";
  if (!uri.startsWith(prefix)) return null;
  try {
    const json = JSON.parse(Buffer.from(uri.slice(prefix.length), "base64").toString("utf8")) as {
      services?: { name?: string; endpoint?: string }[];
    };
    return (json.services ?? []).some((s) => s.name === "ENS" && s.endpoint === name);
  } catch {
    return null;
  }
}

export type ProviderLabels = {
  /** Address to claimed label; a provider that never claimed has none. */
  labels: Map<Address, string>;
  /** `<label>.providers.<root>` for each labelled address. */
  names: Map<Address, string>;
  source: string;
};

/** Labels come only from ProviderBook `Claimed` events: one bounded log scan, nothing per provider. */
async function claimedLabels(tree: Tree, toBlock: bigint): Promise<{ labels: Map<Address, string>; source: string }> {
  const cfg = config();
  const labels = new Map<Address, string>();
  if (cfg.fromBlock === null) return { labels, source: "unavailable: ETHER8_FROM_BLOCK is not configured" };
  try {
    const scan = await scanLogs({ address: tree.providerBook, events: [claimed], fromBlock: cfg.fromBlock, toBlock });
    for (const log of scan.logs) labels.set(getAddress(log.args.provider as Address), String(log.args.label));
    return { labels, source: `Claimed events from block ${scan.from} (${scan.source})` };
  } catch (error) {
    return { labels, source: `unavailable: ${describe(error)}` };
  }
}

/** The cheap address-to-name map the search page needs, without the providers' records and proofs. */
export async function readProviderLabels(tree: Tree): Promise<ProviderLabels> {
  const { labels, source } = await claimedLabels(tree, await client().getBlockNumber());
  const names = new Map([...labels].map(([address, label]) => [address, `${label}.providers.${tree.rootName}`] as const));
  return { labels, names, source };
}

/**
 * Every listed provider with its records and ENSIP-28 account verdicts. With `agents: false` the
 * ENSIP-25 link (the record-history scan and the ERC-8004 registry reads) is skipped, for pages
 * that need only the accounts.
 */
export async function readProviders(tree: Tree, { agents = true }: { agents?: boolean } = {}): Promise<Providers> {
  const c = client();
  const cfg = config();
  const chainId = CHAIN.id;
  const [active, minBond, block] = await Promise.all([
    c.readContract({ address: tree.providerBook, abi: providerBookAbi, functionName: "providers" }),
    c.readContract({ address: tree.providerBook, abi: providerBookAbi, functionName: "MIN_BOND" }),
    c.getBlock(),
  ]);
  const addresses = active.map((a) => getAddress(a));

  const [listings, clusters, members] = await Promise.all([
    c.multicall({
      contracts: addresses.map((a) => ({ address: tree.providerBook, abi: providerBookAbi, functionName: "providerOf" as const, args: [a] as const })),
      allowFailure: false,
    }),
    c.multicall({
      contracts: addresses.map((a) => ({ address: tree.providerBook, abi: providerBookAbi, functionName: "clusterOf" as const, args: [a] as const })),
      allowFailure: true,
    }),
    c.multicall({
      contracts: tree.intents.map(({ intent }) => ({
        address: tree.providerBook,
        abi: providerBookAbi,
        functionName: "membersOf" as const,
        args: [intent] as const,
      })),
      allowFailure: false,
    }),
  ]);

  const { labels, source: labelSource } = await claimedLabels(tree, block.number);

  const providers = await Promise.all(
    addresses.map(async (address, i): Promise<Provider> => {
      const [status, joinedEpoch, bond] = listings[i] as readonly [number, bigint, bigint];
      const cluster = clusters[i].status === "success" ? (clusters[i].result as bigint) : null;
      const intents = tree.intents
        .filter((_, j) => (members[j] as readonly Address[]).some((m) => isAddressEqual(m, address)))
        .map((x) => x.intent);
      const label = labels.get(address) ?? null;
      const provider: Provider = {
        address,
        status: STATUS[status] ?? "none",
        joinedEpoch,
        bond,
        cluster,
        intents,
        label,
        name: label ? `${label}.providers.${tree.rootName}` : null,
        records: null,
        recordsError: label ? null : "no claimed label, so no name to read",
        accounts: [],
        listed: null,
        accountsError: null,
        agent: null,
        agentNote: null,
      };
      if (!provider.name) return provider;
      const name = provider.name;
      const listKey = `accounts[${chainId}]`;

      const [first] = await readMany(tree.universalResolver, [name], {
        text: ["agent-context", "parent", ...ENDPOINT_KEYS],
        data: [listKey, "payment-preference"],
        addr: true,
      });
      if ("error" in first) {
        provider.recordsError = first.error;
        return provider;
      }
      provider.records = {
        addr: first.addr,
        context: first.text["agent-context"],
        parent: first.text.parent,
        endpoints: ENDPOINT_KEYS.flatMap((key) => (first.text[key] ? [{ key, value: first.text[key]! }] : [])),
        paymentPreference: first.data["payment-preference"],
      };

      // ENSIP-25: the agent id is named by the provider's own `agent-registration[<registry>][<id>]`
      // record. Its key is found in the TextUpdated history of the name's resolver, which the
      // tree created, so the scan starts at the tree's first block and never walks the registry.
      // The scan is not filtered by recordId: it assumes one resolver per provider name.
      const registry = agents ? cfg.identityRegistry : null;
      let agentId: bigint | null = null;
      if (!agents) provider.agentNote = "not read on this page";
      else if (!registry) provider.agentNote = "ERC8004_IDENTITY_REGISTRY is not configured";
      else if (cfg.fromBlock === null) provider.agentNote = "ETHER8_FROM_BLOCK is not configured, so the record history cannot be bounded";
      else {
        try {
          const prefix = `agent-registration[${erc7930(chainId, registry)}][`;
          const scan = await scanLogs({ address: first.resolver, events: [textUpdated], fromBlock: cfg.fromBlock, toBlock: block.number });
          for (const log of scan.logs) {
            const key = String(log.args.key);
            const id = key.startsWith(prefix) && key.endsWith("]") ? key.slice(prefix.length, -1) : "";
            if (/^\d+$/.test(id) && log.args.value) agentId = BigInt(id);
          }
          if (agentId === null) provider.agentNote = `no ${prefix}…] record was written to ${name} since block ${scan.from}`;
        } catch (error) {
          provider.agentNote = `registration unavailable: ${describe(error)}`;
        }
      }
      const agentKey = registry && agentId !== null ? `agent-registration[${erc7930(chainId, registry)}][${agentId}]` : null;

      // The proofs of every listed account and the agent record in one read; the registration in parallel.
      // A list longer than ENSIP-28's cap is refused whole, so its proofs are never read.
      const accounts = listedAccounts(first.data[listKey]);
      provider.listed = accounts.length;
      const tooMany = accounts.length > MAX_ACCOUNTS;
      const proofKeys = tooMany ? [] : accounts.map((a) => `${listKey}[${a.toLowerCase()}]`);
      const [second, owner, uri] = await Promise.all([
        proofKeys.length || agentKey
          ? readMany(tree.universalResolver, [name], { text: agentKey ? [agentKey] : [], data: proofKeys }).then((r) => r[0])
          : null,
        registry && agentId !== null
          ? c.readContract({ address: registry, abi: identityAbi, functionName: "ownerOf", args: [agentId] }).catch(() => null)
          : null,
        registry && agentId !== null
          ? c.readContract({ address: registry, abi: identityAbi, functionName: "tokenURI", args: [agentId] }).catch(() => null)
          : null,
      ]);

      // ENSIP-28: every listed account, judged on its own proof record.
      if (accounts.length === 0) provider.accountsError = `no ${listKey} record`;
      else if (tooMany) provider.accountsError = `unavailable: too many accounts (${accounts.length} > ${MAX_ACCOUNTS})`;
      else {
        try {
          if (!second || "error" in second) throw new Error(second?.error ?? "no answer");
          const listing = accounts.map((account, j) => ({ account, record: (second.data[proofKeys[j]] ?? "0x") as Hex }));
          const verdicts = await verifyAll(
            await rpcAccountChain(c),
            { recordsChainId: BigInt(chainId), node: namehash(name), accountChainId: BigInt(chainId), now: block.timestamp },
            listing,
          );
          provider.accounts = listing.map((l, j) => ({
            account: l.account,
            verified: verdicts[j].verified,
            reason: verdicts[j].reason,
            expiresAt: proofExpiry(l.record === "0x" ? null : l.record),
          }));
        } catch (error) {
          provider.accountsError = describe(error);
        }
      }

      if (registry && agentKey && agentId !== null) {
        provider.agent = {
          agentId,
          registry,
          key: agentKey,
          ensRecord: second && !("error" in second) ? second.text[agentKey] : null,
          ensError: !second ? "no answer" : "error" in second ? second.error : null,
          owner: owner ? getAddress(owner) : null,
          ownerIsProvider: owner ? isAddressEqual(owner, address) : null,
          namesEns: uri ? registrationNames(uri, name) : null,
        };
      }
      return provider;
    }),
  );
  return { providers, labelSource, minBond };
}

