// A provider's dealings with RouteHook, run by its operator:
//   npm run orders -- watch                       deliver what is routed to alpha and beta
//   npm run orders -- optin --label alpha --intent swap-eth-usd --version 1
//   npm run orders -- withdraw --label alpha
// `watch` covers buyers who never ask for their answer. It signs with the provider's key and sends
// from a relayer key of its own, so that it never takes a nonce from the running service.
// Environment: AGENT_MNEMONIC (never printed), SEPOLIA_RPC_URL, ROUTE_HOOK, V4_QUOTER, USDC_SEPOLIA.
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { type Address, type Hex, createPublicClient, erc20Abi, http } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { POOL_ACCOUNT, PROVIDER_ACCOUNT, RELAYER_ACCOUNT } from "../../src/call.ts";
import { contractSender } from "../../src/wallet.ts";
import { type Delivery, delivery } from "./deliver.ts";
import { hookOrders, routeHookAbi } from "./hook.ts";
import { quoter } from "./quote.ts";
import { watcher } from "./watch.ts";

/** Address index of each provider under the providers' HD account. */
const PROVIDERS = { alpha: 1, beta: 2 } as const;
const POLL_MS = 6_000;
// Blocks looked back over when starting: well past the delivery window.
const START_LOOKBACK = 100n;

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { label: { type: "string" }, intent: { type: "string" }, version: { type: "string" } },
});
const option = (name: "label" | "intent" | "version"): string => {
  const value = values[name];
  if (value === undefined) throw new Error(`--${name} is required`);
  return value;
};

const mnemonic = env("AGENT_MNEMONIC");
const transport = http(env("SEPOLIA_RPC_URL"));
const client = createPublicClient({ chain: sepolia, transport, ccipRead: false });
const hook = env("ROUTE_HOOK") as Address;
const key = (accountIndex: number, addressIndex: number) => mnemonicToAccount(mnemonic, { accountIndex, addressIndex });
const provider = (label: string) => {
  if (!(label in PROVIDERS)) throw new Error("--label must be alpha or beta");
  return key(PROVIDER_ACCOUNT, PROVIDERS[label as keyof typeof PROVIDERS]);
};
const sender = (account: ReturnType<typeof key>) => contractSender(client, transport, sepolia, account);

const command = positionals[0];
if (command === "optin") {
  const account = provider(option("label"));
  const send = sender(account);
  const [intent, version] = [option("intent"), Number(option("version"))];
  const usdc = env("USDC_SEPOLIA") as Address;
  const rule = await client.readContract({
    address: hook,
    abi: routeHookAbi,
    functionName: "ruleOf",
    args: [intent, version],
  });
  const held = await client.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
  if (held < rule.providerBond) {
    const pool = key(POOL_ACCOUNT, 0);
    const missing = rule.providerBond - held;
    const hash = await sender(pool)({ address: usdc, abi: erc20Abi, functionName: "transfer", args: [account.address, missing] });
    console.log(`funded ${account.address} with ${missing} in ${hash}`);
  }
  const approved = await sender(account)({ address: usdc, abi: erc20Abi, functionName: "approve", args: [hook, rule.providerBond] });
  console.log(`approved ${rule.providerBond} in ${approved}`);
  const joined = await send({ address: hook, abi: routeHookAbi, functionName: "optIn", args: [intent, version] });
  console.log(`${account.address} opted in to ${intent} version ${version} in ${joined}`);
} else if (command === "withdraw") {
  const account = provider(option("label"));
  const owed = await client.readContract({ address: hook, abi: routeHookAbi, functionName: "balanceOf", args: [account.address] });
  if (owed === 0n) console.log("nothing to withdraw");
  else console.log(`withdrew ${owed} in ${await sender(account)({ address: hook, abi: routeHookAbi, functionName: "withdraw" })}`);
} else if (command === "watch") {
  const relayer = sender(key(RELAYER_ACCOUNT, 0));
  const quote = quoter(client, env("V4_QUOTER") as Address, env("USDC_SEPOLIA") as Address);
  const orders = hookOrders(client, hook, (args) =>
    relayer({ address: hook, abi: routeHookAbi, functionName: "deliver", args }),
  );
  const deliveries = new Map<Address, (orderId: Hex) => Promise<Delivery>>(
    Object.keys(PROVIDERS).map((label) => {
      const account = provider(label);
      return [account.address, delivery({ label, account, chainId: sepolia.id, hook, orders, quote, reuse: 0 })];
    }),
  );
  const tick = watcher({
    orders,
    deliveries,
    routed: async (from, to) => {
      const logs = await client.getLogs({
        address: hook,
        event: routeHookAbi.find((item) => item.type === "event" && item.name === "Routed") as never,
        args: { provider: [...deliveries.keys()] } as never,
        fromBlock: from,
        toBlock: to,
      });
      return (logs as unknown as { args: { orderId: Hex; provider: Address } }[]).map((log) => log.args);
    },
    claim: (orderId, record) =>
      relayer({ address: hook, abi: routeHookAbi, functionName: "claimAfterWindow", args: [orderId, record] }),
    report: (line) => console.log(`${new Date().toISOString()} ${line}`),
    start: (await client.getBlockNumber()) - START_LOOKBACK,
  });
  console.log(`watching ${[...deliveries.keys()].join(", ")} on ${hook}`);
  for (;;) {
    try {
      await tick();
    } catch (error) {
      // The node that answered for the head is ahead of the one asked for logs, or one of a pool
      // that does not run every opcode answers: either way the next look is the remedy.
      const text = error instanceof Error ? `${error.message}\n${(error as { details?: string }).details ?? ""}` : String(error);
      console.error(/beyond current head|invalid opcode/.test(text) ? "node behind, looking again" : text.split("\n")[0]);
    }
    await delay(POLL_MS);
  }
} else {
  throw new Error("command must be watch, optin or withdraw");
}
