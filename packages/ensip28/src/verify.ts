// ENSIP-28 account-consent verification. Mirrors the Lean decision procedure:
// checks run in a fixed order and each listed account is judged independently.
import {
  type Address,
  type Hex,
  decodeAbiParameters,
  encodeAbiParameters,
  hashTypedData,
  isAddressEqual,
  recoverAddress,
  zeroAddress,
} from "viem";

export const TWO_YEARS = 730n * 86400n;
/** The most accounts a name may list: the cap `ProviderBook.claim` applies, so that a reader never checks more. */
export const MAX_ACCOUNTS = 8;
export const ERC1271_MAGIC = "0x1626ba7e";

export const DOMAIN = { name: "ENS Name Owned Accounts", version: "1" } as const;
export const CONSENT_TYPES = {
  Consent: [
    { name: "node", type: "bytes32" },
    { name: "accountChainId", type: "uint256" },
    { name: "account", type: "address" },
    { name: "expiresAt", type: "uint256" },
  ],
} as const;

export type Reason =
  | "no_record"
  | "malformed_record"
  | "zero_expiry"
  | "empty_signature"
  | "expired"
  | "expiry_too_far"
  | "erc1271_reverted"
  | "erc1271_rejected"
  | "signature_mismatch";

export type Verdict = { verified: true; reason: null } | { verified: false; reason: Reason };

export type CallResult = "magic" | "other" | "reverted";

/** Chain access for the account's chain. */
export interface AccountChain {
  chainId: bigint;
  hasCode(account: Address): Promise<boolean>;
  isValidSignature(account: Address, hash: Hex, signature: Hex): Promise<CallResult>;
}

export interface Context {
  recordsChainId: bigint;
  node: Hex;
  accountChainId: bigint;
  now: bigint;
}

const PROOF = [{ type: "uint256" }, { type: "bytes" }] as const;
const reject = (reason: Reason): Verdict => ({ verified: false, reason });

/** Decodes a proof record; `null` unless the bytes are exactly the canonical encoding. */
export function decodeProof(data: Hex): { expiresAt: bigint; signature: Hex } | null {
  try {
    const [expiresAt, signature] = decodeAbiParameters(PROOF, data);
    if (encodeAbiParameters(PROOF, [expiresAt, signature]).toLowerCase() !== data.toLowerCase()) return null;
    return { expiresAt, signature };
  } catch {
    return null;
  }
}

export function consentHash(ctx: Context, account: Address, expiresAt: bigint): Hex {
  return hashTypedData({
    domain: { ...DOMAIN, chainId: ctx.recordsChainId },
    types: CONSENT_TYPES,
    primaryType: "Consent",
    message: { node: ctx.node, accountChainId: ctx.accountChainId, account, expiresAt },
  });
}

export async function verifyAccount(
  chain: AccountChain,
  ctx: Context,
  account: Address,
  record: Hex,
): Promise<Verdict> {
  if (record === "0x") return reject("no_record");
  const proof = decodeProof(record);
  if (!proof) return reject("malformed_record");
  const { expiresAt, signature } = proof;
  if (expiresAt === 0n) return reject("zero_expiry");
  if (signature === "0x") return reject("empty_signature");
  if (expiresAt <= ctx.now) return reject("expired");
  if (ctx.now + TWO_YEARS < expiresAt) return reject("expiry_too_far");

  if (chain.chainId !== ctx.accountChainId) throw new Error("AccountChain is for a different chain");
  const hash = consentHash(ctx, account, expiresAt);
  if (await chain.hasCode(account)) {
    const r = await chain.isValidSignature(account, hash, signature);
    return r === "magic" ? { verified: true, reason: null } : reject(r === "reverted" ? "erc1271_reverted" : "erc1271_rejected");
  }
  // Same rule as on-chain ecrecover: exactly 65 bytes with v = 27 or 28.
  const v = signature.slice(-2).toLowerCase();
  if (signature.length !== 132 || (v !== "1b" && v !== "1c")) return reject("signature_mismatch");
  let signer: Address;
  try {
    signer = await recoverAddress({ hash, signature });
  } catch {
    return reject("signature_mismatch");
  }
  return isAddressEqual(signer, account) && !isAddressEqual(signer, zeroAddress)
    ? { verified: true, reason: null }
    : reject("signature_mismatch");
}

/**
 * Verifies every listed account in listing order; one failure never affects another. A list longer
 * than `MAX_ACCOUNTS` is refused whole, before any chain call: the name's owner writes the list, and
 * each account costs the reader a call.
 */
export function verifyAll(
  chain: AccountChain,
  ctx: Context,
  listing: readonly { account: Address; record: Hex }[],
): Promise<Verdict[]> {
  if (listing.length > MAX_ACCOUNTS) return Promise.reject(new RangeError(`${listing.length} accounts listed, at most ${MAX_ACCOUNTS}`));
  return Promise.all(listing.map((l) => verifyAccount(chain, ctx, l.account, l.record)));
}
