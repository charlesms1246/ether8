// The provider's signed statement of what was asked, what was answered and what it cost.
import { type Address, type Hex, type LocalAccount, keccak256, toHex, verifyTypedData } from "viem";

export const RECEIPT_HEADER = "x-ether8-receipt";

const types = {
  Receipt: [
    { name: "requestHash", type: "bytes32" },
    { name: "responseHash", type: "bytes32" },
    { name: "price", type: "uint256" },
    { name: "status", type: "uint16" },
  ],
} as const;

const domain = (chainId: number) => ({ name: "Ether8 Receipt", version: "1", chainId }) as const;

export type Receipt = { requestHash: Hex; responseHash: Hex; price: string; status: number; signature: Hex };

/** Hash of the exact bytes of a request or response body. */
export const bodyHash = (body: string): Hex => keccak256(toHex(body));

export async function signReceipt(
  account: LocalAccount,
  chainId: number,
  request: string,
  response: string,
  price: bigint,
  status: number,
): Promise<string> {
  const message = { requestHash: bodyHash(request), responseHash: bodyHash(response), price, status };
  const signature = await account.signTypedData({
    domain: domain(chainId),
    types,
    primaryType: "Receipt",
    message,
  });
  const receipt: Receipt = { ...message, price: String(price), signature };
  return Buffer.from(JSON.stringify(receipt)).toString("base64");
}

/** The receipt in `header` if `provider` signed it over exactly these bodies, else null. */
export async function readReceipt(
  header: string,
  provider: Address,
  chainId: number,
  request: string,
  response: string,
): Promise<Receipt | null> {
  try {
    const receipt: Receipt = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    if (receipt.requestHash !== bodyHash(request) || receipt.responseHash !== bodyHash(response)) return null;
    const valid = await verifyTypedData({
      address: provider,
      domain: domain(chainId),
      types,
      primaryType: "Receipt",
      message: { ...receipt, price: BigInt(receipt.price) },
      signature: receipt.signature,
    });
    return valid ? receipt : null;
  } catch {
    return null;
  }
}
