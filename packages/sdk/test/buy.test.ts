// Runs against a local anvil fork of Sepolia. The contracts' BuyerFixture script deploys RouteHook
// on the fork (with stand-ins for the score, ranking and alias contracts, so a snapshot exists at
// once) against the deployed PoolManager, Universal Router and USDC. Then a buyer pays in ETH
// through `buy`, the provider delivers, and the buyer co-signs the release.
import { type AddressInfo, createServer } from "node:net";
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import {
  type Address,
  type Hex,
  createPublicClient,
  createTestClient,
  createWalletClient,
  hashTypedData,
  http,
  parseAbi,
  parseEther,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { buy, hookAbi, release, signReceipt } from "../src/buy.ts";

// A free port from the OS, so parallel runs and other sessions' anvils never collide.
const PORT = await new Promise<number>((done) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    server.close(() => done(port));
  });
});
const LOCAL = `http://127.0.0.1:${PORT}`;
const CONTRACTS = fileURLToPath(new URL("../../../contracts", import.meta.url));
const SDK = fileURLToPath(new URL("..", import.meta.url));
const env = (key: string) => process.env[key] as string;

// Fresh keys, funded on the fork: anvil's well-known test accounts carry code on Sepolia (others
// have delegated them), so ETH sent back to them reverts.
const DEPLOYER_KEY = generatePrivateKey();
const PROVIDER_KEY = generatePrivateKey();
const CLI_BUYER_KEY = generatePrivateKey();
const PROVIDER = privateKeyToAccount(PROVIDER_KEY);
const BUYER = privateKeyToAccount(generatePrivateKey());

const extraAbi = parseAbi([
  "struct Record { address buyer; address provider; uint40 price; uint40 fee; uint16 pool; uint32 due; uint24 window; bytes32 requestHash; }",
  "function deliver(bytes32 id, Record r, bytes32 responseHash, bytes providerSig)",
  "function balanceOf(address account) view returns (uint256)",
  "function orderState(bytes32 id) view returns (uint8 status, uint32 time)",
]);
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);

const client = createPublicClient({ chain: sepolia, transport: http(LOCAL) });

describe("buy through the Universal Router on a Sepolia fork", { skip: !process.env.SEPOLIA_RPC_URL }, () => {
  let node: ChildProcess;
  let hook: Address;

  before(async () => {
    // a few blocks back: the upstream node can lag behind the latest block it reports
    const upstream = createPublicClient({ chain: sepolia, transport: http(env("SEPOLIA_RPC_URL")) });
    const block = (await upstream.getBlockNumber()) - 5n;
    node = spawn(
      "anvil",
      ["--fork-url", env("SEPOLIA_RPC_URL"), "--fork-block-number", String(block), "--port", String(PORT), "--silent"],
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

    const anvil = createTestClient({ mode: "anvil", chain: sepolia, transport: http(LOCAL) });
    for (const key of [DEPLOYER_KEY, PROVIDER_KEY, CLI_BUYER_KEY]) {
      await anvil.setBalance({ address: privateKeyToAccount(key).address, value: parseEther("10") });
    }
    await anvil.setBalance({ address: BUYER.address, value: parseEther("10") });

    const fixture = spawnSync(
      "forge",
      [
        "script",
        "test/route/fixtures/BuyerFixture.s.sol:BuyerFixture",
        "--sig",
        "fixture()",
        "--rpc-url",
        LOCAL,
        "--broadcast",
        "--slow",
      ],
      {
        cwd: CONTRACTS,
        encoding: "utf8",
        env: { ...process.env, FIXTURE_DEPLOYER_KEY: DEPLOYER_KEY, FIXTURE_PROVIDER_KEY: PROVIDER_KEY },
      },
    );
    const match = /HOOK (0x[0-9a-fA-F]{40})/.exec(fixture.stdout ?? "");
    assert.ok(match, `fixture failed:\n${(fixture.stdout ?? "").slice(-2000)}`);
    hook = match[1] as Address;
  });

  after(() => {
    node?.kill();
  });

  test("buy pays in ETH, gets one ticket, and the release pays the provider", async () => {
    const bought = await buy({
      rpcUrl: LOCAL,
      chain: sepolia,
      account: BUYER,
      hook,
      universalRouter: env("UNIVERSAL_ROUTER") as Address,
      intent: "swap-eth-usd",
      request: '{"intent":"swap-eth-usd","amountIn":"1000000000000000000"}',
      maxEth: parseEther("0.001"),
    });

    // the id is the EIP-712 digest of the signed order
    const expected = hashTypedData({
      domain: { name: "Ether8 RouteHook", version: "1", chainId: sepolia.id, verifyingContract: hook },
      types: {
        Order: [
          { name: "buyer", type: "address" },
          { name: "intentNode", type: "bytes32" },
          { name: "maxPrice", type: "uint256" },
          { name: "requestHash", type: "bytes32" },
          { name: "deadline", type: "uint256" },
          { name: "nonce", type: "uint256" },
        ],
      },
      primaryType: "Order",
      message: bought.order,
    });
    assert.equal(bought.orderId, expected);
    assert.equal(bought.provider, PROVIDER.address);
    assert.equal(bought.record.price, 10_000n);
    assert.equal(bought.record.fee, 1000n);

    // one ticket
    const key = await client.readContract({ address: hook, abi: hookAbi, functionName: "poolKey", args: ["swap-eth-usd"] });
    const usdc = await client.readContract({ address: hook, abi: hookAbi, functionName: "USDC" });
    const ticket = key.currency0.toLowerCase() === usdc.toLowerCase() ? key.currency1 : key.currency0;
    assert.equal(await client.readContract({ address: ticket, abi: erc20, functionName: "balanceOf", args: [BUYER.address] }), 1n);

    // the provider delivers, the buyer co-signs, the provider is owed the price
    const responseHash = "0x" + "ab".repeat(32) as Hex;
    const providerSignature = await signReceipt({
      chain: sepolia,
      account: PROVIDER,
      hook,
      orderId: bought.orderId,
      record: bought.record,
      responseHash,
    });
    const wallet = createWalletClient({ account: PROVIDER, chain: sepolia, transport: http(LOCAL) });
    const delivered = await wallet.writeContract({
      address: hook,
      abi: extraAbi,
      functionName: "deliver",
      args: [
        bought.orderId,
        { ...bought.record, price: Number(bought.record.price), fee: Number(bought.record.fee) },
        responseHash,
        providerSignature,
      ],
    });
    assert.equal((await client.waitForTransactionReceipt({ hash: delivered })).status, "success");

    await release({
      rpcUrl: LOCAL,
      chain: sepolia,
      account: BUYER,
      hook,
      orderId: bought.orderId,
      record: bought.record,
      responseHash,
      providerSignature,
    });
    const [status] = await client.readContract({ address: hook, abi: extraAbi, functionName: "orderState", args: [bought.orderId] });
    assert.equal(status, 4); // Released
    assert.equal(
      await client.readContract({ address: hook, abi: extraAbi, functionName: "balanceOf", args: [PROVIDER.address] }),
      10_000n,
    );
  });

  /** Runs the CLI as the CLI buyer; returns its exit status and output. */
  function cli(args: string[], rpc = LOCAL) {
    return spawnSync(
      "node",
      ["src/cli.ts", ...args, "--hook", hook, "--rpc", rpc, "--router", env("UNIVERSAL_ROUTER")],
      { cwd: SDK, encoding: "utf8", env: { ...process.env, BUYER_PRIVATE_KEY: CLI_BUYER_KEY } },
    );
  }

  function cliBuy() {
    const out = cli(["buy", "--intent", "swap-eth-usd", "--request", `{"n":"${Math.random()}"}`, "--max-eth", "0.001"]);
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout) as { orderId: Hex; provider: Address; record: { buyer: Address } };
  }

  const status = async (id: Hex) =>
    (await client.readContract({ address: hook, abi: extraAbi, functionName: "orderState", args: [id] }))[0];

  test("the CLI disputes a delivery", async () => {
    const bought = cliBuy();
    const record = JSON.parse(JSON.stringify(bought.record));
    const responseHash = ("0x" + "cd".repeat(32)) as Hex;
    const full = { ...record, price: Number(record.price), fee: Number(record.fee) };
    const signature = await signReceipt({
      chain: sepolia,
      account: PROVIDER,
      hook,
      orderId: bought.orderId,
      record: { ...record, price: BigInt(record.price), fee: BigInt(record.fee) },
      responseHash,
    });
    const wallet = createWalletClient({ account: PROVIDER, chain: sepolia, transport: http(LOCAL) });
    const hash = await wallet.writeContract({
      address: hook,
      abi: extraAbi,
      functionName: "deliver",
      args: [bought.orderId, full, responseHash, signature],
    });
    await client.waitForTransactionReceipt({ hash });
    const disputed = cli(["dispute", "--order", bought.orderId, "--record", JSON.stringify(bought.record)]);
    assert.equal(disputed.status, 0, disputed.stderr);
    assert.equal(await status(bought.orderId), 3); // Disputed
  });

  // last: the refund's penalty leaves the only provider's bond short, which freezes it
  test("the CLI buys, and refunds an order nobody delivered", async () => {
    const bought = cliBuy();
    assert.equal(bought.provider, PROVIDER.address);
    assert.equal(bought.record.buyer, privateKeyToAccount(CLI_BUYER_KEY).address);
    const record = JSON.stringify(bought.record);

    const early = cli(["refund", "--order", bought.orderId, "--record", record]);
    assert.notEqual(early.status, 0);
    const anvil = createTestClient({ mode: "anvil", chain: sepolia, transport: http(LOCAL) });
    await anvil.increaseTime({ seconds: 121 });
    await anvil.mine({ blocks: 1 });
    const refunded = cli(["refund", "--order", bought.orderId, "--record", record]);
    assert.equal(refunded.status, 0, refunded.stderr);
    assert.equal(await status(bought.orderId), 5); // Refunded
  });

  test("a failing call does not print the RPC URL", () => {
    const secret = "do-not-print-this-key";
    const out = cli(["buy", "--intent", "swap-eth-usd", "--request", "x", "--max-eth", "0.001"], `http://127.0.0.1:1/${secret}`);
    assert.notEqual(out.status, 0);
    assert.ok(!out.stderr.includes(secret), out.stderr);
    assert.ok(!out.stdout.includes(secret));
  });
});
