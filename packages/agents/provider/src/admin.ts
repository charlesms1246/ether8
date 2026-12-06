// POST /agents/<label>/admin: the few calls an operator may make from a provider's own account,
// sent through the agent's own nonce queue so that nothing else ever sends from that key while the
// agent is live. A request is authorised by an EIP-712 signature of the operator's address, bound to
// this provider and hook, to one call, to a nonce used once, and to a short life that starts after
// this process did, so that a restart, or a second copy of the agent, cannot take one again.
//
// The calls: USDC `approve` to the hook; the hook's `optIn`, `optOut` and `withdrawBond`; and
// `setData` on the provider's own resolver for exactly two ENSIP-28 records, the list of its
// accounts (which must keep K and every account already listed) and the consent record of one
// listed account. Nothing else is reachable.
import {
  type Address,
  type Hex,
  type PublicClient,
  decodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  hexToBytes,
  parseAbi,
  toHex,
} from "viem";
import { namehash, packetToBytes } from "viem/ens";

export const adminTypes = {
  Admin: [
    { name: "hook", type: "address" },
    { name: "label", type: "string" },
    { name: "call", type: "string" },
    { name: "intent", type: "string" },
    { name: "value", type: "uint256" },
    { name: "key", type: "string" },
    { name: "data", type: "bytes" },
    { name: "nonce", type: "uint256" },
    { name: "issuedAt", type: "uint256" },
    { name: "expiry", type: "uint256" },
  ],
} as const;

const hookAbi = parseAbi([
  "function optIn(string intent, uint32 version)",
  "function optOut(string intent)",
  "function withdrawBond(string intent)",
]);
const resolverAbi = parseAbi(["function setData(bytes name, string key, bytes value)"]);

export const adminDomain = (chainId: number) => ({ name: "Ether8 Provider Admin", version: "1", chainId }) as const;

/** A request as the typed data signs it. */
export const adminMessage = (r: AdminRequest) => ({
  ...r,
  value: BigInt(r.value),
  nonce: BigInt(r.nonce),
  issuedAt: BigInt(r.issuedAt),
  expiry: BigInt(r.expiry),
});

/**
 * What a provider's resolver holds under `key` for `name`, as ENSIP-10 reads it: the resolver has
 * no getter of its own for a record, it answers `resolve(name, data(node, key))`, and the answer is
 * the record wrapped twice in `bytes`. A key that was never set reads as empty.
 */
export async function readRecord(client: PublicClient, resolver: Address, name: string, key: string): Promise<Hex> {
  const call = encodeFunctionData({
    abi: parseAbi(["function data(bytes32 node, string key) view returns (bytes)"]),
    functionName: "data",
    args: [namehash(name), key],
  });
  const answer = await client.readContract({
    address: resolver,
    abi: parseAbi(["function resolve(bytes name, bytes data) view returns (bytes)"]),
    functionName: "resolve",
    args: [toHex(packetToBytes(name)), call],
  });
  return decodeAbiParameters([{ type: "bytes" }], answer)[0];
}

/** The longest life a request may be signed for, in seconds. */
export const MAX_ADMIN_VALIDITY_SECONDS = 120;
/** How far ahead of this machine's clock a request may claim to be issued. */
const SKEW_SECONDS = 30;
const MAX_REMEMBERED = 10_000;
const MAX_LIST = 16;
const UINT256 = (1n << 256n) - 1n;

export type AdminRequest = {
  hook: Address;
  label: string;
  /** `approve` (of `value` USDC to the hook), `optIn` (to rule version `value`), `optOut`,
   *  `withdrawBond`, or `setData` (of `key` to `data`, on the provider's resolver). */
  call: "approve" | "optIn" | "optOut" | "withdrawBond" | "setData";
  intent: string;
  value: string;
  key: string;
  data: Hex;
  nonce: string;
  issuedAt: string;
  expiry: string;
};

export type Admin = {
  label: string;
  hook: Address;
  usdc: Address;
  /** The one address whose signature authorises a request. */
  operator: Address;
  /** The provider's own account, K, which every list of its accounts must keep. */
  provider: Address;
  chainId: number;
  /** The provider's name, DNS-encoded, as its resolver's `setData` takes it. */
  dnsName: Hex;
  /** The provider's own resolver, read live. */
  resolver(): Promise<Address>;
  /** What the resolver holds now under `key` for this provider. */
  readData(key: string): Promise<Hex>;
  /** Checks the operator's signature without asking any node. */
  verify(message: AdminRequest, signature: Hex): Promise<boolean>;
  /** Resolves with the transaction hash once it is broadcast, from the provider's account. */
  send(to: Address, data: Hex): Promise<Hex>;
  /** Seconds since the epoch. */
  now(): number;
};

const CALLS = ["approve", "optIn", "optOut", "withdrawBond", "setData"];
const decimal = /^\d{1,78}$/;

/** The 32-byte words of a packed list of accounts, as lowercase addresses; null if it is not one. */
function accounts(packed: Hex): string[] | null {
  const bytes = hexToBytes(packed);
  if (bytes.length % 32 !== 0 || bytes.length > 32 * MAX_LIST) return null;
  const found: string[] = [];
  for (let i = 0; i < bytes.length; i += 32) {
    if (bytes.subarray(i, i + 12).some((b) => b !== 0)) return null;
    found.push(`0x${Buffer.from(bytes.subarray(i + 12, i + 32)).toString("hex")}`);
  }
  return found;
}

export function admin(options: Admin) {
  const used = new Set<string>();
  // Nothing signed before this process started is taken: a restart forgets the nonces used.
  const startedAt = options.now();
  const reply = (status: number, body: unknown) => ({ status, body });
  const listKey = `accounts[${options.chainId}]`;
  const consentKey = new RegExp(`^accounts\\[${options.chainId}\\]\\[(0x[0-9a-f]{40})\\]$`);

  /** Why a `setData` request is not one of the two records, or null if it is. */
  async function setDataProblem(r: AdminRequest): Promise<string | null> {
    if (r.key === listKey) {
      const wanted = accounts(r.data);
      if (!wanted) return "the list is not packed addresses";
      if (!wanted.includes(options.provider.toLowerCase())) return "the list must keep the provider's own account";
      const current = accounts(await options.readData(listKey));
      if (current === null) return "the list now held cannot be read";
      const dropped = current.filter((a) => !wanted.includes(a));
      return dropped.length ? `the list would drop ${dropped.join(", ")}` : null;
    }
    const consent = consentKey.exec(r.key);
    if (!consent) return "not a record this action may write";
    if (!accounts(await options.readData(listKey))?.includes(consent[1])) return "that account is not listed";
    try {
      const [expiresAt, signature] = decodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], r.data);
      if (expiresAt <= BigInt(Math.floor(options.now()))) return "the consent has expired";
      if (hexToBytes(signature).length !== 65) return "the consent signature is not 65 bytes";
    } catch {
      return "the consent record is not (expiresAt, signature)";
    }
    return null;
  }

  return async function handle(text: string): Promise<{ status: number; body: unknown }> {
    // Anyone can send these, and the body is capped by the server: until a signature checks out
    // there is only parsing and one local check to do, and no node is asked.
    const now = options.now();
    let parsed: { request?: AdminRequest; signature?: Hex };
    try {
      parsed = JSON.parse(text);
    } catch {
      return reply(400, { error: "not JSON" });
    }
    const { request: r, signature } = parsed;
    const setsData = r?.call === "setData";
    if (
      !r ||
      typeof signature !== "string" ||
      typeof r.hook !== "string" ||
      r.hook.toLowerCase() !== options.hook.toLowerCase() ||
      r.label !== options.label ||
      !CALLS.includes(r.call) ||
      typeof r.intent !== "string" ||
      !(r.call === "approve" || setsData ? r.intent === "" : /^(featured\.)?[a-z0-9-]{1,64}$/.test(r.intent)) ||
      ![r.value, r.nonce, r.issuedAt, r.expiry].every((n) => typeof n === "string" && decimal.test(n)) ||
      typeof r.key !== "string" ||
      typeof r.data !== "string" ||
      !/^0x([0-9a-f]{2}){0,4096}$/i.test(r.data) ||
      (!setsData && (r.key !== "" || r.data !== "0x")) ||
      BigInt(r.value) > UINT256 ||
      (r.call === "optIn" && BigInt(r.value) > 0xffffffffn)
    ) {
      return reply(400, { error: "not a request this provider can take" });
    }
    const [issuedAt, expiry] = [Number(r.issuedAt), Number(r.expiry)];
    if (issuedAt < startedAt || issuedAt > now + SKEW_SECONDS || expiry <= now || expiry - issuedAt > MAX_ADMIN_VALIDITY_SECONDS) {
      return reply(401, { error: "expired, issued before this agent started, or valid for too long" });
    }
    if (!(await options.verify(r, signature).catch(() => false))) return reply(401, { error: "not signed by the operator" });
    if (used.has(r.nonce)) return reply(409, { error: "nonce already used" });
    // taken at once: the same request twice at the same moment is one call
    used.add(r.nonce);
    if (used.size > MAX_REMEMBERED) used.delete(used.values().next().value!);

    try {
      let to: Address;
      let data: Hex;
      if (r.call === "approve") {
        [to, data] = [options.usdc, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [options.hook, BigInt(r.value)] })];
      } else if (r.call === "setData") {
        const problem = await setDataProblem(r);
        if (problem) {
          used.delete(r.nonce);
          return reply(400, { error: problem });
        }
        to = await options.resolver();
        data = encodeFunctionData({ abi: resolverAbi, functionName: "setData", args: [options.dnsName, r.key, r.data] });
      } else {
        to = options.hook;
        data =
          r.call === "optIn"
            ? encodeFunctionData({ abi: hookAbi, functionName: "optIn", args: [r.intent, Number(r.value)] })
            : encodeFunctionData({ abi: hookAbi, functionName: r.call, args: [r.intent] });
      }
      return reply(200, { transaction: await options.send(to, data) });
    } catch (error) {
      // nothing was sent: the same request may be tried again
      used.delete(r.nonce);
      console.error(`admin ${r.call}:`, error instanceof Error ? error.message.split("\n")[0] : error);
      return reply(502, { error: "could not send" });
    }
  };
}
