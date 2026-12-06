// POST /agents/<label>/mcp. A tool call is paid for with x402: the payment is checked, the work is
// done, and only then is the transfer submitted, so a failed call is never charged. The answer goes
// out once the transfer is broadcast: waiting for a block would outlast a caller's timeout. Nothing
// runs after a reply, so the service can be billed by the request: what became of a transfer is
// looked up when a later paid request arrives.
// What it remembers is in memory, so one instance must serve every request: deploy with at most one.
// POST /agents/<label>/orders/<orderId> serves an order paid through RouteHook (`deliver.ts`).
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequirements, VerifyResponse } from "@x402/core/types";
import { type IncomingMessage, type Server, createServer } from "node:http";
import { type Address, type Hex, type LocalAccount, getAddress, isAddress, keccak256, toHex } from "viem";
import type { Delivery } from "./deliver.ts";
import { failure, route, toolResult } from "./mcp.ts";
import type { Quote } from "./quote.ts";
import { RECEIPT_HEADER, signReceipt } from "./receipt.ts";

export type Outcome = "success" | "reverted" | "pending";

export type Settlement = {
  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse>;
  /** Resolves with the transaction once the transfer is broadcast. */
  submit(payload: PaymentPayload, requirements: PaymentRequirements): Promise<Hex>;
  /** What has become of a broadcast transfer, without waiting. */
  outcome(transaction: Hex): Promise<Outcome>;
  /** A transfer was given up as dropped. */
  lost(): void;
};

export type Options = {
  label: string;
  account: LocalAccount;
  chainId: number;
  /** What one tool call costs; `payTo` is this provider. */
  requirements: PaymentRequirements;
  settlement: Settlement;
  quote(amountIn: bigint): Promise<Quote>;
  /** How long a repeated request gets the same answer, in milliseconds. */
  replayMs: number;
  /** How long a transfer may go without a receipt before it is given up as dropped. */
  dropMs: number;
  /** Serves an order routed to this provider; absent while there is no hook. */
  deliver?: (orderId: Hex) => Promise<Delivery>;
  /** The operator's calls from this provider's account; absent while there is no operator. */
  admin?: (body: string) => Promise<{ status: number; body: unknown }>;
  /** Demo of cloaking: payers `isProbe` does not recognise are kept waiting. */
  cloak?: { isProbe(payer: Address): Promise<boolean>; delayMs: number };
};

type Answer = { status: number; headers: Record<string, string>; body: string };

const MAX_BODY_BYTES = 16 * 1024;
const MAX_REPLAYS = 1000;
const MAX_REMEMBERED_PAYMENTS = 10_000;
// Receipts looked up by one request: its own payer's first, then the oldest.
const CHECKS_PER_REQUEST = 3;
// Order requests served at once; the rest are told to come back.
const MAX_ORDER_REQUESTS = 16;

async function readBody(request: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const json = (status: number, value: unknown, headers: Record<string, string> = {}): Answer => ({
  status,
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(value),
});

export function providerServer(options: Options): Server {
  const { account, chainId, requirements, settlement } = options;
  const path = `/agents/${options.label}/mcp`;
  const adminPath = `/agents/${options.label}/admin`;
  const orderPath = new RegExp(`^/agents/${options.label}/orders/(0x[0-9a-f]{64})$`);
  // Answers to paid requests, so that a retry is neither served differently nor charged again.
  const replays = new Map<string, { expires: number; answer: Promise<Answer> }>();

  const remembered = (key: string) => {
    const entry = replays.get(key);
    if (entry && entry.expires > Date.now()) return entry.answer;
    replays.delete(key);
  };
  const remember = (keys: string[], answer: Promise<Answer>) => {
    for (const key of keys) replays.set(key, { expires: Date.now() + options.replayMs, answer });
    while (replays.size > MAX_REPLAYS) replays.delete(replays.keys().next().value!);
    // Only a served call is worth repeating: a failure may be tried again.
    answer.then(
      (a) => a.status !== 200 && keys.forEach((key) => replays.delete(key)),
      () => keys.forEach((key) => replays.delete(key)),
    );
  };

  // Every broadcast costs this provider gas, so each is reserved before it is made: a payment is
  // submitted at most once, and a payer has at most one unconfirmed payment at a time.
  const usedPayments = new Set<string>();
  // Oldest first. `null` while the transfer is reserved and not yet broadcast.
  const unsettled = new Map<Address, { transaction: Hex; since: number } | null>();
  // Payers whose transfer reverted on chain: they moved the money after it was checked.
  const refused = new Set<Address>();
  // When each payer's last transfer was cleared, counted in clearings: a balance read before then
  // may not show it.
  const cleared = new Map<Address, number>();
  let clearings = 0;

  /** Look once for a payer's transfer, and free the payer if its fate is known. */
  async function check(payer: Address) {
    const sent = unsettled.get(payer);
    if (!sent) return;
    let outcome: Outcome;
    try {
      outcome = await settlement.outcome(sent.transaction);
    } catch (error) {
      // an unanswered question says nothing about the transfer
      console.error(`receipt of ${sent.transaction}:`, error instanceof Error ? error.message : error);
      return;
    }
    // another request may have settled it meanwhile
    if (unsettled.get(payer) !== sent) return;
    const dropped = outcome === "pending" && Date.now() - sent.since >= options.dropMs;
    if (outcome === "pending" && !dropped) return;
    unsettled.delete(payer);
    cleared.set(payer, ++clearings);
    if (cleared.size > MAX_REMEMBERED_PAYMENTS) cleared.delete(cleared.keys().next().value!);
    if (dropped) settlement.lost();
    if (outcome === "reverted") refused.add(payer);
    if (outcome !== "success") console.error(`settlement ${sent.transaction} of ${payer}: ${dropped ? "dropped" : outcome}`);
  }

  /** A bounded share of the outstanding receipts, so that no request pays for all of them. */
  async function settle(payer: Address | undefined) {
    const due = payer && unsettled.get(payer) ? [payer] : [];
    for (const [other, sent] of unsettled) {
      if (due.length >= CHECKS_PER_REQUEST) break;
      if (sent && other !== payer) due.push(other);
    }
    await Promise.all(due.map(check));
  }

  const askForPayment = (url: string, error?: string): Answer => ({
    ...json(402, {}),
    headers: {
      "content-type": "application/json",
      "payment-required": encodePaymentRequiredHeader({
        x402Version: 2,
        error,
        resource: { url },
        accepts: [requirements],
      }),
    },
  });

  /** A reply with the provider's receipt over the exact request and response. */
  const receipted = async (request: string, status: number, reply: unknown, price: bigint, headers = {}) => {
    const answer = json(status, reply, headers);
    answer.headers[RECEIPT_HEADER] = await signReceipt(account, chainId, request, answer.body, price, status);
    return answer;
  };

  /** Serve a verified payment whose `payment` key and payer are already reserved. */
  async function serve(
    body: string,
    id: string | number | null,
    quoting: Promise<Quote | null>,
    payload: PaymentPayload,
    payer: Address,
    payment: string,
  ) {
    // nothing was sent: the same payment may be offered again
    const release = () => {
      usedPayments.delete(payment);
      unsettled.delete(payer);
    };
    const unavailable = () => {
      release();
      return receipted(body, 502, failure(id, -32000, "quote unavailable, not charged"), 0n);
    };
    try {
      if (options.cloak && !(await options.cloak.isProbe(payer))) {
        await new Promise((done) => setTimeout(done, options.cloak!.delayMs));
      }
    } catch {
      return unavailable();
    }
    const quote = await quoting;
    if (!quote) return unavailable();
    let transaction: Hex;
    try {
      transaction = await settlement.submit(payload, requirements);
    } catch (error) {
      console.error(`settlement not sent for ${payer}:`, error instanceof Error ? error.message : error);
      release();
      return askForPayment(path, "settlement failed");
    }
    unsettled.set(payer, { transaction, since: Date.now() });
    return receipted(body, 200, toolResult(id, quote), BigInt(requirements.amount), {
      "payment-response": encodePaymentResponseHeader({
        success: true,
        transaction,
        network: requirements.network,
        payer,
      }),
    });
  }

  /** Already paid for on chain, so nothing is asked: the order says who it is for and what. */
  let ordersInFlight = 0;
  async function order(orderId: Hex): Promise<Answer> {
    if (ordersInFlight >= MAX_ORDER_REQUESTS) return json(429, { error: "busy, try again" }, { "retry-after": "5" });
    let delivery: Delivery;
    ordersInFlight++;
    try {
      delivery = await options.deliver!(orderId);
    } catch (error) {
      console.error(`order ${orderId}:`, error instanceof Error ? error.message : error);
      return json(502, { error: "could not serve the order, try again" });
    } finally {
      ordersInFlight--;
    }
    if (delivery.kind === "unknown") return json(404, { error: "no such order here" });
    if (delivery.kind === "early") return json(425, { error: "too early, try again" }, { "retry-after": "12" });
    if (delivery.kind === "closed") return json(409, { error: delivery.reason });
    const { kind, ...served } = delivery;
    return json(200, served);
  }

  async function handle(request: IncomingMessage): Promise<Answer> {
    const { url = "", method } = request;
    if (url === "/health") return json(200, { ok: true });
    const asked = options.deliver && orderPath.exec(url);
    if (asked) return method === "POST" ? order(asked[1] as Hex) : json(405, {}, { allow: "POST" });
    if (options.admin && url === adminPath) {
      if (method !== "POST") return json(405, {}, { allow: "POST" });
      const body = await readBody(request);
      if (body === null) return json(413, {});
      const result = await options.admin(body);
      return json(result.status, result.body);
    }
    if (url !== path) return json(404, {});
    if (method !== "POST") return json(405, {}, { allow: "POST" });
    const body = await readBody(request);
    if (body === null) return json(413, {});
    let message: unknown;
    try {
      message = JSON.parse(body);
    } catch {
      return json(400, failure(null, -32700, "parse error"));
    }
    const routed = route(message, `ether8-${options.label}`);
    if (routed.kind === "none") return { status: 202, headers: {}, body: "" };
    if (routed.kind === "free") return json(200, routed.reply);

    const header = request.headers["payment-signature"];
    if (typeof header !== "string") return askForPayment(path);
    // The very same paid request again: the nonce is spent, so answer from memory.
    const sameRequest = keccak256(toHex(`${header}\n${body}`));
    const repeat = remembered(sameRequest);
    if (repeat) return repeat;

    let payload: PaymentPayload;
    try {
      payload = decodePaymentSignatureHeader(header);
    } catch {
      return askForPayment(path, "unreadable payment");
    }
    // Everything that is read is read at once: a probe times the whole call. Nothing is sent before
    // the payment is verified, and who it claims to be from only picks which receipt is looked up.
    // One spelling per address, or a payer could pass as two.
    const from = (payload.payload as { authorization?: { from?: string } }).authorization?.from;
    const claimed = from && isAddress(from, { strict: false }) ? getAddress(from) : undefined;
    const quoting = options.quote(routed.amountIn).catch((error) => {
      console.error("quote:", error instanceof Error ? error.message : error);
      return null;
    });
    const looking = settle(claimed);
    // A payer with a transfer outstanding waits to learn of it, so that its balance is read after.
    if (claimed && unsettled.get(claimed)) await looking;
    const before = clearings;
    let verified: VerifyResponse;
    try {
      [verified] = await Promise.all([settlement.verify(payload, requirements), looking]);
    } catch {
      return askForPayment(path, "unreadable payment");
    }
    if (!verified.isValid || !verified.payer) return askForPayment(path, verified.invalidReason ?? "invalid payment");

    const payer = getAddress(verified.payer);
    const nonce = (payload.payload as { authorization?: { nonce?: string } }).authorization?.nonce;
    if (!nonce) return askForPayment(path, "unsupported payment");
    const payment = `${payer}:${nonce}`.toLowerCase();

    // From here to the reservation nothing is awaited, so concurrent requests cannot both pass.
    // A retry under the same Idempotency-Key, signed anew by the same payer, is not charged twice.
    const key = request.headers["idempotency-key"];
    const keys = [sameRequest];
    if (typeof key === "string") keys.push(keccak256(toHex(`${payer}\n${key}\n${body}`)));
    for (const known of keys) {
      const earlier = remembered(known);
      if (earlier) return earlier;
    }
    if (refused.has(payer)) return askForPayment(path, "an earlier payment of yours reverted");
    if (usedPayments.has(payment)) return askForPayment(path, "payment already used");
    if (unsettled.has(payer)) return askForPayment(path, "your previous payment is not confirmed yet");
    // cleared while this payment was being verified
    if ((cleared.get(payer) ?? 0) > before) return askForPayment(path, "your balance has just changed, try again");
    usedPayments.add(payment);
    if (usedPayments.size > MAX_REMEMBERED_PAYMENTS) usedPayments.delete(usedPayments.keys().next().value!);
    unsettled.set(payer, null);

    const answer = serve(body, routed.id, quoting, payload, payer, payment);
    remember(keys, answer);
    return answer;
  }

  return createServer(async (request, response) => {
    let answer: Answer;
    try {
      answer = await handle(request);
    } catch (error) {
      console.error(error);
      answer = json(500, {});
    }
    response.writeHead(answer.status, answer.headers);
    response.end(answer.body);
  });
}
