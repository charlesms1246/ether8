// The buyer's command line.
//
//   node src/cli.ts buy --intent swap-eth-usd [--qualifier best|featured] --max-eth 0.001 [--hook 0x…] --request \
//     '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"quote_swap","arguments":{"amountInWei":"1000000000000000"}}}'
//     The request is what the provider answers: an MCP tool call, at most 1,024 bytes, with the
//     amount in wei (at most 1 ETH). Anything else is answered with a signed JSON-RPC error.
//   node src/cli.ts deliver-fetch --order 0x… --record '<json from buy>' --endpoint <agent-endpoint[mcp]>
//   node src/cli.ts release --order 0x… --record '<json from buy>' --response 0x… --provider-sig 0x…
//   node src/cli.ts dispute --order 0x… --record '<json from buy>'
//   node src/cli.ts refund --order 0x… --record '<json from buy>'
//   node src/cli.ts route --intent swap-eth-usd --alarms http://127.0.0.1:8787 [--request-id id]
//     (dry run: resolves, verifies every routed provider, and prints the one it would call)
//
// Environment: BUYER_PRIVATE_KEY (never printed; not needed by route), ENS_UNIVERSAL_RESOLVER,
// ERC8004_IDENTITY_REGISTRY, PROVIDERBOOK_ADDRESS, ROOT_LABEL and ETHER8_FROM_BLOCK for route, SEPOLIA_RPC_URL or --rpc, UNIVERSAL_ROUTER,
// ROUTE_HOOK unless --hook is given. Prints JSON. Errors print viem's short message only: the full
// message can carry the RPC URL, which usually holds an API key.
import { parseArgs } from "node:util";
import { type Address, BaseError, type Hex, type PublicClient, createPublicClient, http, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { AlarmFeed } from "./alarms.ts";
import { type Record, buy, dispute, fetchDelivery, refund, release } from "./buy.ts";
import { CircuitBreaker, route } from "./route.ts";
import { buyerContext, chainDirectory } from "./verify.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    intent: { type: "string" },
    qualifier: { type: "string" },
    request: { type: "string" },
    "max-eth": { type: "string" },
    hook: { type: "string" },
    rpc: { type: "string" },
    router: { type: "string" },
    order: { type: "string" },
    record: { type: "string" },
    response: { type: "string" },
    "provider-sig": { type: "string" },
    alarms: { type: "string" },
    "request-id": { type: "string" },
    endpoint: { type: "string" },
  },
});

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`missing ${name}`);
  return value;
}

function key(): Hex {
  const raw = required(process.env.BUYER_PRIVATE_KEY, "BUYER_PRIVATE_KEY");
  return (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
}

const json = (value: unknown) =>
  JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2);

const common = () => ({
  rpcUrl: required(values.rpc ?? process.env.SEPOLIA_RPC_URL, "--rpc or SEPOLIA_RPC_URL"),
  chain: sepolia,
  account: privateKeyToAccount(key()),
  hook: required(values.hook ?? process.env.ROUTE_HOOK, "--hook or ROUTE_HOOK") as Address,
});

/** `--qualifier best` (the default) or `featured`. */
function qualifier(): "best" | "featured" {
  const value = values.qualifier ?? "best";
  if (value !== "best" && value !== "featured") throw new Error("--qualifier must be best or featured");
  return value;
}

/** The order a settlement acts on: its id and the record `buy` printed. */
function order() {
  const raw = JSON.parse(required(values.record, "--record"));
  const record: Record = { ...raw, price: BigInt(raw.price), fee: BigInt(raw.fee) };
  return { ...common(), orderId: required(values.order, "--order") as Hex, record };
}

async function main() {
  const command = positionals[0];
  if (command === "buy") {
    const bought = await buy({
      ...common(),
      universalRouter: required(values.router ?? process.env.UNIVERSAL_ROUTER, "--router or UNIVERSAL_ROUTER") as Address,
      intent: required(values.intent, "--intent"),
      qualifier: qualifier(),
      request: required(values.request, "--request"),
      maxEth: parseEther(required(values["max-eth"], "--max-eth")),
    });
    console.log(json({ orderId: bought.orderId, provider: bought.provider, txHash: bought.txHash, record: bought.record }));
  } else if (command === "deliver-fetch") {
    // reads nothing but the provider's answer: no key and no node
    const raw = JSON.parse(required(values.record, "--record"));
    const record: Record = { ...raw, price: BigInt(raw.price), fee: BigInt(raw.fee) };
    const fetched = await fetchDelivery({
      endpoint: required(values.endpoint, "--endpoint"),
      chain: sepolia,
      hook: required(values.hook ?? process.env.ROUTE_HOOK, "--hook or ROUTE_HOOK") as Address,
      orderId: required(values.order, "--order") as Hex,
      record,
    });
    console.log(json(fetched));
  } else if (command === "release") {
    const txHash = await release({
      ...order(),
      responseHash: required(values.response, "--response") as Hex,
      providerSignature: required(values["provider-sig"], "--provider-sig") as Hex,
    });
    console.log(json({ txHash }));
  } else if (command === "route") {
    const rpcUrl = required(values.rpc ?? process.env.SEPOLIA_RPC_URL, "--rpc or SEPOLIA_RPC_URL");
    const client = createPublicClient({ chain: sepolia, transport: http(rpcUrl), ccipRead: false }) as PublicClient;
    const universalResolver = required(process.env.ENS_UNIVERSAL_RESOLVER, "ENS_UNIVERSAL_RESOLVER") as Address;
    const identityRegistry = required(process.env.ERC8004_IDENTITY_REGISTRY, "ERC8004_IDENTITY_REGISTRY") as Address;
    const rootName = `${required(process.env.ROOT_LABEL, "ROOT_LABEL")}.eth`;
    const from = process.env.ETHER8_FROM_BLOCK;
    const verify = buyerContext({
      client,
      universalResolver,
      rootName,
      identityRegistry,
      alarms: new AlarmFeed(required(values.alarms, "--alarms"), { head: () => client.getBlockNumber({ cacheTime: 0 }) }),
      directory: chainDirectory(client, {
        providerBook: required(process.env.PROVIDERBOOK_ADDRESS, "PROVIDERBOOK_ADDRESS") as Address,
        identityRegistry,
        universalResolver,
        rootName,
        fromBlock: from ? BigInt(from) : undefined,
        labels: process.env.PROVIDER_LABELS?.split(","),
      }),
      now: async () => (await client.getBlock()).timestamp,
    });
    const routed = await route({
      intent: required(values.intent, "--intent"),
      resolver: { rpcUrl, universalResolver },
      verify,
      breaker: new CircuitBreaker(),
      requestId: values["request-id"],
      call: async (target) => target,
    });
    console.log(json(routed));
  } else if (command === "dispute") {
    console.log(json({ txHash: await dispute(order()) }));
  } else if (command === "refund") {
    console.log(json({ txHash: await refund(order()) }));
  } else {
    throw new Error("usage: cli.ts buy|deliver-fetch|release|dispute|refund|route …");
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : error);
  process.exit(1);
});
