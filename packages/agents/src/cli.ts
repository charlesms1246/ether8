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
import { type Address, createPublicClient, erc20Abi, http, parseAbi, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { type Funds, POOL_ACCOUNT, PROBER_ACCOUNT, fundingPlan, funded, paidCall, payer, topUp } from "./call.ts";
import { type Prober, type ScoreBook, runProber } from "./prober.ts";
import { revertName } from "./keeper.ts";
import { contractSender } from "./wallet.ts";

const abi = parseAbi([
  "function registerProber() payable",
  "function currentEpoch() view returns (uint64)",
  "function assignedTo(uint64 epoch, address prober) view returns (address[])",
  "function commitDeadline(uint64 epoch) view returns (uint64)",
  "function revealDeadline(uint64 epoch) view returns (uint64)",
  "function commit(uint64 epoch, address provider, bytes32 commitment)",
  "function reveal(uint64 epoch, address provider, uint32 latencyP50, uint16 availabilityBps, bool schemaOk, bytes32 salt)",
  "error NotReady()",
  "error AlreadyRevealed()",
]);

const TIMEOUT_MS = 10_000;
const MARGIN_SECONDS = 30;
// Transfers prepared at once when funding, to stay within the RPC's rate limits.
const FUND_BATCH = 20;
// How long funding waits for the pool's transactions to be mined.
const IDLE_CHECKS = 30;
const IDLE_PAUSE_MS = 6_000;
// A probe that finds its payer unfunded waits less: the round's window is closing.
const PROBE_IDLE_CHECKS = 4;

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

/** A mnemonic account with the queue its transactions go through. */
function sender(accountIndex: number, addressIndex: number) {
  const account = mnemonicToAccount(mnemonic, { accountIndex, addressIndex });
  return { account, send: contractSender(client, transport, sepolia, account) };
}

let poolSend: ReturnType<typeof sender>["send"] | undefined;

/** Transfers of `amount` USDC from the pool, each once nothing of the pool's is still on its way. */
function poolFunds(amount: bigint, checks: number): Funds {
  const { account: pool, send } = sender(POOL_ACCOUNT, 0);
  poolSend ??= send;
  const usdc = env("USDC_SEPOLIA") as Address;
  return {
    async idle() {
      for (let i = 0; i < checks; i++) {
        const [mined, pending] = await Promise.all(
          (["latest", "pending"] as const).map((blockTag) =>
            client.getTransactionCount({ address: pool.address, blockTag }),
          ),
        );
        if (pending <= mined) return;
        await delay(IDLE_PAUSE_MS);
      }
      throw new Error("the pool still has transactions on their way");
    },
    balance: (of) => client.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [of] }),
    transfer: (to) => poolSend!({ address: usdc, abi: erc20Abi, functionName: "transfer", args: [to, amount] }),
  };
}

if (command === "register") {
  const { account, send } = sender(PROBER_ACCOUNT, slot);
  const address = env("SCOREBOOK_ADDRESS") as Address;
  const hash = await send({ address, abi, functionName: "registerProber", value: BigInt(option("bond")) });
  console.log(`registered ${account.address} in ${hash}`);
} else if (command === "fund") {
  const { account: pool } = sender(POOL_ACCOUNT, 0);
  const address = env("SCOREBOOK_ADDRESS") as Address;
  const amount = BigInt(option("amount"));
  // The next epoch starts probing before this one ends: fund from the one after it.
  const next = (await client.readContract({ address, abi, functionName: "currentEpoch" })) + 2n;
  const targets = fundingPlan(mnemonic, slot, next, Number(values.epochs), Number(option("payers")), amount, randomInt);
  console.log(`pool ${pool.address}: ${amount} to each of ${targets.length} payers from epoch ${next}`);
  const funds = poolFunds(amount, IDLE_CHECKS);
  const result = await topUp(targets, amount, funds, FUND_BATCH);
  console.log(`${result.sent} transfers sent, ${result.unfunded.length} payers left unfunded`);
  if (result.unfunded.length > 0) throw result.error;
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
      try {
        await send({ address, abi, functionName: "reveal", args });
      } catch (error) {
        // an earlier attempt was mined although its receipt never came
        if (revertName(error) !== "AlreadyRevealed") throw error;
      }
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
      if ((await funded(from.address, limits.maxPrice, poolFunds(limits.maxPrice, PROBE_IDLE_CHECKS))) < limits.maxPrice) {
        return null;
      }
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
