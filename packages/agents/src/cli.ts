// Prober command line, against the deployed ScoreBook. Settings come from the environment.
//   npm run prober -- run --slot 0 --providers a.providers.<root>,b.providers.<root> \
//     --requests probes.json --max-price 10000 [--calls 5] [--dishonest] [--once]
//   npm run prober -- fund --slot 0 --epochs 2 --payers 10 --amount 10000
//   npm run prober -- register --slot 0 --bond <wei>
// probes.json: { "requests": [<request body>, ...], "shape": { "<field>": "<json type>" } }
// Amounts of USDC are in base units.
import { randomBytes, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { type Abi, type Address, createPublicClient, createWalletClient, erc20Abi, http, parseAbi, toHex } from "viem";
import { type HDAccount, mnemonicToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { POOL_ACCOUNT, PROBER_ACCOUNT, fundingPlan, paidCall, payer } from "./call.ts";
import { type Prober, type ScoreBook, runProber } from "./prober.ts";
import { createSender } from "./sender.ts";

const abi = parseAbi([
  "function registerProber() payable",
  "function currentEpoch() view returns (uint64)",
  "function assignedTo(uint64 epoch, address prober) view returns (address[])",
  "function commitDeadline(uint64 epoch) view returns (uint64)",
  "function revealDeadline(uint64 epoch) view returns (uint64)",
  "function commit(uint64 epoch, address provider, bytes32 commitment)",
  "function reveal(uint64 epoch, address provider, uint32 latencyP50, uint16 availabilityBps, bool schemaOk, bytes32 salt)",
]);

const TIMEOUT_MS = 10_000;
const MARGIN_SECONDS = 30;
// Short enough that a stuck transaction still leaves time to send again within the window.
const RECEIPT_TIMEOUT_MS = 24_000;
// Transfers prepared at once when funding, to stay within the RPC's rate limits.
const FUND_BATCH = 20;

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    slot: { type: "string" },
    providers: { type: "string" },
    requests: { type: "string" },
    "max-price": { type: "string" },
    calls: { type: "string", default: "5" },
    dishonest: { type: "boolean", default: false },
    once: { type: "boolean", default: false },
    epochs: { type: "string", default: "1" },
    payers: { type: "string" },
    amount: { type: "string" },
    bond: { type: "string" },
  },
});
const option = (name: "slot" | "providers" | "requests" | "max-price" | "payers" | "amount" | "bond"): string => {
  const value = values[name];
  if (value === undefined) throw new Error(`--${name} is required`);
  return value;
};

const command = positionals[0];
if (command !== "run" && command !== "fund" && command !== "register") {
  throw new Error("command must be run, fund or register");
}
const slot = Number(option("slot"));
const mnemonic = env("AGENT_MNEMONIC");
const transport = http(env("SEPOLIA_RPC_URL"));
const client = createPublicClient({ chain: sepolia, transport, ccipRead: false });

type Call = { address: Address; abi: Abi; functionName: string; args?: readonly unknown[]; value?: bigint };

/** A mnemonic account with the queue its transactions go through. */
function sender(accountIndex: number, addressIndex: number) {
  const account = mnemonicToAccount(mnemonic, { accountIndex, addressIndex });
  const wallet = createWalletClient({ account, chain: sepolia, transport });
  const queue = createSender(() => client.getTransactionCount({ address: account.address, blockTag: "pending" }));
  const send = async (call: Call) => {
    const { request } = await client.simulateContract({ account, ...call });
    // Sepolia can need far more than a bare estimate: take the node's figure and add half.
    const gas = ((await client.estimateContractGas({ account, ...call })) * 3n) / 2n;
    return queue(
      (nonce) => wallet.writeContract({ ...request, gas, nonce }),
      (hash) => client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS }),
    );
  };
  return { account, send };
}

if (command === "register") {
  const { account, send } = sender(PROBER_ACCOUNT, slot);
  const address = env("SCOREBOOK_ADDRESS") as Address;
  const hash = await send({ address, abi, functionName: "registerProber", value: BigInt(option("bond")) });
  console.log(`registered ${account.address} in ${hash}`);
} else if (command === "fund") {
  const { account: pool, send } = sender(POOL_ACCOUNT, 0);
  const address = env("SCOREBOOK_ADDRESS") as Address;
  const amount = BigInt(option("amount"));
  // The next epoch starts probing before this one ends: fund from the one after it.
  const next = (await client.readContract({ address, abi, functionName: "currentEpoch" })) + 2n;
  const targets = fundingPlan(mnemonic, slot, next, Number(values.epochs), Number(option("payers")), amount, randomInt);
  console.log(`pool ${pool.address}: ${amount} to each of ${targets.length} payers from epoch ${next}`);
  const usdc = env("USDC_SEPOLIA") as Address;
  const sent: PromiseSettledResult<unknown>[] = [];
  for (let i = 0; i < targets.length; i += FUND_BATCH) {
    const batch = targets.slice(i, i + FUND_BATCH);
    sent.push(
      ...(await Promise.allSettled(
        batch.map((to) => send({ address: usdc, abi: erc20Abi, functionName: "transfer", args: [to, amount] })),
      )),
    );
  }
  const failed = sent.filter((r) => r.status === "rejected");
  console.log(`${sent.length - failed.length} transfers sent, ${failed.length} failed`);
  if (failed.length > 0) throw failed[0].reason;
} else {
  await run();
}

async function run() {
  const { requests, shape } = JSON.parse(readFileSync(option("requests"), "utf8"));
  const providerNames = option("providers").split(",");
  const { account, send } = sender(PROBER_ACCOUNT, slot);
  const address = env("SCOREBOOK_ADDRESS") as Address;
  const universalResolverAddress = env("ENS_UNIVERSAL_RESOLVER") as Address;
  const limits = {
    network: `eip155:${sepolia.id}` as const,
    asset: env("USDC_SEPOLIA") as Address,
    maxPrice: BigInt(option("max-price")),
    timeoutMs: TIMEOUT_MS,
  };
  const read = (functionName: "commitDeadline" | "revealDeadline", epoch: bigint) =>
    client.readContract({ address, abi, functionName, args: [epoch] }).then(Number);

  const scoreBook: ScoreBook = {
    currentEpoch: () => client.readContract({ address, abi, functionName: "currentEpoch" }),
    assigned: (epoch) =>
      client.readContract({ address, abi, functionName: "assignedTo", args: [epoch, account.address] }),
    commitDeadline: (epoch) => read("commitDeadline", epoch),
    revealDeadline: (epoch) => read("revealDeadline", epoch),
    commit: async (epoch, provider, hash) => {
      await send({ address, abi, functionName: "commit", args: [epoch, provider, hash] });
    },
    reveal: async (epoch, provider, m, salt) => {
      const args = [epoch, provider, m.latencyP50, m.availabilityBps, m.schemaOk, salt];
      await send({ address, abi, functionName: "reveal", args });
    },
  };

  /** Endpoints are read live from each provider's own name. */
  async function endpointOf(provider: Address): Promise<string | null> {
    let failure: unknown;
    for (const name of providerNames) {
      try {
        const addr = await client.getEnsAddress({ name, universalResolverAddress });
        if (addr?.toLowerCase() !== provider.toLowerCase()) continue;
        const url = await client.getEnsText({ name, key: "agent-endpoint[mcp]", universalResolverAddress });
        // The provider chooses this URL: only https is followed.
        return url?.startsWith("https://") ? url : null;
      } catch (error) {
        failure = error;
      }
    }
    throw failure ?? new Error(`none of --providers resolves to ${provider}`);
  }

  const prober: Prober = {
    address: account.address,
    scoreBook,
    endpointOf,
    probe: async (endpoint, epoch, index) => {
      const from = payer(mnemonic, slot, epoch, index);
      // A payer that cannot pay would make the provider look unavailable: do not use it.
      const balance = await client
        .readContract({ address: limits.asset, abi: erc20Abi, functionName: "balanceOf", args: [from.address] })
        .catch(() => 0n);
      if (balance < limits.maxPrice) return null;
      return paidCall(endpoint, requests[randomInt(requests.length)], from, limits);
    },
    shape,
    callsPerProvider: Number(values.calls),
    timeoutMs: TIMEOUT_MS,
    marginSeconds: MARGIN_SECONDS,
    chainTime: () => client.getBlock().then((block) => Number(block.timestamp)),
    dishonest: values.dishonest,
    now: () => Date.now() / 1000,
    sleepUntil: (time) => delay(Math.max(0, time * 1000 - Date.now())),
    random: () => randomInt(2 ** 47) / 2 ** 47,
    salt: () => toHex(randomBytes(32)),
  };

  console.log(`prober ${account.address}${values.dishonest ? " (dishonest)" : ""}`);
  await runProber(
    prober,
    (epoch, reports, error) => {
      if (error) console.error(epoch, error);
      for (const report of reports) console.log(epoch, JSON.stringify(report));
    },
    values.once ? 1 : Infinity,
  );
}
