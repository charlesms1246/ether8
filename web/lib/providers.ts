// Providers: their ProviderBook listing, the records of `<label>.providers.<root>`, the ENSIP-28
// verdict on every account they list, and the ENSIP-25 link to their ERC-8004 registration.
import "server-only";
import { rpcAccountChain } from "@ether8/ensip28/chain";
import { type Reason, verifyAll } from "@ether8/ensip28";
import { type Address, type Hex, getAddress, isAddressEqual, namehash } from "viem";
import { claimed, identityAbi, providerBookAbi, transfer } from "./abi";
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
  accountsError: string | null;
  agent:
    | { agentId: bigint; registry: Address; key: string; ensRecord: string | null; owner: Address | null; namesEns: boolean | null }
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

export async function readProviders(tree: Tree): Promise<Providers> {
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

  // Labels come only from `Claimed` events; a listed provider that never claimed has none.
  const labels = new Map<Address, string>();
  let labelSource = "unavailable: ETHER8_FROM_BLOCK is not configured";
  if (cfg.fromBlock !== null) {
    try {
      const scan = await scanLogs({ address: tree.providerBook, events: [claimed], fromBlock: cfg.fromBlock, toBlock: block.number });
      for (const log of scan.logs) labels.set(getAddress(log.args.provider as Address), String(log.args.label));
      labelSource = `Claimed events from block ${scan.from} (${scan.source})`;
    } catch (error) {
      labelSource = `unavailable: ${describe(error)}`;
    }
  }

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

      // ENSIP-28: every listed account, judged on its own proof record.
      const accounts = listedAccounts(first.data[listKey]);
      if (accounts.length > 0) {
        try {
          const proofKeys = accounts.map((a) => `${listKey}[${a.toLowerCase()}]`);
          const [proofs] = await readMany(tree.universalResolver, [name], { data: proofKeys });
          if ("error" in proofs) throw new Error(proofs.error);
          const listing = accounts.map((account, j) => ({ account, record: (proofs.data[proofKeys[j]] ?? "0x") as Hex }));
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
      } else {
        provider.accountsError = `no ${listKey} record`;
      }

      // ENSIP-25: the registration minted to the provider, and the record that links it back.
      if (!cfg.identityRegistry) {
        provider.agentNote = "ERC8004_IDENTITY_REGISTRY is not configured";
      } else {
        try {
          const registry = cfg.identityRegistry;
          const mints = await scanLogs({
            address: registry,
            events: [transfer],
            args: { to: address },
            // A registration can predate this deployment of the tree: search the registry's history.
            fromBlock: 0n,
            toBlock: block.number,
          });
          const last = mints.logs.at(-1);
          if (!last) {
            provider.agentNote = "no ERC-8004 registration was minted to this provider";
          } else {
            const agentId = last.args.tokenId as bigint;
            const key = `agent-registration[${erc7930(chainId, registry)}][${agentId}]`;
            const [owner, uri, linked] = await Promise.all([
              c.readContract({ address: registry, abi: identityAbi, functionName: "ownerOf", args: [agentId] }).catch(() => null),
              c.readContract({ address: registry, abi: identityAbi, functionName: "tokenURI", args: [agentId] }).catch(() => null),
              readMany(tree.universalResolver, [name], { text: [key] }),
            ]);
            const record = linked[0];
            provider.agent = {
              agentId,
              registry,
              key,
              ensRecord: "error" in record ? null : record.text[key],
              owner: owner ? getAddress(owner) : null,
              namesEns: uri ? registrationNames(uri, name) : null,
            };
          }
        } catch (error) {
          provider.agentNote = `registration unavailable: ${describe(error)}`;
        }
      }
      return provider;
    }),
  );
  return { providers, labelSource, minBond };
}

