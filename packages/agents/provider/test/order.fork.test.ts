// Routed orders end to end on a local anvil fork of Sepolia, against the real RouteHook: buyers pay
// through `buy`, providers deliver through their own endpoint or the watcher, buyers fetch, release,
// dispute or are refunded, and the replayer then recomputes every assignment from the events.
// The contracts' BuyerFixture deploys the hook with stand-ins for scores and ranking, which lets
// the test publish rankings itself. Needs forge and SEPOLIA_RPC_URL.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { type AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type Address,
  type Hex,
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  http,
  keccak256,
  parseAbi,
  parseEther,
  toHex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { readEvents } from "../../../replayer/src/read.ts";
import { replay } from "../../../replayer/src/replay.ts";
import { buy, fetchDelivery, refund, release } from "../../../sdk/src/buy.ts";
import { broadcaster } from "../src/chain.ts";
import { delivery } from "../src/deliver.ts";
import { hookOrders, routeHookAbi } from "../src/hook.ts";
import { quoter } from "../src/quote.ts";
import { providerServer } from "../src/server.ts";
import { watcher } from "../src/watch.ts";
import { paddedGas } from "../../src/wallet.ts";

const PORT = 8603;
const LOCAL = `http://127.0.0.1:${PORT}`;
// another checkout's, where this one has no contract libraries
const CONTRACTS = process.env.CONTRACTS_DIR ?? fileURLToPath(new URL("../../../../contracts", import.meta.url));
const INTENT = "swap-eth-usd";
const env = (key: string) => process.env[key] as Address;
const KEY = keccak256(toHex(INTENT));

const stands = parseAbi([
  "function RANKER() view returns (address)",
  "function SCORES() view returns (address)",
  "function currentEpoch() view returns (uint64)",
  "function setEpoch(uint64 epoch)",
  "function publish(bytes32 intent, uint64 epoch, address[] providers, uint32[] weights)",
  "function sync(string intent)",
  "function optOut(string intent)",
]);

describe("routed orders on a Sepolia fork", { skip: !process.env.SEPOLIA_RPC_URL }, () => {
  const client = createPublicClient({ chain: sepolia, transport: http(LOCAL), pollingInterval: 100 });
  const anvil = createTestClient({ mode: "anvil", chain: sepolia, transport: http(LOCAL) });
  const wallet = createWalletClient({ chain: sepolia, transport: http(LOCAL) });
  const deployerKey = generatePrivateKey();
  const providerKeys = [generatePrivateKey(), generatePrivateKey(), generatePrivateKey()];
  const [deployer, alpha, beta, gamma] = [deployerKey, ...providerKeys].map((key) => privateKeyToAccount(key));
  const providers = [alpha, beta, gamma];
  const buyer = privateKeyToAccount(generatePrivateKey());
  const relayer = privateKeyToAccount(generatePrivateKey());
  const servers: ReturnType<typeof providerServer>[] = [];
  const endpoints = new Map<Address, string>();
  let node: ChildProcess;
  let heartbeat: NodeJS.Timeout;
  let hook: Address;
  let deployedAt: bigint;

  const send = async (account: typeof deployer, address: Address, functionName: string, args: readonly unknown[] = []) => {
    const hash = await wallet.writeContract({
      account,
      address,
      abi: [...stands, ...routeHookAbi] as never,
      functionName: functionName as never,
      args: args as never,
      gas: 3_000_000n,
    });
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success", functionName);
  };

  before(async () => {
    const upstream = createPublicClient({ chain: sepolia, transport: http(env("SEPOLIA_RPC_URL")) });
    const fork = (await upstream.getBlockNumber()) - 5n;
    node = spawn(
      "anvil",
      ["--fork-url", env("SEPOLIA_RPC_URL"), "--fork-block-number", String(fork), "--port", String(PORT), "--silent"],
      { stdio: "ignore" },
    );
    for (let i = 0; ; i++) {
      try {
        await client.getBlockNumber();
        break;
      } catch (error) {
        if (i > 150) throw error;
        await new Promise((done) => setTimeout(done, 200));
      }
    }
    deployedAt = fork;
    // A receipt asked for just before its block is mined is only asked for again at a later block,
    // which a node mining on demand never produces by itself.
    heartbeat = setInterval(() => void anvil.mine({ blocks: 1 }).catch(() => {}), 1000);
    for (const account of [deployer, ...providers, buyer, relayer]) {
      await anvil.setBalance({ address: account.address, value: parseEther("10") });
    }
    const fixture = spawnSync(
      "forge",
      ["script", "test/route/fixtures/BuyerFixture.s.sol:BuyerFixture", "--sig", "fixture()", "--rpc-url", LOCAL, "--broadcast", "--slow"],
      {
        cwd: CONTRACTS,
        encoding: "utf8",
        env: { ...process.env, FIXTURE_DEPLOYER_KEY: deployerKey, FIXTURE_PROVIDER_KEY: providerKeys[0] },
      },
    );
    const match = /HOOK (0x[0-9a-fA-F]{40})/.exec(fixture.stdout ?? "");
    assert.ok(match, `fixture failed:\n${(fixture.stdout ?? "").slice(-2000)}`);
    hook = match[1] as Address;

    const holder = env("ROOT_NAME_OWNER");
    await anvil.impersonateAccount({ address: holder });
    await anvil.setBalance({ address: holder, value: parseEther("1") });
    for (const provider of [beta, gamma]) await join(provider);
    await rank([alpha.address, beta.address, gamma.address], [5000, 3000, 2000]);

    // each provider's service, delivering from its own key as the deployed one does
    const quote = quoter(client, env("V4_QUOTER"), env("USDC_SEPOLIA"));
    for (const [i, account] of providers.entries()) {
      const label = ["alpha", "beta", "gamma"][i];
      const transactions = broadcaster(client, sepolia, account);
      const orders = hookOrders(client, hook, async (args) => {
        const call = { address: hook, abi: routeHookAbi, functionName: "deliver", args } as const;
        const gas = await paddedGas(client, { account, ...call });
        return transactions.send(hook, encodeFunctionData(call), gas);
      }, deployedAt);
      const server = providerServer({
        label,
        account,
        chainId: sepolia.id,
        requirements: {} as never,
        settlement: {} as never,
        quote,
        replayMs: 1000,
        dropMs: 1000,
        deliver: delivery({ label, account, chainId: sepolia.id, hook, orders, quote }),
      });
      servers.push(server);
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      endpoints.set(account.address, `http://127.0.0.1:${(server.address() as AddressInfo).port}/agents/${label}/mcp`);
    }
  });

  after(() => {
    clearInterval(heartbeat);
    servers.forEach((server) => server.close());
    node?.kill();
  });

  /** Opt in, or top the bond up, with USDC from the deployer's holding. */
  async function join(provider: typeof alpha) {
    const usdc = env("USDC_SEPOLIA");
    const { providerBond } = await client.readContract({ address: hook, abi: routeHookAbi, functionName: "ruleOf", args: [INTENT, 1] });
    for (const [account, functionName, args] of [
      [env("ROOT_NAME_OWNER"), "transfer", [provider.address, providerBond]],
      [provider, "approve", [hook, providerBond]],
    ] as const) {
      const hash = await wallet.writeContract({ account, address: usdc, abi: erc20Abi, functionName, args });
      await client.waitForTransactionReceipt({ hash });
    }
    await send(provider, hook, "optIn", [INTENT, 1]);
  }

  /** A new epoch with this ranking, and the hook's snapshot of it. */
  async function rank(ranked: Address[], weights: number[]) {
    const ranker = await client.readContract({ address: hook, abi: stands, functionName: "RANKER" });
    const scores = await client.readContract({ address: hook, abi: stands, functionName: "SCORES" });
    const epoch = (await client.readContract({ address: scores, abi: stands, functionName: "currentEpoch" })) + 1n;
    await send(deployer, scores, "setEpoch", [epoch]);
    await send(deployer, ranker, "publish", [KEY, epoch, ranked, weights]);
    await send(deployer, hook, "sync", [INTENT]);
  }

  const request = (n: number) =>
    JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call", params: { name: "quote_swap", arguments: { amountInWei: String(10 ** 12 + n) } } });
  let bought = 0;
  const purchase = () =>
    buy({
      rpcUrl: LOCAL,
      chain: sepolia,
      account: buyer,
      hook,
      universalRouter: env("UNIVERSAL_ROUTER"),
      intent: INTENT,
      request: request(++bought),
      maxEth: parseEther("0.001"),
    });
  const status = async (orderId: Hex) =>
    (await client.readContract({ address: hook, abi: routeHookAbi, functionName: "orderState", args: [orderId] }))[0];
  const fetchFrom = (order: Awaited<ReturnType<typeof purchase>>) =>
    fetchDelivery({ endpoint: endpoints.get(order.provider)!, chain: sepolia, hook, orderId: order.orderId, record: order.record });
  const confirm = () => anvil.mine({ blocks: 2 });

  test("a buyer fetches the provider's answer, which delivers it, and releases", async () => {
    const order = await purchase();
    await confirm();
    const fetched = await fetchFrom(order);
    assert.ok(BigInt(JSON.parse(fetched.response).result.structuredContent.amountOut) > 0n);
    await confirm();
    assert.equal(await status(order.orderId), 2);
    // asked again, after delivery and later blocks: the same bytes and signature
    assert.deepEqual(await fetchFrom(order), fetched);
    await release({
      rpcUrl: LOCAL,
      chain: sepolia,
      account: buyer,
      hook,
      orderId: order.orderId,
      record: order.record,
      responseHash: fetched.responseHash,
      providerSignature: fetched.providerSignature,
    });
    assert.equal(await status(order.orderId), 4);
  });

  test("orders skip a provider whose bond is reserved, and the watcher delivers what nobody fetches", async () => {
    // Each bond reserves 9 undelivered orders. Alpha, with half the weight, fills up first.
    const open: Awaited<ReturnType<typeof purchase>>[] = [];
    for (let i = 0; i < 24; i++) open.push(await purchase());
    await confirm();
    const quote = quoter(client, env("V4_QUOTER"), env("USDC_SEPOLIA"));
    const orders = hookOrders(client, hook, async (args) => {
      const hash = await wallet.writeContract({ account: relayer, address: hook, abi: routeHookAbi, functionName: "deliver", args, gas: 500_000n });
      await client.waitForTransactionReceipt({ hash });
    }, deployedAt);
    const reported: string[] = [];
    const tick = watcher({
      orders,
      deliveries: new Map(
        providers.map((account, i) => [
          account.address,
          delivery({ label: ["alpha", "beta", "gamma"][i], account, chainId: sepolia.id, hook, orders, quote }),
        ]),
      ),
      routed: async () => open.map((o) => ({ orderId: o.orderId, provider: o.provider })),
      claim: async (orderId, record) => send(relayer, hook, "claimAfterWindow", [orderId, record]),
      report: (line) => void reported.push(line),
      start: deployedAt,
    });
    // the last two are left to run out of time
    const kept = open.splice(-2);
    await tick();
    for (const order of open) assert.equal(await status(order.orderId), 2, reported.join("\n").slice(-1500));
    await anvil.increaseTime({ seconds: 700 });
    await anvil.mine({ blocks: 1 });
    await tick();
    for (const order of open) assert.equal(await status(order.orderId), 4);
    for (const order of kept) {
      await refund({ rpcUrl: LOCAL, chain: sepolia, account: buyer, hook, orderId: order.orderId, record: order.record });
      assert.equal(await status(order.orderId), 5);
    }
  });

  test("a new snapshot, an opt-out, and the replayer agreeing with every assignment", async () => {
    // the penalties froze providers: top them up
    for (const provider of providers) await join(provider);
    await rank([beta.address, alpha.address, gamma.address], [6000, 3000, 1000]);
    for (let i = 0; i < 6; i++) await purchase();
    await send(beta, hook, "optOut", [INTENT]);
    for (let i = 0; i < 6; i++) await purchase();
    await rank([alpha.address, gamma.address], [7000, 3000]);
    for (let i = 0; i < 6; i++) await purchase();

    const events = await readEvents(client, { hook }, deployedAt, await client.getBlockNumber());
    // the stand-in ranker emits no `Published`
    const result = replay(events, { published: false });
    assert.deepEqual(result.mismatches, []);
    assert.equal(result.orders, bought);
    // the fixture's, then one per ranking here
    assert.equal(result.syncs, 4);
    // the case that matters was reached: some order left a member out for its bond
    const routed = events.filter((e) => e.name === "Routed");
    assert.ok(routed.some((e) => Number(e.args.inactiveMask) !== 0));
    assert.ok(events.some((e) => e.name === "Frozen"));

    // and it does tell a difference
    const tampered = events.map((e) =>
      e === routed[7] ? { ...e, args: { ...e.args, provider: providers.find((p) => p.address !== e.args.provider)!.address } } : e,
    );
    assert.notDeepEqual(replay(tampered, { published: false }).mismatches, []);
  });
});
