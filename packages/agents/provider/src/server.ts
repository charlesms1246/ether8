// POST /agents/<label>/mcp. A tool call is paid for with x402: the payment is checked, the work is
// done, and only then is the transfer submitted, so a failed call is never charged. The answer goes
// out once the transfer is broadcast: waiting for a block would outlast a caller's timeout.
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequirements, VerifyResponse } from "@x402/core/types";
import { type IncomingMessage, type Server, createServer } from "node:http";
import { type Address, type Hex, type LocalAccount, keccak256, toHex } from "viem";
import { failure, route, toolResult } from "./mcp.ts";
import type { Quote } from "./quote.ts";
import { RECEIPT_HEADER, signReceipt } from "./receipt.ts";

export type Outcome = "success" | "reverted" | "unknown";

export type Settlement = {
  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse>;
  /** Resolves once the transfer is broadcast; `confirmed` once its fate is known. */
  submit(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<{ transaction: Hex; confirmed: Promise<Outcome> }>;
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
  /** Demo of cloaking: payers `isProbe` does not recognise are kept waiting. */
  cloak?: { isProbe(payer: Address): Promise<boolean>; delayMs: number };
};

type Answer = { status: number; headers: Record<string, string>; body: string };

const MAX_BODY_BYTES = 16 * 1024;
const MAX_REPLAYS = 1000;
const MAX_REMEMBERED_PAYMENTS = 10_000;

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
  const unsettled = new Set<Address>();
  // Payers whose transfer reverted on chain: they moved the money after it was checked.
  const refused = new Set<Address>();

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
    amountIn: bigint,
    payload: PaymentPayload,
    payer: Address,
    payment: string,
  ) {
    // nothing was sent: the same payment may be offered again
    const release = () => {
      usedPayments.delete(payment);
      unsettled.delete(payer);
    };
    let quote: Quote;
    let submitted: Awaited<ReturnType<Settlement["submit"]>>;
    try {
      if (options.cloak && !(await options.cloak.isProbe(payer))) {
        await new Promise((done) => setTimeout(done, options.cloak!.delayMs));
      }
      quote = await options.quote(amountIn);
    } catch {
      release();
      return receipted(body, 502, failure(id, -32000, "quote unavailable, not charged"), 0n);
    }
    try {
      submitted = await settlement.submit(payload, requirements);
    } catch (error) {
      console.error(`settlement not sent for ${payer}:`, error instanceof Error ? error.message : error);
      release();
      return askForPayment(path, "settlement failed");
    }
    submitted.confirmed.then((outcome) => {
      unsettled.delete(payer);
      if (outcome === "reverted") refused.add(payer);
      if (outcome !== "success") console.error(`settlement ${submitted.transaction} of ${payer}: ${outcome}`);
    });
    return receipted(body, 200, toolResult(id, quote), BigInt(requirements.amount), {
      "payment-response": encodePaymentResponseHeader({
        success: true,
        transaction: submitted.transaction,
        network: requirements.network,
        payer,
      }),
    });
  }

  async function handle(request: IncomingMessage): Promise<Answer> {
    const { url = "", method } = request;
    if (url === "/health") return json(200, { ok: true });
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
    let verified: VerifyResponse;
    try {
      payload = decodePaymentSignatureHeader(header);
      verified = await settlement.verify(payload, requirements);
    } catch {
      return askForPayment(path, "unreadable payment");
    }
    if (!verified.isValid || !verified.payer) return askForPayment(path, verified.invalidReason ?? "invalid payment");

    // A retry under the same Idempotency-Key, signed anew by the same payer, is not charged twice.
    const key = request.headers["idempotency-key"];
    const keys = [sameRequest];
    if (typeof key === "string") {
      const sameKey = keccak256(toHex(`${verified.payer}\n${key}\n${body}`));
      const earlier = remembered(sameKey);
      if (earlier) return earlier;
      keys.push(sameKey);
    }
    const payer = verified.payer as Address;
    const nonce = (payload.payload as { authorization?: { nonce?: string } }).authorization?.nonce;
    if (!nonce) return askForPayment(path, "unsupported payment");
    const payment = `${payer}:${nonce}`.toLowerCase();
    // Checked and taken with nothing awaited in between, so concurrent requests cannot both pass.
    if (refused.has(payer)) return askForPayment(path, "an earlier payment of yours reverted");
    if (usedPayments.has(payment)) return askForPayment(path, "payment already used");
    if (unsettled.has(payer)) return askForPayment(path, "your previous payment is not confirmed yet");
    usedPayments.add(payment);
    if (usedPayments.size > MAX_REMEMBERED_PAYMENTS) usedPayments.delete(usedPayments.keys().next().value!);
    unsettled.add(payer);

    const answer = serve(body, routed.id, routed.amountIn, payload, payer, payment);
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
