// AccountChain backed by an RPC client. Uses raw eth_call so an OffchainLookup revert is
// never followed (no CCIP-Read): a reverting wallet must count as reverted, not as a gateway answer.
import { type Address, type Hex, type PublicClient, RpcRequestError, encodeFunctionData } from "viem";
import { type AccountChain, type CallResult, ERC1271_MAGIC } from "./verify.ts";

const ABI = [
  {
    type: "function",
    name: "isValidSignature",
    stateMutability: "view",
    inputs: [{ type: "bytes32" }, { type: "bytes" }],
    outputs: [{ type: "bytes4" }],
  },
] as const;

const MAGIC_WORD = ERC1271_MAGIC + "0".repeat(56);

// Messages nodes use for a call that failed inside the EVM (geth, reth, anvil, public RPCs).
const EXECUTION_FAILURE = /execution reverted|EVM error|out of gas|invalid opcode|invalid jump|stack (under|over)flow/i;

/**
 * True only when the node reports that the call itself failed in the EVM (revert, invalid opcode,
 * out of gas...). Transport errors, rate limits and node faults return false and are rethrown.
 */
function isExecutionError(e: unknown): boolean {
  for (let cur = e; cur instanceof Error; cur = cur.cause) {
    if (cur instanceof RpcRequestError) {
      return cur.code === 3 || EXECUTION_FAILURE.test(cur.details ?? "");
    }
  }
  return false;
}

export async function rpcAccountChain(client: PublicClient): Promise<AccountChain> {
  const chainId = BigInt(await client.request({ method: "eth_chainId" }));
  return {
    chainId,
    async hasCode(account: Address) {
      const code = await client.request({ method: "eth_getCode", params: [account, "latest"] });
      return code !== "0x";
    },
    async isValidSignature(account: Address, hash: Hex, signature: Hex): Promise<CallResult> {
      let data: Hex;
      try {
        data = await client.request({
          method: "eth_call",
          params: [
            { to: account, data: encodeFunctionData({ abi: ABI, functionName: "isValidSignature", args: [hash, signature] }) },
            "latest",
          ],
        });
      } catch (e) {
        if (isExecutionError(e)) return "reverted";
        throw e;
      }
      // Like OpenZeppelin SignatureChecker: at least one word, and the first word is the padded magic value.
      return data.length >= 66 && data.slice(0, 66).toLowerCase() === MAGIC_WORD ? "magic" : "other";
    },
  };
}
