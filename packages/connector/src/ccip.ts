// CCIP-Read (EIP-3668) for `resolve`, held to the gateways the chain itself names. A name under the
// root can send a client to a URL; this client follows only the URLs of the root resolver's own
// `gateways()`, over https, without redirects and within a size and time bound, so a connector
// cannot be turned into a proxy for any other address.
import { type Address, type Hex, type PublicClient, isHex } from "viem";
import { searchResolver } from "./abi.ts";
import { boundedText } from "./bounded.ts";

const MAX_RESPONSE = 64 * 1024;
const TIMEOUT_MS = 8_000;

const origin = (url: string): string | null => {
  try {
    const u = new URL(url.replace("{sender}", "0x").replace("{data}", "0x"));
    return u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
};

/** The origins of the gateways the root's search resolver lists, read from chain. */
export async function gatewayOrigins(plain: PublicClient, root: Address): Promise<Set<string>> {
  const urls = await plain.readContract({ address: root, abi: searchResolver, functionName: "gateways" });
  return new Set(urls.map(origin).filter((o): o is string => o !== null));
}

/** viem's `ccipRead.request`: tries each URL as EIP-3668 says, only those on `allowed`. */
export function ccipRequest(allowed: () => Promise<Set<string>>, get: typeof fetch = fetch) {
  return async ({ data, sender, urls }: { data: Hex; sender: Address; urls: readonly string[] }): Promise<Hex> => {
    const ok = await allowed();
    let last = "no gateway is listed by the chain";
    for (const template of urls) {
      const o = origin(template);
      if (!o || !ok.has(o)) {
        last = "the lookup names a gateway the chain does not list";
        continue;
      }
      const target = template.replace("{sender}", sender.toLowerCase()).replace("{data}", data);
      const post = !template.includes("{data}");
      try {
        const res = await get(target, {
          method: post ? "POST" : "GET",
          headers: post ? { "content-type": "application/json" } : undefined,
          body: post ? JSON.stringify({ data, sender }) : undefined,
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const text = await boundedText(res, MAX_RESPONSE);
        if (text === null) throw new Error("the gateway's answer is too large");
        if (!res.ok) {
          // a 4xx is the gateway's answer: another URL would not change it
          if (res.status >= 400 && res.status < 500) throw new Error(`the gateway refused: HTTP ${res.status}`);
          last = `the gateway failed: HTTP ${res.status}`;
          continue;
        }
        const body = JSON.parse(text) as { data?: unknown };
        if (typeof body.data !== "string" || !isHex(body.data)) throw new Error("the gateway sent no data");
        return body.data;
      } catch (error) {
        if (error instanceof Error && /refused|too large|no data/.test(error.message)) throw error;
        last = error instanceof Error ? error.message : String(error);
      }
    }
    throw new Error(last);
  };
}
