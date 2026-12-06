// Container entry point. Every setting comes from the environment.
import { createPublicClient, erc20Abi, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { Agent, setGlobalDispatcher } from "undici";
import { fundedBy, selfSettlement } from "./chain.ts";
import { quoter } from "./quote.ts";
import { providerServer } from "./server.ts";

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const CLOAK_DELAY_MS = 3000;
const DROP_MS = 60_000;
const hex = (value: string) => (value.startsWith("0x") ? value : `0x${value}`) as `0x${string}`;

// The default closes an idle connection after 4 s, so most calls would open new ones to the RPC.
setGlobalDispatcher(new Agent({ keepAliveTimeout: 60_000 }));

const label = env("LABEL");
const account = privateKeyToAccount(hex(env("PROVIDER_PRIVATE_KEY").trim()));
const transport = http(env("SEPOLIA_RPC_URL"));
const client = createPublicClient({ chain: sepolia, transport, ccipRead: false });
const usdc = hex(env("USDC_SEPOLIA"));
// the token's own EIP-712 domain, which payers sign against
const [name, version] = await Promise.all([
  client.readContract({ address: usdc, abi: erc20Abi, functionName: "name" }),
  client.readContract({ address: usdc, abi: parseAbi(["function version() view returns (string)"]), functionName: "version" }),
]);
const pool = process.env.CLOAK_POOL;

providerServer({
  label,
  account,
  chainId: sepolia.id,
  requirements: {
    scheme: "exact",
    network: `eip155:${sepolia.id}`,
    asset: usdc,
    amount: String(BigInt(env("PRICE"))),
    payTo: account.address,
    maxTimeoutSeconds: 60,
    extra: { name, version },
  },
  settlement: selfSettlement(client, sepolia, account),
  quote: quoter(client, hex(env("V4_QUOTER")), usdc),
  // one epoch
  replayMs: Number(env("EPOCH_SECONDS")) * 1000,
  dropMs: DROP_MS,
  cloak: pool ? { isProbe: fundedBy(client, usdc, hex(pool)), delayMs: CLOAK_DELAY_MS } : undefined,
}).listen(Number(process.env.PORT ?? 8080), () => {
  console.log(`provider ${label} ${account.address}${pool ? " (CLOAKING DEMO)" : ""}`);
});
