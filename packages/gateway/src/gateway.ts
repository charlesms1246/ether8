// The search gateway (EIP-3668): takes the search resolver's `resolve(name, data)` call, matches the
// name, and answers with a signed match or "no match".
//
// Trust model: the signer key alone decides which reserved, live name a query maps to, sponsored
// names included; the resolver cannot tell a right mapping from a wrong one. The Merkle proof in the
// answer only shows that the chosen intent has a live entry in the committed catalogue, which anyone
// can get listed, so it does not secure the match. The match is reproducible: anyone can rerun this
// matcher (src/match.ts) with the dictionary whose sha256 is pinned on chain and check the answer.
// Clients show the `canonical` record and re-resolve that name before paying.
import { dictionaryHash } from "@ether8/names/hash";
import { type Hex, decodeFunctionData, parseAbi } from "viem";
import type { LocalAccount } from "viem/accounts";
import { NO_MATCH, type Match, encodeMatch, matchDigest } from "./answer.ts";
import type { Chain } from "./chain.ts";
import { dnsDecode, dnsEncode } from "./dns.ts";
import type { IndexData } from "./index-data.ts";
import { type MatchResult, matchName } from "./match.ts";

const RESOLVE_ABI = parseAbi(["function resolve(bytes name, bytes data) view returns (bytes)"]);

export type Lookup = {
  query: string;
  result: MatchResult | { match: false; reason: "index_mismatch" | "not_indexed" | "not_live" | "misconfigured" };
  epoch?: bigint;
};

export type Gateway = {
  /** Answer an EIP-3668 request: the call data is `resolve(bytes name, bytes data)`. */
  handle(callData: Hex): Promise<{ data: Hex; lookup: Lookup }>;
  /** Match a name and build the answer, without the EIP-3668 envelope (also used for materialise). */
  answer(name: string, dnsName?: Hex): Promise<{ match: Match; lookup: Lookup }>;
};

export class BadRequest extends Error {}

export type GatewayOptions = {
  chain: Chain;
  index: IndexData;
  signer: LocalAccount;
  /** Seconds an answer stays valid. */
  ttl?: number;
  now?: () => bigint;
};

export function createGateway({ chain, index, signer, ttl = 300, now = () => BigInt(Math.floor(Date.now() / 1000)) }: GatewayOptions): Gateway {
  const dictionary = dictionaryHash();

  /** `dnsName` is the name exactly as the resolver received it; the signature covers those bytes. */
  async function answer(query: string, dnsName: Hex = dnsEncode(query)): Promise<{ match: Match; lookup: Lookup }> {
    const none = (result: Lookup["result"], epoch?: bigint) => ({ match: NO_MATCH, lookup: { query, result, epoch } });
    const result = matchName(query);
    if (!result.match) return none(result);

    // The gateway only answers what the resolver would accept.
    const [onchainSigner, onchainDictionary, roots] = await Promise.all([chain.signer(), chain.dictionary(), chain.roots()]);
    if (onchainSigner.toLowerCase() !== signer.address.toLowerCase() || onchainDictionary !== dictionary) {
      return none({ match: false, reason: "misconfigured" });
    }
    const committed = roots.find((r) => r.root === index.root);
    if (!committed) return none({ match: false, reason: "index_mismatch" });
    const entry = index.entryFor(result.intent);
    if (!entry) return none({ match: false, reason: "not_indexed" }, committed.epoch);
    const canonical = dnsEncode(result.name);
    const at = now();
    if (!(await chain.isLive(result.name, canonical, at))) return none({ match: false, reason: "not_live" }, committed.epoch);

    const unsigned = {
      canonical,
      epoch: committed.epoch,
      intent: entry.intent,
      endpoint: entry.endpoint,
      status: entry.status,
      entryHash: entry.entryHash,
      proof: entry.proof,
      dictionary,
      expires: at + BigInt(ttl),
    };
    const digest = matchDigest(chain.chainId, chain.resolver, dnsName, unsigned, entry.leaf);
    const signature = await signer.sign!({ hash: digest });
    return { match: { ...unsigned, signature }, lookup: { query, result, epoch: committed.epoch } };
  }

  return {
    answer,
    async handle(callData) {
      let name: string;
      let dnsName: Hex;
      try {
        const { args } = decodeFunctionData({ abi: RESOLVE_ABI, data: callData });
        dnsName = args[0];
        name = dnsDecode(dnsName);
      } catch {
        throw new BadRequest("call data is not resolve(bytes,bytes) with a DNS-encoded name");
      }
      const { match, lookup } = await answer(name, dnsName);
      return { data: encodeMatch(match), lookup };
    },
  };
}
