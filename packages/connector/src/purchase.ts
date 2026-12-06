// Preparing a purchase through RouteHook: what the buyer's own wallet signs, and then the
// Universal Router call that carries the signed order. The connector checks the providers as the
// buyer SDK does and builds both; it signs nothing and sends nothing.
import { hookAbi, orderTypedData, orderTypes, poolIntent, prepareOrder, routerAbi, routerCall } from "@ether8/sdk/buy";
import { CircuitBreaker } from "@ether8/sdk/route";
import { type Address, type Hex, encodeFunctionData, formatEther, getAddress, keccak256, stringToHex } from "viem";
import { z } from "zod";
import * as abi from "./abi.ts";
import { CHAIN_ID, type Ctx, type Done, type Refused, refuse } from "./ctx.ts";
import { addressField, bytes32Field, intentField, qualifierField, uintField } from "./read.ts";

const MAX_ETH = 10n ** 18n;
const requestField = z.string().min(1).max(1024).describe("the request the provider will answer, e.g. an MCP tools/call JSON-RPC message; at most 1,024 bytes");
const maxEthField = uintField.describe("the most ETH, in wei, the purchase may spend (at most 1 ETH); what is not needed is swept back");
const signatureField = z.string().regex(/^0x[0-9a-fA-F]{130}$/, "a 65-byte signature");

export const prepareSchema = z
  .object({
    intent: intentField,
    qualifier: qualifierField.optional(),
    request: requestField,
    buyer: addressField.describe("the wallet that signs the order and pays"),
    maxEthWei: maxEthField,
    validForSeconds: z.number().int().min(30).max(3600).optional().describe("how long the signed order stays valid; 300 by default"),
  })
  .strict();

const ethMax = (value: string): bigint | null => {
  const n = BigInt(value);
  return n > 0n && n <= MAX_ETH ? n : null;
};

/** The EIP-712 typed data in the shape wallets take (`eth_signTypedData_v4`): numbers as decimal strings. */
function walletTypedData(chainId: number, hook: Address, order: Parameters<typeof orderTypedData>[2]) {
  const typed = orderTypedData(chainId, hook, order);
  return {
    domain: { ...typed.domain, chainId: String(typed.domain.chainId) },
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      Order: orderTypes.Order,
    },
    primaryType: "Order",
    message: Object.fromEntries(Object.entries(order).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
  };
}

export async function preparePurchase(ctx: Ctx, input: z.infer<typeof prepareSchema>): Promise<Done<Record<string, unknown>> | Refused> {
  const qualifier = input.qualifier ?? "best";
  const maxEth = ethMax(input.maxEthWei);
  if (maxEth === null) return refuse("bad_max_eth", "maxEthWei must be above 0 and at most 1 ETH (10^18 wei)");
  const buyer = getAddress(input.buyer);
  const d = await ctx.discover();

  // the SDK's checks need the watcher: without one, nothing says the name tree is untouched
  const verify = ctx.deps.verifyContext(d);
  if (!verify) {
    return refuse("watcher_not_configured", "no integrity watcher is configured for this connector, so no purchase is prepared: reads still work");
  }
  const pool = poolIntent(input.intent, qualifier);
  const [epoch, version, , , members, weights] = await ctx.client.readContract({ address: d.hook, abi: hookAbi, functionName: "routing", args: [pool] });
  if (epoch === 0n) return refuse("no_snapshot", `${pool} has no routing snapshot yet: nothing can be bought from it`);
  const rule = await ctx.client.readContract({ address: d.hook, abi: abi.hookExtra, functionName: "ruleOf", args: [pool, version] });
  const bytes = new TextEncoder().encode(input.request).length;
  if (bytes > rule.maxRequestBytes) return refuse("request_too_long", `the request is ${bytes} bytes; this rule takes at most ${rule.maxRequestBytes}`);

  // The answer for the title must be live and unblocked, and every provider the hook could route to
  // must pass the same checks a buyer's own call would: the buyer cannot choose among them.
  const routed = await ctx.deps.route({
    intent: input.intent,
    qualifier,
    resolver: { rpcUrl: ctx.config.rpcUrl, universalResolver: ctx.config.universalResolver },
    verify,
    breaker: new CircuitBreaker(),
    call: async (target) => target,
  });
  if (!routed.ok) return refuse(routed.reason, routed.detail, { title: routed.title, attempts: routed.attempts.slice(0, 16) });
  const snapshot = new Set(members.filter((_, i) => weights[i] > 0n).map((m) => m.toLowerCase()));
  const failed = routed.attempts.filter((a) => a.outcome !== "ok" && snapshot.has(a.provider.toLowerCase()));
  if (failed.length > 0) {
    return refuse("provider_failed_check", "a provider the hook can route this order to failed the checks, and the hook picks the provider", {
      title: routed.title,
      providers: failed.slice(0, 16).map((a) => ({ provider: a.provider, outcome: a.outcome, ...("check" in a ? { check: a.check, reason: a.reason } : {}) })),
    });
  }

  const prepared = await prepareOrder(ctx.client, CHAIN_ID, { hook: d.hook, intent: input.intent, qualifier, buyer, request: input.request, maxEth, validFor: input.validForSeconds });
  const typedData = walletTypedData(prepared.chainId, d.hook, prepared.order);
  return {
    status: "ok",
    intent: input.intent,
    qualifier,
    title: routed.title,
    verified: { providers: snapshot.size, checks: ["valid_until", "name", "endpoint", "registry_link", "accounts", "tree_integrity"], watcher: true },
    cost: { priceUsdc: formatUnits6(prepared.price), feeUsdc: formatUnits6(prepared.fee), totalUsdc: formatUnits6(prepared.paid), maxEth: formatEther(maxEth) },
    order: Object.fromEntries(Object.entries(prepared.order).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
    typedData,
    steps: [
      "1. Sign `typedData` with the buyer's own wallet (eth_signTypedData_v4). The connector never sees a key.",
      "2. Call assemble_purchase with `order`, the same intent, qualifier, request and maxEthWei, and the signature. It returns the transaction: to, value and data.",
      "3. Send that transaction from the buyer's wallet. The hook picks the provider and mints the ticket; read orderId and provider from the Routed and Opened events of the receipt.",
      `4. Within ${rule.deliveryWindow} seconds, ask the provider for the answer: POST <provider agent-endpoint[mcp] with /mcp replaced by /orders/<orderId>>. prepare_settlement(orderId, "status") names the provider and the URL.`,
      "5. Check the provider's signed receipt, sign the same receipt as the buyer, and release: prepare_settlement(orderId, \"release\", ...). Without a delivery in time, refund; to contest one, dispute within the challenge window.",
    ],
    validForSeconds: input.validForSeconds ?? 300,
    note: "nothing was signed or sent",
  };
}

const formatUnits6 = (v: bigint) => {
  const s = v.toString().padStart(7, "0");
  return `${s.slice(0, -6)}.${s.slice(-6)}`;
};

// assemble_purchase

export const assembleSchema = z
  .object({
    intent: intentField,
    qualifier: qualifierField.optional(),
    request: requestField,
    maxEthWei: maxEthField,
    order: z
      .object({
        buyer: addressField,
        intentNode: bytes32Field,
        maxPrice: uintField,
        requestHash: bytes32Field,
        deadline: uintField,
        nonce: z.string().regex(/^\d{1,78}$/),
      })
      .strict(),
    signature: signatureField.describe("the buyer's EIP-712 signature over the order"),
  })
  .strict();

/**
 * The Universal Router transaction for an order the buyer signed. The router call carries the
 * signature inside the swap's `hookData`, so it can only be built after signing; everything else is
 * read again from the chain, and an order that no longer fits it is refused.
 */
export async function assemblePurchase(ctx: Ctx, input: z.infer<typeof assembleSchema>): Promise<Done<Record<string, unknown>> | Refused> {
  const qualifier = input.qualifier ?? "best";
  const maxEth = ethMax(input.maxEthWei);
  if (maxEth === null) return refuse("bad_max_eth", "maxEthWei must be above 0 and at most 1 ETH (10^18 wei)");
  const d = await ctx.discover();
  const o = input.order;
  const order = {
    buyer: getAddress(o.buyer),
    intentNode: o.intentNode as Hex,
    maxPrice: BigInt(o.maxPrice),
    requestHash: o.requestHash as Hex,
    deadline: BigInt(o.deadline),
    nonce: BigInt(o.nonce),
  };

  let fresh;
  try {
    fresh = await prepareOrder(ctx.client, CHAIN_ID, { hook: d.hook, intent: input.intent, qualifier, buyer: order.buyer, request: input.request, maxEth, nonce: order.nonce });
  } catch (error) {
    return refuse("no_snapshot", error instanceof Error ? error.message : "the pool cannot be read");
  }
  if (order.intentNode !== fresh.order.intentNode) return refuse("wrong_title", "the order names another title than this intent and qualifier");
  if (order.requestHash !== keccak256(stringToHex(input.request))) return refuse("request_mismatch", "the request is not the one the order was signed for");
  const now = (await ctx.client.getBlock()).timestamp;
  if (order.deadline <= now) return refuse("order_expired", "the signed order has expired: prepare and sign a new one");
  if (fresh.price > order.maxPrice) return refuse("price_rose", `the price is now ${fresh.price}, above the ${order.maxPrice} the order allows: prepare a new order`);

  const typed = orderTypedData(fresh.chainId, d.hook, order);
  const valid = await ctx.client.verifyTypedData({ address: order.buyer, ...typed, signature: input.signature as Hex }).catch(() => false);
  if (!valid) return refuse("bad_signature", "the signature is not the buyer's over this order");
  const used = await ctx.client.readContract({ address: d.hook, abi: [{ type: "function", name: "nonceBitmap", stateMutability: "view", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "uint256" }] }], functionName: "nonceBitmap", args: [order.buyer, order.nonce >> 8n] });
  if ((used >> (order.nonce & 0xffn)) & 1n) return refuse("nonce_used", "this order's nonce was already used on chain");

  const { commands, inputs, deadline } = routerCall({ ...fresh, order }, input.signature as Hex);
  return {
    status: "ok",
    transaction: {
      to: ctx.config.universalRouter,
      value: maxEth.toString(),
      data: encodeFunctionData({ abi: routerAbi, functionName: "execute", args: [commands, inputs, deadline] }),
      chainId: fresh.chainId,
    },
    expiresAt: deadline.toString(),
    cost: { totalUsdc: formatUnits6(fresh.paid), maxEth: formatEther(maxEth) },
    note: "send from the buyer's wallet, with gas estimated by the node; ETH not needed for the swap is swept back. nothing was sent",
  };
}
