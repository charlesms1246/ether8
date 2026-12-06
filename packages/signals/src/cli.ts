// The signals of the deployed providers, as JSON on stdout:  node src/cli.ts [--lookback 1000] [--burst-seconds 3600] [--burst-size 3] [--ignore-funder 0x…]...
// Environment: SEPOLIA_RPC_URL (or --rpc), PROVIDERBOOK_ADDRESS, ETHER8_FROM_BLOCK, ENS_UNIVERSAL_RESOLVER, ROOT_LABEL.
// Reads only; it needs no key.
import { parseArgs } from "node:util";
import type { Address } from "viem";
import { readFacts } from "./read.ts";
import { computeSignals } from "./signals.ts";

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const { values } = parseArgs({
  options: { rpc: { type: "string" }, lookback: { type: "string" }, "burst-seconds": { type: "string" }, "burst-size": { type: "string" }, "ignore-funder": { type: "string", multiple: true } },
});
const rpcUrl = values.rpc ?? env("SEPOLIA_RPC_URL");
try {
  const facts = await readFacts({
    rpcUrl,
    providerBook: env("PROVIDERBOOK_ADDRESS") as Address,
    fromBlock: BigInt(env("ETHER8_FROM_BLOCK")),
    universalResolver: env("ENS_UNIVERSAL_RESOLVER") as Address,
    rootName: `${env("ROOT_LABEL")}.eth`,
    chainId: 11155111,
    lookbackBlocks: values.lookback ? Number(values.lookback) : undefined,
  });
  const reports = computeSignals(facts, {
    burstSeconds: values["burst-seconds"] ? Number(values["burst-seconds"]) : undefined,
    burstSize: values["burst-size"] ? Number(values["burst-size"]) : undefined,
    ignoreFunders: values["ignore-funder"] as Address[] | undefined,
  });
  console.log(JSON.stringify(reports, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
} catch (error) {
  // the node's URL can carry a key: never print it
  const message = error instanceof Error ? ((error as { shortMessage?: string }).shortMessage ?? error.message) : String(error);
  console.error(message.split(rpcUrl).join("<rpc>"));
  process.exit(1);
}
