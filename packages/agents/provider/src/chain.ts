// Settlement without a facilitator service: the x402 library checks the payment, and the provider
// submits the EIP-3009 transfer itself.
import { x402Facilitator } from "@x402/core/facilitator";
import { toFacilitatorEvmSigner } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/facilitator";
import {
  type Address,
  type Chain,
  type Hex,
  type LocalAccount,
  type PublicClient,
  TransactionReceiptNotFoundError,
  encodeFunctionData,
  parseAbi,
  parseAbiItem,
  parseSignature,
} from "viem";
import { createNonceQueue } from "../../src/sender.ts";
import type { Settlement } from "./server.ts";

// A transfer is signed with this limit, not estimated, to save a round trip. Sepolia's own estimates
// are 186k to a recipient that holds the token and 288k to one that does not.
export const TRANSFER_GAS = 450_000n;
const FEES_TTL_MS = 60_000;

const token = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);

/** Transactions from the provider's account: one queue of nonces, signed here, sent in one call. */
export function broadcaster(client: PublicClient, chain: Chain, account: LocalAccount) {
  // nothing else sends from a provider's account
  const queue = createNonceQueue(() => client.getTransactionCount({ address: account.address, blockTag: "pending" }), {
    remember: true,
  });

  let fees: { at: number; value: Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> } | undefined;
  /** Fees of the last minute, with room for the base fee to rise meanwhile. */
  function currentFees() {
    if (fees && Date.now() - fees.at < FEES_TTL_MS) return fees.value;
    const value = client.estimateFeesPerGas().then((f) => ({
      maxFeePerGas: f.maxFeePerGas * 2n,
      maxPriorityFeePerGas: f.maxPriorityFeePerGas,
    }));
    fees = { at: Date.now(), value };
    value.catch(() => (fees = undefined));
    return value;
  }

  return {
    /** Ask for fees ahead of a send that is coming. */
    prepare() {
      currentFees().catch(() => {});
    },
    /** Resolves with the hash once broadcast. */
    async send(to: Address, data: Hex, gas: bigint): Promise<Hex> {
      const fee = await currentFees();
      return queue.send(async (nonce) =>
        client.sendRawTransaction({
          serializedTransaction: await account.signTransaction({
            type: "eip1559",
            chainId: chain.id,
            to,
            data,
            nonce,
            gas,
            ...fee,
          }),
        }),
      );
    },
    /** A transaction was given up as dropped. */
    lost: () => queue.reset(),
  };
}

export type Broadcaster = ReturnType<typeof broadcaster>;

export function selfSettlement(
  client: PublicClient,
  chain: Chain,
  account: LocalAccount,
  transactions: Broadcaster = broadcaster(client, chain, account),
): Settlement {
  // The library only verifies here, so it is given nothing that can send.
  const unsupported = () => Promise.reject(new Error("unsupported"));
  const reader = toFacilitatorEvmSigner({
    address: account.address,
    readContract: (args) => client.readContract(args as never),
    verifyTypedData: (args) => client.verifyTypedData(args as never),
    getCode: (args) => client.getCode(args),
    waitForTransactionReceipt: unsupported,
    writeContract: unsupported,
    sendTransaction: unsupported,
  });
  const verifier = new x402Facilitator().register(`eip155:${chain.id}` as const, new ExactEvmScheme(reader));

  return {
    verify(payload, requirements) {
      // asked alongside, so that a submit need not wait for them
      transactions.prepare();
      return verifier.verify(payload, requirements);
    },

    async submit(payload, requirements) {
      const { authorization: a, signature } = payload.payload as {
        authorization: Record<"from" | "to" | "value" | "validAfter" | "validBefore" | "nonce", Hex>;
        signature: Hex;
      };
      const { r, s, yParity } = parseSignature(signature);
      const data = encodeFunctionData({
        abi: token,
        functionName: "transferWithAuthorization",
        args: [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, 27 + yParity, r, s],
      });
      // `verify` has just simulated this transfer
      return transactions.send(requirements.asset as Address, data, TRANSFER_GAS);
    },

    // one look, never a wait: nothing here may run on after a reply
    async outcome(hash) {
      try {
        return (await client.getTransactionReceipt({ hash })).status;
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return "pending";
        throw error;
      }
    },

    lost: transactions.lost,
  };
}

const transfer = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
// How far back the cloaking demo looks for a payer's funding.
const FUNDING_LOOKBACK_BLOCKS = 5000n;

/** The funding heuristic: was this payer funded by the probe pool? */
export function fundedBy(client: PublicClient, usdc: Address, pool: Address) {
  return async (payer: Address) => {
    const latest = await client.getBlockNumber();
    const logs = await client.getLogs({
      address: usdc,
      event: transfer,
      args: { from: pool, to: payer },
      fromBlock: latest > FUNDING_LOOKBACK_BLOCKS ? latest - FUNDING_LOOKBACK_BLOCKS : 0n,
      toBlock: latest,
    });
    return logs.length > 0;
  };
}
