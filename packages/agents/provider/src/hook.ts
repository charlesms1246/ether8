// RouteHook as the providers read and call it. Everything is read live from its events and views.
import { type Address, type Hex, type PublicClient, parseAbi, parseEventLogs, toEventSelector } from "viem";
import { type Order, type Orders, type Record, STATUS } from "./deliver.ts";

export const routeHookAbi = parseAbi([
  "struct Record { address buyer; address provider; uint40 price; uint40 fee; uint16 pool; uint32 due; uint24 window; bytes32 requestHash; }",
  "event Opened(bytes32 indexed orderId, Record record)",
  "event Requested(bytes32 indexed orderId, bytes request)",
  "event Routed(bytes32 indexed orderId, address indexed provider, uint256 price, uint32 ruleVersion, bytes32 selectionProof, uint16 inactiveMask)",
  "event Delivered(bytes32 indexed orderId, bytes32 responseHash)",
  "function orderState(bytes32 orderId) view returns (uint8 status, uint32 time)",
  "function deliver(bytes32 id, Record r, bytes32 responseHash, bytes providerSig)",
  "function claimAfterWindow(bytes32 id, Record r)",
  "function balanceOf(address account) view returns (uint256)",
  "function withdraw()",
  "function optIn(string intent, uint32 version)",
  "function ruleOf(string intent, uint32 version) view returns ((uint40 price, uint40 fee, uint32 deliveryWindow, uint24 challengeWindow, uint64 providerBond, uint32 maxRequestBytes, uint64 activeFrom))",
]);

// Orders older than this are not looked for: about 16 hours of Sepolia, far past every window.
export const LOOKBACK_BLOCKS = 5000n;

/** Send `deliver`. Resolves once it is broadcast. `again` says an earlier one was never mined. */
export type SendDelivery = (
  args: readonly [Hex, Record, Hex, Hex],
  again: boolean,
) => Promise<unknown>;

/** `since` is a block before which there are no orders, such as the hook's deployment. */
export function hookOrders(client: PublicClient, hook: Address, send: SendDelivery, since = 0n): Orders {
  const sent = new Set<Hex>();
  const head = () => client.getBlockNumber({ cacheTime: 0 });

  /** The hook's logs about one order. */
  async function logsOf(orderId: Hex, events: ("Opened" | "Requested" | "Routed" | "Delivered")[], from?: bigint) {
    const latest = await head();
    const recent = latest > since + LOOKBACK_BLOCKS ? latest - LOOKBACK_BLOCKS : since;
    const fromBlock = from ?? recent;
    const topics = events.map((name) =>
      toEventSelector(routeHookAbi.find((item) => item.type === "event" && item.name === name) as never),
    );
    const logs = await client.request({
      method: "eth_getLogs",
      params: [{ address: hook, fromBlock: `0x${fromBlock.toString(16)}`, toBlock: "latest", topics: [topics, orderId] }],
    });
    return parseEventLogs({ abi: routeHookAbi, logs }).map((log) => ({ ...log, block: BigInt(log.blockNumber!) }));
  }

  return {
    head,
    async find(orderId): Promise<Order | null> {
      let record: Record | undefined;
      let request: Hex | undefined;
      let block: bigint | undefined;
      for (const log of await logsOf(orderId, ["Opened", "Requested", "Routed"])) {
        if (log.eventName === "Opened") record = log.args.record;
        else if (log.eventName === "Requested") request = log.args.request;
        else if (log.eventName === "Routed") block = log.block;
      }
      return record && request !== undefined && block !== undefined ? { record, request, block } : null;
    },
    async state(orderId) {
      const [status, time] = await client.readContract({
        address: hook,
        abi: routeHookAbi,
        functionName: "orderState",
        args: [orderId],
      });
      return { status: STATUS[status], time };
    },
    async delivered(orderId, from) {
      for (const log of await logsOf(orderId, ["Delivered"], from)) {
        if (log.eventName === "Delivered") return log.args.responseHash;
      }
      return null;
    },
    now: () => client.getBlock().then((block) => Number(block.timestamp)),
    async deliver(orderId, record, responseHash, signature) {
      await send([orderId, record, responseHash, signature], sent.has(orderId));
      sent.add(orderId);
    },
  };
}
