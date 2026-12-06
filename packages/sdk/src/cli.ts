// The buyer's command line.
//
//   node src/cli.ts buy --intent swap-eth-usd --request '{"amount":"1"}' --max-eth 0.001 [--hook 0x…]
//   node src/cli.ts deliver-fetch --order 0x… --record '<json from buy>' --endpoint <agent-endpoint[mcp]>
//   node src/cli.ts release --order 0x… --record '<json from buy>' --response 0x… --provider-sig 0x…
//   node src/cli.ts dispute --order 0x… --record '<json from buy>'
//   node src/cli.ts refund --order 0x… --record '<json from buy>'
//
// Environment: BUYER_PRIVATE_KEY (never printed), SEPOLIA_RPC_URL or --rpc, UNIVERSAL_ROUTER,
// ROUTE_HOOK unless --hook is given. Prints JSON. Errors print viem's short message only: the full
// message can carry the RPC URL, which usually holds an API key.
import { parseArgs } from "node:util";
import { type Address, BaseError, type Hex, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { type Record, buy, dispute, fetchDelivery, refund, release } from "./buy.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    intent: { type: "string" },
    request: { type: "string" },
    "max-eth": { type: "string" },
    hook: { type: "string" },
    rpc: { type: "string" },
    router: { type: "string" },
    order: { type: "string" },
    record: { type: "string" },
    response: { type: "string" },
    "provider-sig": { type: "string" },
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
  } else if (command === "dispute") {
    console.log(json({ txHash: await dispute(order()) }));
  } else if (command === "refund") {
    console.log(json({ txHash: await refund(order()) }));
  } else {
    throw new Error("usage: cli.ts buy|release|dispute|refund …");
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : error);
  process.exit(1);
});
