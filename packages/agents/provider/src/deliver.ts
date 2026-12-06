// Delivering an order that RouteHook routed to this provider. A provider that signs two different
// responses for one order can lose its whole bond, so nothing here is stored to prevent that: the
// response is a pure function of (request, opening block). The same order read again, after a
// restart or by another instance, gives the same bytes, and viem's signatures are deterministic.
//
// An order is signed only once its opening block has CONFIRMATIONS blocks on top, so that a reorg
// does not move it to another block, and with it change the answer, after something was signed.
// And once the chain shows a delivery, only that response is ever signed again.
//
// Stated limit: nothing is stored, so a reorg deeper than CONFIRMATIONS, or a change to how a
// response is written, while a signed delivery is still unmined, could lead to a second signature
// over another response, which loses the provider's whole bond (DC27-n). Keep the response format
// fixed for as long as orders signed under it can be open.
import { type Address, type Hex, type LocalAccount, hexToString, keccak256, toHex } from "viem";
import { failure, route, toolResult } from "./mcp.ts";
import { NoQuote, type Quote } from "./quote.ts";

export const CONFIRMATIONS = 2n;
// A delivery that has not been mined by now is sent again.
const RESEND_MS = 60_000;
const MAX_REMEMBERED = 10_000;
// How long what was found about an order is reused, in milliseconds: an answer is the same each
// time, and an id nobody routed here costs a search of 5,000 blocks. An id is "unknown" also while
// a node that is behind has not yet seen its events, and a buyer asks within seconds of buying, so
// that is kept short: a long wait here once outlasted an order's whole delivery window.
const REUSE_MS = { unknown: 5_000, early: 4_000, closed: 30_000, served: 20_000 } as const;

export type Record = {
  buyer: Address;
  provider: Address;
  price: number;
  fee: number;
  pool: number;
  /** Delivery must be mined before this time. */
  due: number;
  window: number;
  requestHash: Hex;
};

/** What an order's `Opened`, `Requested` and `Routed` events say. */
export type Order = { record: Record; request: Hex; block: bigint };

/** `Escrow.Status`. */
export const STATUS = ["none", "open", "delivered", "disputed", "released", "refunded", "burned"] as const;
export type Status = (typeof STATUS)[number];

export type Orders = {
  find(orderId: Hex): Promise<Order | null>;
  head(): Promise<bigint>;
  /** `time` is when the order was delivered, while it is `delivered`. */
  state(orderId: Hex): Promise<{ status: Status; time: number }>;
  /** The response hash of the order's `Delivered` event. */
  delivered(orderId: Hex, from: bigint): Promise<Hex | null>;
  /** Timestamp of the latest block. */
  now(): Promise<number>;
  /** Send `deliver`. Resolves once it is broadcast. */
  deliver(orderId: Hex, record: Record, responseHash: Hex, signature: Hex): Promise<unknown>;
};

export type Quoter = (amountIn: bigint, block: bigint) => Promise<Quote>;

/** The answer to a request as of a block: the body a paid HTTP call would have returned then. */
export async function respond(label: string, request: Hex, block: bigint, quote: Quoter): Promise<string> {
  let message: unknown;
  try {
    message = JSON.parse(hexToString(request));
  } catch {
    return JSON.stringify(failure(null, -32700, "parse error"));
  }
  const routed = route(message, `ether8-${label}`);
  // The buyer paid for an answer, so even a request that asks for none gets one.
  if (routed.kind === "none") return JSON.stringify(failure(null, -32600, "invalid request"));
  if (routed.kind === "free") return JSON.stringify(routed.reply);
  try {
    return JSON.stringify(toolResult(routed.id, await quote(routed.amountIn, block)));
  } catch (error) {
    // That no pool could quote is an answer. That the node did not say is not one.
    if (!(error instanceof NoQuote)) throw error;
    return JSON.stringify(failure(routed.id, -32000, error.message));
  }
}

export type Delivery =
  /** No order of this provider has this id. */
  | { kind: "unknown" }
  /** Not enough blocks yet: ask again. */
  | { kind: "early" }
  /** Nothing will be signed for this order. */
  | { kind: "closed"; reason: string }
  | { kind: "served"; status: Status; response: string; responseHash: Hex; providerSignature: Hex };

export type Delivering = {
  label: string;
  account: LocalAccount;
  chainId: number;
  hook: Address;
  orders: Orders;
  quote: Quoter;
  /** Scales how long what was found is reused: 1 by default, 0 asks the chain every time. */
  reuse?: number;
};

export function receiptSigner(account: LocalAccount, chainId: number, hook: Address) {
  return (orderId: Hex, requestHash: Hex, responseHash: Hex) =>
    account.signTypedData({
      domain: { name: "Ether8 RouteHook", version: "1", chainId, verifyingContract: hook },
      types: {
        Receipt: [
          { name: "orderId", type: "bytes32" },
          { name: "requestHash", type: "bytes32" },
          { name: "responseHash", type: "bytes32" },
        ],
      },
      primaryType: "Receipt",
      message: { orderId, requestHash, responseHash },
    });
}

/** Serve one order: answer it, sign the receipt and, if it is still open, send the delivery. */
export function delivery(options: Delivering) {
  const { label, account, orders, quote } = options;
  const sign = receiptSigner(account, options.chainId, options.hook);
  // What was signed here, so that no later reading of the chain makes it sign something else.
  const signed = new Map<Hex, Hex>();
  const sent = new Map<Hex, number>();
  const running = new Map<Hex, Promise<Delivery>>();
  const trim = (map: Map<Hex, unknown>) => {
    if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value!);
  };

  async function serve(orderId: Hex): Promise<Delivery> {
    const order = await orders.find(orderId);
    if (!order || order.record.provider.toLowerCase() !== account.address.toLowerCase()) return { kind: "unknown" };
    const { record, request, block } = order;
    if (keccak256(request) !== record.requestHash) return { kind: "closed", reason: "request does not match" };
    if ((await orders.head()) < block + CONFIRMATIONS) return { kind: "early" };

    const { status } = await orders.state(orderId);
    if (status === "none") return { kind: "early" };
    if (status === "refunded") return { kind: "closed", reason: "refunded" };
    if (status === "open" && (await orders.now()) >= record.due) return { kind: "closed", reason: "past due" };

    const response = await respond(label, request, block, quote);
    const responseHash = keccak256(toHex(response));
    // A burned order may or may not have been delivered; it is never signed afresh.
    const onChain = status === "open" ? null : await orders.delivered(orderId, block);
    if (status !== "open" && onChain !== responseHash) {
      return { kind: "closed", reason: onChain ? "delivered with another response" : "delivery not found" };
    }
    if ((signed.get(orderId) ?? responseHash) !== responseHash) {
      return { kind: "closed", reason: "another response was already signed" };
    }
    signed.set(orderId, responseHash);
    trim(signed);
    const providerSignature = await sign(orderId, record.requestHash, responseHash);

    if (status === "open" && Date.now() - (sent.get(orderId) ?? -Infinity) >= RESEND_MS) {
      await orders.deliver(orderId, record, responseHash, providerSignature);
      sent.set(orderId, Date.now());
      trim(sent);
    }
    return { kind: "served", status, response, responseHash, providerSignature };
  }

  const reuse = new Map<Hex, { until: number; result: Delivery }>();
  /** Callers asking for one order at once share one run, and so one transaction. */
  return function deliver(orderId: Hex): Promise<Delivery> {
    const known = reuse.get(orderId);
    if (known && known.until > Date.now()) return Promise.resolve(known.result);
    let run = running.get(orderId);
    if (!run) {
      run = serve(orderId)
        .then((result) => {
          reuse.set(orderId, { until: Date.now() + REUSE_MS[result.kind] * (options.reuse ?? 1), result });
          trim(reuse);
          return result;
        })
        .finally(() => running.delete(orderId));
      running.set(orderId, run);
    }
    return run;
  };
}
