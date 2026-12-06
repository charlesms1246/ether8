// What the connector is configured with. Nothing here is a secret: an RPC endpoint (which may carry
// a key, and is never put in an answer), contract addresses and a few limits. The connector holds
// no key and sends no transaction.
import type { Address } from "viem";

export type Config = {
  rpcUrl: string;
  universalResolver: Address;
  routeHook: Address;
  universalRouter: Address;
  /** The ERC-8004 identity registry, for the provider checks of a purchase. */
  identityRegistry: Address;
  /**
   * The integrity watcher's feed (`GET /alarms`). Without it a purchase is never prepared: the
   * checks of the buyer SDK fail closed when nothing watches the tree. Reads do not need it.
   */
  alarmsUrl?: string;
  /** First block of the deployment: bounds the log scans (provider names, intents, orders). */
  fromBlock?: bigint;
  /** Provider labels the log scan may not reach. */
  labels?: string[];
  /** Calls a client may make in a minute. Default 60. */
  perMinute?: number;
  /** Seconds a read is kept. Default 10. */
  cacheSeconds?: number;
  /** The header that names the client behind the proxy. Default `x-forwarded-for` (its entry `trustedHops` from the right). */
  ipHeader?: string;
  /** Proxies that append to `x-forwarded-for` before this server; the client is that far from the right end. Default 1. */
  trustedHops?: number;
};

const need = (env: Record<string, string | undefined>, name: string): string => {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

export function configFromEnv(env: Record<string, string | undefined> = process.env): Config {
  const optional = (name: string) => env[name]?.trim() || undefined;
  return {
    rpcUrl: need(env, "SEPOLIA_RPC_URL"),
    universalResolver: need(env, "ENS_UNIVERSAL_RESOLVER") as Address,
    routeHook: need(env, "ROUTE_HOOK") as Address,
    universalRouter: need(env, "UNIVERSAL_ROUTER") as Address,
    identityRegistry: need(env, "ERC8004_IDENTITY_REGISTRY") as Address,
    alarmsUrl: optional("ALARMS_URL"),
    fromBlock: optional("ETHER8_FROM_BLOCK") ? BigInt(need(env, "ETHER8_FROM_BLOCK")) : undefined,
    labels: optional("PROVIDER_LABELS")?.split(","),
    perMinute: optional("CONNECTOR_PER_MINUTE") ? Number(env.CONNECTOR_PER_MINUTE) : undefined,
    cacheSeconds: optional("CONNECTOR_CACHE_SECONDS") ? Number(env.CONNECTOR_CACHE_SECONDS) : undefined,
    ipHeader: optional("CONNECTOR_IP_HEADER"),
    trustedHops: optional("CONNECTOR_TRUSTED_HOPS") ? Number(env.CONNECTOR_TRUSTED_HOPS) : undefined,
  };
}
