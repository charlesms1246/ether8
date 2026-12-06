// RouteHook: each intent's routing snapshot, and its orders from open to settlement.
import "server-only";
import { type Address, type Hex, getAddress } from "viem";
import { erc20Abi, routeEvents, routeHookAbi, scoreBookAbi } from "./abi";
import { type LogScan, client, describe, scanLogs } from "./chain";
import { config } from "./config";
import type { Tree } from "./tree";

/** Escrow.Status, in order. */
export const ORDER_STATUS = ["none", "open", "delivered", "disputed", "released", "refunded", "burned"] as const;
/** Bounds the order scan: about two weeks of Sepolia blocks. */
const ORDER_SPAN = 100_000n;
const ORDERS_SHOWN = 25;

export type OrderEvent = { name: string; block: bigint; tx: Hex; detail: Record<string, string> };

export type Order = {
  id: Hex;
  buyer: Address | null;
  provider: Address | null;
  price: bigint | null;
  pool: number | null;
  /** The pool's name from its PoolCreated event: an intent, or featured.<intent>. */
  poolName: string | null;
  due: number | null;
  status: (typeof ORDER_STATUS)[number] | "unknown";
  statusTime: number | null;
  events: OrderEvent[];
};

export type Pool = {
  intent: string;
  epoch: bigint;
  version: number;
  price: bigint;
  fee: bigint;
  members: { address: Address; weight: bigint; credit: bigint }[];
  inactive: number;
  /** A sponsored snapshot routes until (epoch + 2) * EPOCH_SECONDS (RouteSync._expiry); null for organic. */
  expiresAt: bigint | null;
  expired: boolean;
} | { intent: string; error: string };

export type RouteState = {
  hook: Address;
  poolManager: Address;
  currency: { address: Address; symbol: string; decimals: number };
  poolCount: number;
  fees: bigint;
  burned: bigint;
  pools: Pool[];
  currentEpoch: bigint;
  orders: Order[];
  totalOrders: number;
  scan: Omit<LogScan, "logs">;
};

const show = (value: unknown): string => (typeof value === "bigint" ? value.toString() : String(value));

export async function readRoute(tree: Tree): Promise<RouteState> {
  if (!tree.routeHook) throw new Error(tree.routeHookNote ?? "no RouteHook");
  const hook = tree.routeHook;
  const c = client();
  const [block, currentEpoch, epochSeconds] = await Promise.all([
    c.getBlock(),
    c.readContract({ address: tree.scoreBook, abi: scoreBookAbi, functionName: "currentEpoch" }),
    c.readContract({ address: tree.scoreBook, abi: scoreBookAbi, functionName: "EPOCH_SECONDS" }),
  ]);
  const head = block.number;
  const read = <T>(functionName: string) =>
    c.readContract({ address: hook, abi: routeHookAbi, functionName: functionName as never }) as Promise<T>;
  const floor = head > ORDER_SPAN ? head - ORDER_SPAN : 0n;
  const from = config().fromBlock !== null && config().fromBlock! > floor ? config().fromBlock! : floor;
  const [poolManager, usdc, poolCount, fees, burned, scan] = await Promise.all([
    read<Address>("poolManager"),
    read<Address>("USDC"),
    read<number>("poolCount"),
    read<bigint>("fees"),
    read<bigint>("burned"),
    scanLogs({ address: hook, events: routeEvents, fromBlock: from, toBlock: head }),
  ]);

  // Pools are named by PoolCreated (an intent, or featured.<intent> for the sponsored pool);
  // without those events, each intent and its featured pool are tried.
  const createdLogs = scan.logs.filter((l) => l.eventName === "PoolCreated");
  const created = createdLogs.map((l) => String(l.args.name));
  const poolById = new Map(createdLogs.map((l) => [Number(l.args.id), String(l.args.name)]));
  const poolNames = created.length
    ? created
    : tree.intents.flatMap(({ intent }) => [intent, `featured.${intent}`]);
  const routing = await c.multicall({
    contracts: poolNames.map((name) => ({
      address: hook,
      abi: routeHookAbi,
      functionName: "routing" as const,
      args: [name] as const,
    })),
    allowFailure: true,
  });

  const [symbol, decimals] = await Promise.all([
    c.readContract({ address: usdc, abi: erc20Abi, functionName: "symbol" }),
    c.readContract({ address: usdc, abi: erc20Abi, functionName: "decimals" }),
  ]);

  const pools: Pool[] = poolNames.map((intent, i) => {
    const r = routing[i];
    if (r.status !== "success") return { intent, error: `routing() could not be read: ${describe(r.error)}` };
    const [epoch, version, price, fee, members, weights, credits, inactive] = r.result;
    const expiresAt = intent.startsWith("featured.") ? (epoch + 2n) * BigInt(epochSeconds) : null;
    return {
      intent,
      epoch,
      version,
      price,
      fee,
      members: members.map((m, j) => ({ address: getAddress(m), weight: weights[j], credit: credits[j] })),
      inactive,
      expiresAt,
      expired: expiresAt !== null && expiresAt <= block.timestamp,
    };
  });


  const orders = new Map<Hex, Order>();
  for (const log of scan.logs) {
    if (log.eventName === "PoolCreated") continue;
    const id = log.args.orderId as Hex;
    const order: Order = orders.get(id) ?? {
      id,
      buyer: null,
      provider: null,
      price: null,
      pool: null,
      poolName: null,
      due: null,
      status: "unknown",
      statusTime: null,
      events: [],
    };
    const detail: Record<string, string> = {};
    if (log.eventName === "Opened") {
      const record = log.args.record as { buyer: Address; provider: Address; price: bigint | number; pool: number; due: number };
      order.buyer = getAddress(record.buyer);
      order.provider = getAddress(record.provider);
      order.price = BigInt(record.price);
      order.pool = Number(record.pool);
      order.poolName = poolById.get(order.pool) ?? null;
      order.due = Number(record.due);
    } else {
      for (const [key, value] of Object.entries(log.args)) if (key !== "orderId") detail[key] = show(value);
    }
    if (log.eventName === "Routed") order.provider = getAddress(log.args.provider as Address);
    order.events.push({ name: log.eventName, block: log.blockNumber, tx: log.transactionHash, detail });
    orders.set(id, order);
  }

  const latest = [...orders.values()].reverse().slice(0, ORDERS_SHOWN);
  const states = await c.multicall({
    contracts: latest.map((o) => ({ address: hook, abi: routeHookAbi, functionName: "orderState" as const, args: [o.id] as const })),
    allowFailure: true,
  });
  latest.forEach((o, i) => {
    const s = states[i];
    if (s.status === "success") {
      o.status = ORDER_STATUS[s.result[0]] ?? "unknown";
      o.statusTime = s.result[1];
    }
  });

  return {
    hook,
    poolManager,
    currency: { address: getAddress(usdc), symbol, decimals },
    poolCount,
    fees,
    burned,
    pools,
    currentEpoch,
    orders: latest,
    totalOrders: orders.size,
    scan: { from: scan.from, to: scan.to, source: scan.source },
  };
}
