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
  type Transport,
  createWalletClient,
  parseAbi,
  parseAbiItem,
  parseSignature,
} from "viem";
import { createSender } from "../../src/sender.ts";
import type { Outcome, Settlement } from "./server.ts";

const RECEIPT_TIMEOUT_MS = 60_000;

const token = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);

export function selfSettlement(
  client: PublicClient,
  transport: Transport,
  chain: Chain,
  account: LocalAccount,
): Settlement {
  const wallet = createWalletClient({ account, chain, transport });
  const queue = createSender(() => client.getTransactionCount({ address: account.address, blockTag: "pending" }));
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
    verify: (payload, requirements) => verifier.verify(payload, requirements),

    async submit(payload, requirements) {
      const { authorization: a, signature } = payload.payload as {
        authorization: Record<"from" | "to" | "value" | "validAfter" | "validBefore" | "nonce", Hex>;
        signature: Hex;
      };
      const { r, s, yParity } = parseSignature(signature);
      const call = {
        account,
        address: requirements.asset as Address,
        abi: token,
        functionName: "transferWithAuthorization",
        args: [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, 27 + yParity, r, s],
      } as const;
      await client.simulateContract(call);
      // Sepolia can need far more than a bare estimate: take the node's figure and add half.
      const gas = ((await client.estimateContractGas(call)) * 3n) / 2n;

      let status: "success" | "reverted" | undefined;
      let sent!: (hash: Hex) => void;
      const broadcast = new Promise<Hex>((resolve) => (sent = resolve));
      const mined = queue(
        async (nonce) => {
          const hash = await wallet.writeContract({ ...call, gas, nonce });
          sent(hash);
          return hash;
        },
        async (hash) => {
          const receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
          status = receipt.status;
          return receipt;
        },
      );
      const confirmed: Promise<Outcome> = mined.then(
        () => "success",
        (error) => {
          console.error(error instanceof Error ? error.message : error);
          return status === "reverted" ? "reverted" : "unknown";
        },
      );
      // A broadcast that fails never resolves `broadcast`; `mined` rejects instead.
      const transaction = await Promise.race([broadcast, mined]);
      return { transaction, confirmed };
    },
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
