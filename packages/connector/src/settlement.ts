// After the purchase: delivery, release, refund, dispute and claim, prepared as calldata for
// whoever is entitled to send each. The timing windows are read live from the order's record and
// its state; an action whose window is not open is refused with the time it opens.
import { receiptTypedData } from "@ether8/sdk/buy";
import { type Address, type Hex, encodeFunctionData, getAddress, parseAbi } from "viem";
import { z } from "zod";
import * as abi from "./abi.ts";
import { CHAIN_ID, type Ctx, type Done, type Refused, refuse } from "./ctx.ts";
import { addressField, bytes32Field, uintField } from "./read.ts";

const STATUS = ["none", "open", "delivered", "disputed", "released", "refunded", "burned"] as const;
const ACTIONS = ["status", "deliver", "release", "claim", "dispute", "resolve", "refund"] as const;
const signatureField = z.string().regex(/^0x[0-9a-fA-F]{130}$/, "a 65-byte signature");

export const settlementSchema = z
  .object({
    orderId: bytes32Field,
    action: z.enum(ACTIONS).describe("status reads where the order stands; deliver (provider), release (both signatures), claim (the provider, after the challenge window), dispute (the buyer), resolve (after a dispute's window), refund (an order not delivered in time)"),
    responseHash: bytes32Field.optional().describe("keccak256 of the provider's response, for deliver and release"),
    providerSignature: signatureField.optional().describe("the provider's EIP-712 receipt signature, for deliver and release"),
    buyerSignature: signatureField.optional().describe("the buyer's EIP-712 receipt signature, for release"),
    sender: addressField.optional().describe("the wallet that will send the transaction; dispute needs the buyer"),
    fromBlock: uintField.optional().describe("a block at or before the order was opened, to bound the search"),
  })
  .strict();

type Record_ = { buyer: Address; provider: Address; price: number; fee: number; pool: number; due: number; window: number; requestHash: Hex };

/** The order's record, from the `Opened` event the hook emitted. */
async function findRecord(ctx: Ctx, hook: Address, orderId: Hex, from: bigint | undefined): Promise<Record_ | null> {
  const head = await ctx.client.getBlockNumber();
  const start = from ?? ctx.config.fromBlock ?? (head > 20_000n ? head - 20_000n : 0n);
  const event = abi.hookExtra.find((x) => x.type === "event" && x.name === "Opened")!;
  for (let s = start; s <= head; s += 10_000n) {
    const logs = await ctx.client.getLogs({ address: hook, event: event as never, args: { orderId } as never, fromBlock: s, toBlock: s + 9_999n < head ? s + 9_999n : head });
    if (logs.length > 0) return (logs[0] as unknown as { args: { record: Record_ } }).args.record;
  }
  return null;
}

const iso = (t: number) => new Date(t * 1000).toISOString();

export async function prepareSettlement(ctx: Ctx, input: z.infer<typeof settlementSchema>): Promise<Done<Record<string, unknown>> | Refused> {
  const d = await ctx.discover();
  const orderId = input.orderId as Hex;
  const record = await findRecord(ctx, d.hook, orderId, input.fromBlock ? BigInt(input.fromBlock) : undefined);
  if (!record) return refuse("unknown_order", "no order with this id was opened on this hook in the blocks searched; give fromBlock if it is older");

  const [[statusCode, time], block] = await Promise.all([
    ctx.client.readContract({ address: d.hook, abi: abi.hookExtra, functionName: "orderState", args: [orderId] }),
    ctx.client.getBlock(),
  ]);
  const status = STATUS[statusCode] ?? "none";
  const now = Number(block.timestamp);
  const { due, window } = record;
  const view = {
    orderId,
    orderStatus: status,
    buyer: getAddress(record.buyer),
    provider: getAddress(record.provider),
    priceUsdc: record.price / 1e6,
    feeUsdc: record.fee / 1e6,
    chainTime: iso(now),
    deliverBefore: iso(due),
    ...(status === "delivered" ? { deliveredAt: iso(time), disputableUntil: iso(time + window), claimableFrom: iso(time + window + 1) } : {}),
    ...(status === "disputed" ? { disputedAt: iso(time), resolvableFrom: iso(time + window + 1) } : {}),
  };
  if (input.action === "status") return { status: "ok", ...view, next: nextSteps(status, now, due, time, window) };

  const hook = d.hook;
  const tuple = record;
  const call = (functionName: string, args: readonly unknown[]) => ({
    to: hook,
    value: "0",
    data: encodeFunctionData({ abi: abi.hookExtra, functionName, args } as never),
    chainId: CHAIN_ID,
  });
  const closed = (reason: string, opensAt?: number) => refuse("window_closed", reason, { ...view, ...(opensAt ? { opensAt: iso(opensAt) } : {}) });
  const typed = (who: "provider" | "buyer") => {
    const t = receiptTypedData(CHAIN_ID, hook, orderId, record.requestHash, input.responseHash as Hex);
    return { signer: who === "provider" ? view.provider : view.buyer, typedData: { ...t, domain: { ...t.domain, chainId: String(t.domain.chainId) }, types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }], ...t.types } } };
  };
  /** A receipt signature must be the signer's over exactly this order and response. */
  const checkSignature = async (who: "provider" | "buyer", signature: Hex) => {
    const t = receiptTypedData(CHAIN_ID, hook, orderId, record.requestHash, input.responseHash as Hex);
    return ctx.client.verifyTypedData({ address: who === "provider" ? view.provider : view.buyer, ...t, signature }).catch(() => false);
  };

  switch (input.action) {
    case "deliver": {
      if (status !== "open") return closed(`only an open order is delivered; this one is ${status}`);
      if (now >= due) return closed("the delivery window has passed: the buyer can ask for a refund", due);
      if (!input.responseHash) return refuse("needs_response", "give the keccak256 hash of the response the provider is delivering", view);
      if (!input.providerSignature) return { status: "ok", ready: false, needs: "providerSignature", ...typed("provider"), ...view };
      if (!(await checkSignature("provider", input.providerSignature as Hex))) return refuse("bad_signature", "the signature is not the provider's over this order and response");
      return { status: "ok", ready: true, sender: "anyone", transaction: call("deliver", [orderId, tuple, input.responseHash, input.providerSignature]), ...view };
    }
    case "release": {
      if (status !== "delivered" && status !== "disputed") return closed(`only a delivered or disputed order is released; this one is ${status}`);
      if (!input.responseHash) return refuse("needs_response", "give the keccak256 hash of the delivered response", view);
      if (!input.buyerSignature) return { status: "ok", ready: false, needs: "buyerSignature", ...typed("buyer"), ...view };
      if (!input.providerSignature) return { status: "ok", ready: false, needs: "providerSignature", ...typed("provider"), ...view };
      for (const [who, signature] of [["buyer", input.buyerSignature], ["provider", input.providerSignature]] as const) {
        if (!(await checkSignature(who, signature as Hex))) return refuse("bad_signature", `the ${who}'s signature does not verify over this order and response`);
      }
      return { status: "ok", ready: true, sender: "anyone", transaction: call("release", [orderId, tuple, input.responseHash, input.buyerSignature, input.providerSignature]), ...view };
    }
    case "claim": {
      if (status !== "delivered") return closed(`only a delivered order is claimed; this one is ${status}`);
      if (time + window >= now) return closed("the buyer can still dispute: the provider is paid after the challenge window", time + window + 1);
      return { status: "ok", ready: true, sender: "anyone (the provider is paid)", transaction: call("claimAfterWindow", [orderId, tuple]), ...view };
    }
    case "dispute": {
      if (status !== "delivered") return closed(`only a delivered order is disputed; this one is ${status}`);
      if (now > time + window) return closed("the challenge window has passed");
      if (input.sender && getAddress(input.sender) !== view.buyer) return refuse("not_the_buyer", "only the buyer can dispute an order", view);
      return {
        status: "ok",
        ready: true,
        sender: view.buyer,
        transaction: call("dispute", [orderId, tuple]),
        warning: "a dispute that stands burns the price: the buyer does not get it back. It is a costly signal, not a refund. A co-signed receipt within the window ends it with the provider paid.",
        ...view,
      };
    }
    case "resolve": {
      if (status !== "disputed") return closed(`only a disputed order is resolved; this one is ${status}`);
      if (time + window >= now) return closed("a co-signed receipt can still release the order", time + window + 1);
      return { status: "ok", ready: true, sender: "anyone", transaction: call("resolveDispute", [orderId, tuple]), warning: "this burns the price", ...view };
    }
    case "refund": {
      if (status !== "open") return closed(`only an order that was never delivered is refunded; this one is ${status}`);
      if (now <= due) return closed("the provider still has time to deliver", due + 1);
      return { status: "ok", ready: true, sender: "anyone (the buyer is refunded in the hook; withdraw() takes it out)", transaction: call("refund", [orderId, tuple]), ...view };
    }
  }
}

function nextSteps(status: (typeof STATUS)[number], now: number, due: number, time: number, window: number): string[] {
  switch (status) {
    case "open":
      return now < due
        ? [`the provider can deliver until ${iso(due)}; fetch the answer from its endpoint's /orders/<orderId>`, "then sign the receipt and release"]
        : ["the delivery window has passed: refund is open"];
    case "delivered":
      return time + window >= now
        ? [`release with both signatures, or dispute until ${iso(time + window)}`]
        : ["the challenge window has passed: claim pays the provider"];
    case "disputed":
      return time + window >= now ? [`a co-signed receipt releases it until ${iso(time + window)}`] : ["resolve burns the price"];
    default:
      return [`the order is ${status}: nothing more to do`];
  }
}
