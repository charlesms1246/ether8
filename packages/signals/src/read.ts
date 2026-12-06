// The facts `computeSignals` needs, from public chain data only and with every scan bounded:
// the provider book's `Listed`, `Claimed` and `Delisted` logs from a given block (in chunks, over at
// most MAX_SCAN_BLOCKS), each provider's ENSIP-28 account list through the Universal Resolver, its
// cluster from the book, and the transfers that funded it in a window of blocks before its listing.
// Block reads go through the indexer's batched, backed-off JSON-RPC.
import { rpcBatch } from "@ether8/indexer/rpc";
import {
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  decodeAbiParameters,
  decodeFunctionResult,
  encodeFunctionData,
  http,
  parseAbi,
  parseAbiItem,
  toHex,
} from "viem";
import { namehash, packetToBytes } from "viem/ens";
import type { Facts, Funding } from "./signals.ts";

const listed = parseAbiItem("event Listed(address indexed provider)");
const claimed = parseAbiItem("event Claimed(address indexed provider, string label, address indexed payee, uint256 cluster)");
const delisted = parseAbiItem("event Delisted(address indexed provider)");
const bookAbi = parseAbi(["function clusterOf(address account) view returns (uint256)"]);
const urAbi = parseAbi(["function resolve(bytes name, bytes data) view returns (bytes result, address resolver)"]);
const dataAbi = parseAbi(["function data(bytes32 node, string key) view returns (bytes)"]);

/** Chunk of one `eth_getLogs`, and the most blocks a scan may cover (about 70 days of Sepolia). */
const LOG_CHUNK = 5_000n;
export const MAX_SCAN_BLOCKS = 500_000n;
/** Blocks per batched request when funding is looked for. */
const BLOCK_BATCH = 25;
/** The most accounts one provider's list is read for (the book allows 8). */
const MAX_ACCOUNTS = 8;

export type ReadOptions = {
  rpcUrl: string;
  providerBook: Address;
  /** Where the book's events are scanned from: the block the tree was deployed at. */
  fromBlock: bigint;
  universalResolver: Address;
  /** `ether8.eth`: provider names are `<label>.providers.<root>`. */
  rootName: string;
  chainId: number;
  /** How many blocks before its listing a provider's funding is looked for. Default 1,000. */
  lookbackBlocks?: number;
  /** The most blocks the funding search may fetch in all (default 20,000): over it, it refuses. */
  maxBlocks?: number;
  /** The most bytes one batch of blocks may answer with (default 8 MiB). */
  maxBatchBytes?: number;
  client?: PublicClient;
};

/** The addresses of a record that lists accounts: 32-byte words, each an address. */
export function decodeAccounts(record: Hex): Address[] {
  const out: Address[] = [];
  for (let i = 2; i + 64 <= record.length && out.length < MAX_ACCOUNTS; i += 64) out.push(`0x${record.slice(i + 24, i + 64)}` as Address);
  return out;
}

export async function readFacts(o: ReadOptions): Promise<Facts[]> {
  const client = o.client ?? (createPublicClient({ transport: http(o.rpcUrl), ccipRead: false }) as PublicClient);
  const head = await client.getBlockNumber();
  if (head - o.fromBlock > MAX_SCAN_BLOCKS) throw new Error(`the scan from ${o.fromBlock} to ${head} is over ${MAX_SCAN_BLOCKS} blocks: give a later --from-block`);

  // the book's events, in order
  type Event = { kind: "listed" | "claimed" | "delisted"; provider: Address; block: number; label?: string; payee?: Address };
  const events: Event[] = [];
  for (let start = o.fromBlock; start <= head; start += LOG_CHUNK) {
    const end = start + LOG_CHUNK - 1n > head ? head : start + LOG_CHUNK - 1n;
    const logs = await client.getLogs({ address: o.providerBook, events: [listed, claimed, delisted], fromBlock: start, toBlock: end });
    for (const log of logs) {
      const block = Number(log.blockNumber);
      if (log.eventName === "Listed") events.push({ kind: "listed", provider: log.args.provider!, block });
      else if (log.eventName === "Claimed") events.push({ kind: "claimed", provider: log.args.provider!, block, label: log.args.label, payee: log.args.payee });
      else events.push({ kind: "delisted", provider: log.args.provider!, block });
    }
  }

  const byProvider = new Map<string, Event[]>();
  for (const e of events) byProvider.set(e.provider.toLowerCase(), [...(byProvider.get(e.provider.toLowerCase()) ?? []), e]);

  const stamps = new Map<number, number>();
  const stamp = async (block: number) => {
    if (!stamps.has(block)) stamps.set(block, Number((await client.getBlock({ blockNumber: BigInt(block) })).timestamp));
    return stamps.get(block)!;
  };

  const facts: Facts[] = [];
  for (const [, list] of byProvider) {
    const last = list[list.length - 1];
    if (last.kind === "delisted") continue;
    const claim = [...list].reverse().find((e) => e.kind === "claimed");
    const provider = list[0].provider;
    const first = list[0].block;
    let accounts: Address[] = [];
    if (claim?.label) {
      const name = `${claim.label}.providers.${o.rootName}`;
      const call = encodeFunctionData({ abi: dataAbi, functionName: "data", args: [namehash(name), `accounts[${o.chainId}]`] });
      try {
        const [result] = await client.readContract({ address: o.universalResolver, abi: urAbi, functionName: "resolve", args: [toHex(packetToBytes(name)), call] });
        accounts = decodeAccounts(decodeFunctionResult({ abi: dataAbi, functionName: "data", data: result }));
      } catch {
        // an account list that cannot be read is no evidence
      }
    }
    facts.push({
      address: provider,
      label: claim?.label,
      status: claim ? "claimed" : "listed",
      listedBlock: first,
      listedAt: await stamp(first),
      payee: claim?.payee,
      accounts,
      cluster: Number(await client.readContract({ address: o.providerBook, abi: bookAbi, functionName: "clusterOf", args: [provider] })),
      funding: [],
    });
  }

  // funding: every transfer of value in the window before each listing, to the provider, its accounts or its payee
  const lookback = o.lookbackBlocks ?? 1_000;
  const wanted = new Map<number, Facts[]>();
  for (const f of facts) for (let b = Math.max(0, f.listedBlock - lookback); b <= f.listedBlock; b++) wanted.set(b, [...(wanted.get(b) ?? []), f]);
  const blocks = [...wanted.keys()].sort((a, b) => a - b);
  const cap = o.maxBlocks ?? 20_000;
  if (blocks.length > cap) throw new Error(`the funding search would fetch ${blocks.length} blocks, over the cap of ${cap}: use a shorter --lookback`);
  for (let i = 0; i < blocks.length; i += BLOCK_BATCH) {
    const slice = blocks.slice(i, i + BLOCK_BATCH);
    const results = await rpcBatch(o.rpcUrl, slice.map((b) => ({ method: "eth_getBlockByNumber", params: [`0x${b.toString(16)}`, true] })), o.maxBatchBytes ?? 8 * 1024 * 1024);
    for (const [j, r] of results.entries()) {
      const txs = (r.result?.transactions ?? []) as { hash: Hex; from: Address; to: Address | null; value: Hex }[];
      for (const f of wanted.get(slice[j])!) {
        const own = new Set([f.address, ...f.accounts, ...(f.payee ? [f.payee] : [])].map((a) => a.toLowerCase()));
        for (const tx of txs) {
          if (!tx.to || !own.has(tx.to.toLowerCase()) || own.has(tx.from.toLowerCase()) || BigInt(tx.value) === 0n) continue;
          f.funding.push({ from: tx.from, to: tx.to, tx: tx.hash, block: slice[j], valueWei: BigInt(tx.value) } satisfies Funding);
        }
      }
    }
  }
  return facts;
}
