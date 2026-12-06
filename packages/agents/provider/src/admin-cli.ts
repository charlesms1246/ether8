// The operator's side of `admin.ts`: sign one call and send it to a provider's agent.
//   node provider/src/admin-cli.ts --label alpha --call approve --value 100000 [--endpoint <url>]
//   node provider/src/admin-cli.ts --label alpha --call optIn --intent swap-eth-usd --value 1
//   node provider/src/admin-cli.ts --label alpha --call setData --key 'accounts[11155111]' --data 0x…
// `--call` is approve, optIn (`--value` is the rule version), optOut, withdrawBond or setData (the
// accounts list or one account's consent record, on the provider's resolver). The agent is
// found at its `agent-endpoint[mcp]` under the root unless `--endpoint` names its /mcp URL.
// Environment: DEPLOYER_PRIVATE_KEY (never printed), ROUTE_HOOK, ROOT_LABEL, ENS_UNIVERSAL_RESOLVER, SEPOLIA_RPC_URL.
import { parseArgs } from "node:util";
import { type Address, type Hex, createPublicClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { type AdminRequest, MAX_ADMIN_VALIDITY_SECONDS, adminDomain, adminMessage, adminTypes } from "./admin.ts";

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const { values } = parseArgs({
  options: {
    label: { type: "string" },
    call: { type: "string" },
    intent: { type: "string" },
    value: { type: "string" },
    key: { type: "string" },
    data: { type: "string" },
    endpoint: { type: "string" },
  },
});
const label = values.label ?? "";
const key = env("DEPLOYER_PRIVATE_KEY").trim();
const operator = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);

let endpoint = values.endpoint;
if (!endpoint) {
  const client = createPublicClient({ chain: sepolia, transport: http(env("SEPOLIA_RPC_URL")), ccipRead: false });
  const name = `${label}.providers.${env("ROOT_LABEL")}.eth`;
  const universalResolverAddress = env("ENS_UNIVERSAL_RESOLVER") as Address;
  endpoint = (await client.getEnsText({ name, key: "agent-endpoint[mcp]", universalResolverAddress })) ?? undefined;
  if (!endpoint) throw new Error(`${name} has no agent-endpoint[mcp]`);
}
if (!endpoint.endsWith("/mcp")) throw new Error("the endpoint does not end in /mcp");
const { protocol, hostname } = new URL(endpoint);
// a signed request is not secret, but it should reach this provider and no other
if (protocol !== "https:" && !(protocol === "http:" && (hostname === "127.0.0.1" || hostname === "localhost"))) {
  throw new Error("the endpoint must be https");
}

const issuedAt = Math.floor(Date.now() / 1000);
const request: AdminRequest = {
  hook: env("ROUTE_HOOK") as Address,
  label,
  call: values.call as AdminRequest["call"],
  intent: values.intent ?? "",
  value: values.value ?? "0",
  key: values.key ?? "",
  data: (values.data ?? "0x") as Hex,
  nonce: BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex")}`).toString(),
  issuedAt: String(issuedAt),
  expiry: String(issuedAt + MAX_ADMIN_VALIDITY_SECONDS),
};
const signature = await operator.signTypedData({
  domain: adminDomain(sepolia.id),
  types: adminTypes,
  primaryType: "Admin",
  message: adminMessage(request),
});
const response = await fetch(`${endpoint.slice(0, -"/mcp".length)}/admin`, {
  method: "POST",
  redirect: "error",
  body: JSON.stringify({ request, signature }),
  signal: AbortSignal.timeout(30_000),
});
console.log(response.status, await response.text());
process.exitCode = response.ok ? 0 : 1;
