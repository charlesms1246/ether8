// Server-side configuration. Only entry points live here: an RPC endpoint, the ENS Universal
// Resolver and optional helpers. Every Ether8 contract is discovered from chain (lib/tree.ts).
import "server-only";
import { type Address, getAddress, isAddress } from "viem";

function optionalAddress(name: string): Address | null {
  const value = process.env[name]?.trim();
  return value && isAddress(value) ? getAddress(value) : null;
}

function optionalBlock(name: string): bigint | null {
  const value = process.env[name]?.trim();
  return value && /^\d+$/.test(value) ? BigInt(value) : null;
}

export type Config = {
  rpcUrls: string[];
  universalResolver: Address | null;
  /** Checked against the discovered ranker before any of its data is shown. */
  routeHook: Address | null;
  identityRegistry: Address | null;
  /** First block of the Ether8 deployment; bounds historical log scans. */
  fromBlock: bigint | null;
  etherscanKey: string | null;
  /** The signals service's JSON (W8), computed off the site. */
  signalsUrl: string | null;
};

export function config(): Config {
  return {
    rpcUrls: [process.env.SEPOLIA_RPC_URL, process.env.SEPOLIA_RPC_URL_FALLBACK]
      .map((u) => u?.trim())
      .filter((u): u is string => Boolean(u)),
    universalResolver: optionalAddress("ENS_UNIVERSAL_RESOLVER"),
    routeHook: optionalAddress("ROUTE_HOOK"),
    identityRegistry: optionalAddress("ERC8004_IDENTITY_REGISTRY"),
    fromBlock: optionalBlock("ETHER8_FROM_BLOCK"),
    etherscanKey: process.env.ETHERSCAN_API_KEY?.trim() || null,
    signalsUrl: process.env.SIGNALS_URL?.trim() || null,
  };
}
