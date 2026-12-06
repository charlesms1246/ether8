// A probe is a real paid call, made the way a buyer makes one, from an account used once.
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { type Address, type LocalAccount } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import type { Sample } from "./measure.ts";

// Keys under the agent mnemonic. Each role has its own HD account, so none is ever shared:
//
//   role           path                              address index
//   providers      m/44'/60'/0'/0/<i>                1 = alpha, 2 = beta (0 unnamed)
//   probers        m/44'/60'/1'/0/<slot>             one per prober
//   funding pool   m/44'/60'/2'/0/0                  never a registered prober's own key
//   probe payers   m/44'/60'/<100 + slot>'/0/<n>     n = epoch * MAX_CALLS_PER_EPOCH + call
//   relayer        m/44'/60'/4'/0/0                  sends the local order watcher's transactions
export const PROVIDER_ACCOUNT = 0;
export const PROBER_ACCOUNT = 1;
export const POOL_ACCOUNT = 2;
export const RELAYER_ACCOUNT = 4;
export const PAYER_ACCOUNT_BASE = 100;
export const MAX_CALLS_PER_EPOCH = 128;

/** A payer never reused: one per prober slot, epoch and call. */
export function payer(mnemonic: string, slot: number, epoch: bigint, call: number): LocalAccount {
  if (call >= MAX_CALLS_PER_EPOCH) throw new Error("too many probe calls in one epoch");
  return mnemonicToAccount(mnemonic, {
    accountIndex: PAYER_ACCOUNT_BASE + slot,
    addressIndex: Number(epoch) * MAX_CALLS_PER_EPOCH + call,
  });
}

// Hard limits on funding, in USDC base units.
export const MAX_FUND_PER_PAYER = 100_000n;
export const MAX_FUND_PER_RUN = 5_000_000n;

/** The payers to fund for `epochs` epochs from `first`, in random order. */
export function fundingPlan(
  mnemonic: string,
  slot: number,
  first: bigint,
  epochs: number,
  payersPerEpoch: number,
  amount: bigint,
  random: (below: number) => number,
): Address[] {
  if (!(epochs >= 1 && payersPerEpoch >= 1)) throw new Error("nothing to fund");
  if (amount <= 0n || amount > MAX_FUND_PER_PAYER) throw new Error("amount per payer out of range");
  if (amount * BigInt(epochs * payersPerEpoch) > MAX_FUND_PER_RUN) throw new Error("more than one run may send");
  const payers = Array.from({ length: epochs }, (_, e) =>
    Array.from({ length: payersPerEpoch }, (_, call) => payer(mnemonic, slot, first + BigInt(e), call).address),
  ).flat();
  // so that the order of the transfers says nothing about the order of the probes
  for (let i = payers.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [payers[i], payers[j]] = [payers[j], payers[i]];
  }
  return payers;
}

export type Funds = {
  /** Resolves once the pool has no transaction on its way. */
  idle(): Promise<void>;
  balance(of: Address): Promise<bigint>;
  transfer(to: Address): Promise<unknown>;
};

/**
 * Send `amount` to each payer that holds less. A send that fails may still be mined, so it is never
 * repeated here: the balance is read again once the pool is idle, and so a rerun cannot pay twice.
 */
export async function topUp(payers: readonly Address[], amount: bigint, funds: Funds, batchSize: number) {
  const lacking = async (of: readonly Address[]) => {
    const balances = await Promise.all(of.map((payer) => funds.balance(payer)));
    return of.filter((_, i) => balances[i] < amount);
  };
  await funds.idle();
  let sent = 0;
  const failed: Address[] = [];
  let error: unknown;
  for (let i = 0; i < payers.length; i += batchSize) {
    const batch = await lacking(payers.slice(i, i + batchSize));
    const results = await Promise.allSettled(batch.map((to) => funds.transfer(to)));
    sent += batch.length;
    results.forEach((result, j) => {
      if (result.status === "fulfilled") return;
      failed.push(batch[j]);
      error ??= result.reason;
    });
  }
  if (failed.length === 0) return { sent, unfunded: [] as Address[] };
  await funds.idle();
  return { sent, unfunded: await lacking(failed), error };
}

/**
 * What `payer` holds, after paying `amount` to it from the pool if it held less. A prober that
 * misses a commit is benched, and a ranking with too few reveals is empty, so a payer left
 * unfunded by a slow funding pass is paid for here, and the probe made. The whole of it fits in one
 * `budgetMs`, which a probe started late in a round can afford: the transfer is not waited for, its
 * effect on the balance is, and the answer is the balance when the time is up. A failure to pay is
 * not an error: the balance then says it, and the probe is skipped.
 */
export async function funded(payer: Address, amount: bigint, funds: Funds, budgetMs = 10_000, pollMs = 1_000): Promise<bigint> {
  const held = (): Promise<bigint> => funds.balance(payer).catch(() => 0n);
  const before = await held();
  if (before >= amount) return before;
  const deadline = Date.now() + budgetMs;
  // left to finish, or fail, on its own: the pool's queue is not this probe's to cancel
  void topUp([payer], amount, funds, 1).catch(() => {});
  for (;;) {
    const now = await held();
    if (now >= amount || Date.now() + pollMs > deadline) return now;
    await new Promise((done) => setTimeout(done, pollMs));
  }
}

export type PayLimits = {
  /** CAIP-2 chain of the payment, e.g. eip155:11155111. */
  network: `eip155:${number}`;
  asset: Address;
  /** Highest amount a probe pays, in the asset's base units. */
  maxPrice: bigint;
  timeoutMs: number;
};

const MAX_BODY_BYTES = 64 * 1024;

async function readText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("response too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** POST `request`, paying through x402 if asked. Any failure is an unavailable sample. */
export async function paidCall(
  url: string,
  request: unknown,
  account: LocalAccount,
  limits: PayLimits,
): Promise<Sample> {
  // The provider names the price, so refuse anything above the limit or in another asset.
  const client = new x402Client()
    .register(limits.network, new ExactEvmScheme(account))
    // The client's own spend controls refuse assets it does not know unless they are listed.
    .setSpendControls({
      allowedAssets: [
        { network: limits.network, asset: limits.asset, maxAmountPerPayment: String(limits.maxPrice) },
      ],
    })
    // Its defaults would still let another known stablecoin through, so pin the asset too.
    .registerPolicy((_version, offers) =>
      offers.filter(
        (o) => o.asset.toLowerCase() === limits.asset.toLowerCase() && BigInt(o.amount) <= limits.maxPrice,
      ),
    );
  // The time of every request and its answer, the offer's and the paid one's, as a buyer waits for
  // both. What this side does between them, signing included, is not the provider's.
  let spent = 0;
  const timed = async <T>(work: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    try {
      return await work();
    } finally {
      spent += performance.now() - start;
    }
  };
  const send: typeof fetch = (input, init) =>
    timed(async () => {
      const response = await fetch(input, init);
      if (response.status !== 402) return response;
      // the offer's body is part of its leg, and a provider could be slow in sending it
      return new Response(await readText(response), response);
    });
  try {
    const response = await wrapFetchWithPayment(send, client)(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
      redirect: "error",
      signal: AbortSignal.timeout(limits.timeoutMs),
    });
    if (!response.ok) return { ok: false, latencyMs: spent };
    const body: unknown = await timed(async () => JSON.parse(await readText(response)));
    return { ok: true, latencyMs: spent, body };
  } catch {
    return { ok: false, latencyMs: spent };
  }
}
