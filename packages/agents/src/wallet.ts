// A mnemonic or key account that sends contract calls through one nonce queue.
import {
  type Abi,
  type Account,
  type Address,
  type Chain,
  type PublicClient,
  type Transport,
  createWalletClient,
} from "viem";
import { createSender } from "./sender.ts";

// Short enough that a stuck transaction still leaves time to send again within a window.
const RECEIPT_TIMEOUT_MS = 24_000;

export type Call = {
  address: Address;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
  value?: bigint;
};

export function contractSender(client: PublicClient, transport: Transport, chain: Chain, account: Account) {
  const wallet = createWalletClient({ account, chain, transport });
  const queue = createSender(() => client.getTransactionCount({ address: account.address, blockTag: "pending" }));
  return async (call: Call) => {
    const { request } = await client.simulateContract({ account, ...call });
    // Sepolia can need far more than a bare estimate: take the node's figure and add half.
    const gas = ((await client.estimateContractGas({ account, ...call })) * 3n) / 2n;
    return queue(
      (nonce) => wallet.writeContract({ ...request, gas, nonce }),
      (hash) => client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS }),
    );
  };
}
