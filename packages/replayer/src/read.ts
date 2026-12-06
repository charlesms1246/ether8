// The events a replay needs, read from the chain.
import { type Address, type PublicClient, parseAbi, parseEventLogs } from "viem";
import type { Event } from "./replay.ts";

export const events = parseAbi([
  "struct Rule { uint40 price; uint40 fee; uint32 deliveryWindow; uint24 challengeWindow; uint64 providerBond; uint32 maxRequestBytes; uint64 activeFrom; }",
  "struct Record { address buyer; address provider; uint40 price; uint40 fee; uint16 pool; uint32 due; uint24 window; bytes32 requestHash; }",
  "event RuleSet(bytes32 indexed intent, uint32 indexed version, Rule rule)",
  "event PoolCreated(bytes32 indexed intent, string name, bytes32 node, address ticket, uint16 id)",
  "event OptedIn(bytes32 indexed intent, address indexed provider, uint32 indexed version, uint256 bond)",
  "event Synced(bytes32 indexed intent, uint64 indexed epoch, uint32 version, address[] members, uint256 weights)",
  "event Frozen(bytes32 indexed intent, address indexed provider, uint8 index)",
  "event Opened(bytes32 indexed orderId, Record record)",
  "event Routed(bytes32 indexed orderId, address indexed provider, uint256 price, uint32 ruleVersion, bytes32 selectionProof, uint16 inactiveMask)",
  "event Delivered(bytes32 indexed orderId, bytes32 responseHash)",
  "event Released(bytes32 indexed orderId, address indexed provider, uint256 price)",
  "event Burned(bytes32 indexed orderId, address indexed provider, uint256 price)",
  "event Refunded(bytes32 indexed orderId, address indexed provider, uint256 amount)",
  "event Penalised(bytes32 indexed orderId, address indexed provider, uint256 penalty)",
  "event Slashed(bytes32 indexed orderId, address indexed provider, address indexed reporter, uint256 bond)",
  "event Published(bytes32 indexed intent, uint64 indexed epoch, address[] providers, uint32[] weights)",
]);

// Blocks asked for at once: public nodes refuse long ranges.
const CHUNK = 10_000n;

export async function readEvents(
  client: PublicClient,
  contracts: { hook: Address; ranker?: Address },
  from: bigint,
  to: bigint,
): Promise<Event[]> {
  const address = contracts.ranker ? [contracts.hook, contracts.ranker] : [contracts.hook];
  const found: Event[] = [];
  for (let start = from; start <= to; start += CHUNK) {
    const end = start + CHUNK - 1n < to ? start + CHUNK - 1n : to;
    const logs = await client.getLogs({ address, fromBlock: start, toBlock: end });
    for (const log of parseEventLogs({ abi: events, logs })) {
      // each event counts only from the contract that is meant to emit it
      const emitter = log.eventName === "Published" ? contracts.ranker : contracts.hook;
      if (log.address.toLowerCase() !== emitter?.toLowerCase()) continue;
      found.push({ name: log.eventName, args: log.args as Event["args"], block: log.blockNumber!, logIndex: log.logIndex! });
    }
  }
  return found;
}

/** A head every node behind a load-balanced RPC has reached: one node can lag another by a block or two. */
export const settledHead = async (client: PublicClient): Promise<bigint> => (await client.getBlockNumber()) - 3n;
