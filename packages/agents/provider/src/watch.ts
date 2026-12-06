// One look at the orders routed to a set of providers: deliver the open ones, and claim the price
// of each delivery whose challenge window has passed.
import type { Address, Hex } from "viem";
import type { Delivery, Orders, Record } from "./deliver.ts";

export type Watching = {
  orders: Orders;
  /** Each provider's own delivery, by its address. */
  deliveries: Map<Address, (orderId: Hex) => Promise<Delivery>>;
  /** The `Routed` events of these providers in a range of blocks. */
  routed(from: bigint, to: bigint): Promise<{ orderId: Hex; provider: Address }[]>;
  claim(orderId: Hex, record: Record): Promise<unknown>;
  report(line: string): void;
  /** The first block to look at. */
  start: bigint;
};

// Blocks read again each time: a node behind the others may have missed some, and a reorg moves them.
const OVERLAP = 5n;
const MAX_FINISHED = 10_000;

export function watcher(watching: Watching) {
  const { orders, deliveries, report } = watching;
  const tracked = new Map<Hex, Address>();
  const finished = new Set<Hex>();
  // A delivered order's record is read once. A claim that fails reads it again, as a reorg changes it.
  const records = new Map<Hex, Record>();
  let next = watching.start;

  async function follow(orderId: Hex, provider: Address) {
    const done = (line: string) => {
      tracked.delete(orderId);
      records.delete(orderId);
      finished.add(orderId);
      // an order is looked at only while it is in the blocks read again, so the oldest can go
      if (finished.size > MAX_FINISHED) finished.delete(finished.values().next().value!);
      report(`${orderId}: ${line}`);
    };
    const { status, time } = await orders.state(orderId);
    if (status === "open") {
      const result = await deliveries.get(provider)!(orderId);
      if (result.kind === "closed") done(result.reason);
      else if (result.kind === "served") report(`${orderId}: delivered ${result.responseHash}`);
    } else if (status === "delivered") {
      const record = records.get(orderId) ?? (await orders.find(orderId))?.record;
      if (!record) return;
      records.set(orderId, record);
      if ((await orders.now()) <= time + record.window) return;
      try {
        await watching.claim(orderId, record);
      } catch (error) {
        records.delete(orderId);
        throw error;
      }
      done("claimed after the window");
    } else if (status === "released" || status === "refunded" || status === "burned") {
      done(status);
    }
    // disputed: either a co-signed receipt releases it or it burns; nothing to do here
  }

  return async function tick() {
    const head = await orders.head();
    if (head >= next) {
      for (const { orderId, provider } of await watching.routed(next, head)) {
        if (!finished.has(orderId) && deliveries.has(provider)) tracked.set(orderId, provider);
      }
      next = head > OVERLAP ? head - OVERLAP : 0n;
    }
    // one at a time: they share the relayer's transactions, and one failing must not stop the rest
    for (const [orderId, provider] of tracked) {
      try {
        await follow(orderId, provider);
      } catch (error) {
        report(`${orderId}: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
      }
    }
  };
}
