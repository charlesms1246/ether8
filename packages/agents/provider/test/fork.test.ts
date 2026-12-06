// End to end on a local anvil fork of Sepolia: the prober's own paid call and timeout, 12 second
// blocks, real USDC and the real v4 pools, the transfer submitted by the provider itself.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { type AddressInfo, createServer as freePortServer } from "node:net";
import { after, before, describe, test } from "node:test";
import { type Address, createPublicClient, createTestClient, createWalletClient, erc20Abi, http, parseAbi, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { paidCall } from "../../src/call.ts";
import { matchesShape } from "../../src/measure.ts";
import { fundedBy, selfSettlement } from "../src/chain.ts";
import { quoter } from "../src/quote.ts";
import { providerServer } from "../src/server.ts";

// A free port from the OS, so parallel runs and other sessions' anvils never collide.
const PORT = await new Promise<number>((done) => {
  const server = freePortServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    server.close(() => done(port));
  });
});
const transport = http(`http://127.0.0.1:${PORT}`);
const env = (key: string) => process.env[key] as Address;

describe("provider on a Sepolia fork", { skip: !process.env.SEPOLIA_RPC_URL }, () => {
  // polls often, so that receipts are seen soon after their block
  const client = createPublicClient({ chain: sepolia, transport, pollingInterval: 500 });
  const anvil = createTestClient({ mode: "anvil", chain: sepolia, transport });
  const wallet = createWalletClient({ chain: sepolia, transport });
  const provider = privateKeyToAccount(generatePrivateKey());
  const buyers = Array.from({ length: 4 }, () => privateKeyToAccount(generatePrivateKey()));
  const [buyer] = buyers;
  let node: ChildProcess;
  let server: ReturnType<typeof providerServer>;
  let url: string;

  const balance = (of: Address) =>
    client.readContract({ address: env("USDC_SEPOLIA"), abi: erc20Abi, functionName: "balanceOf", args: [of] });

  before(async () => {
    node = spawn("anvil", ["--fork-url", process.env.SEPOLIA_RPC_URL!, "--port", String(PORT), "--silent"], {
      stdio: "ignore",
    });
    for (let i = 0; ; i++) {
      try {
        await client.getBlockNumber();
        break;
      } catch (error) {
        if (i > 100) throw error;
        await new Promise((done) => setTimeout(done, 200));
      }
    }
    // A receipt asked for just before its block is mined is only asked for again at a later block,
    // which a node mining on demand never produces by itself.
    const heartbeat = setInterval(() => void anvil.mine({ blocks: 1 }).catch(() => {}), 1000);
    // the deployer holds test USDC: move some to a fresh buyer
    const holder = env("ROOT_NAME_OWNER");
    await anvil.impersonateAccount({ address: holder });
    await anvil.setBalance({ address: holder, value: parseEther("1") });
    await anvil.setBalance({ address: provider.address, value: parseEther("0.02") });
    for (const to of buyers) {
      const hash = await wallet.writeContract({
        account: holder,
        address: env("USDC_SEPOLIA"),
        abi: erc20Abi,
        functionName: "transfer",
        args: [to.address, 5000n],
      });
      await client.waitForTransactionReceipt({ hash });
    }

    const [name, version] = await Promise.all([
      client.readContract({ address: env("USDC_SEPOLIA"), abi: erc20Abi, functionName: "name" }),
      client.readContract({
        address: env("USDC_SEPOLIA"),
        abi: parseAbi(["function version() view returns (string)"]),
        functionName: "version",
      }),
    ]);
    server = providerServer({
      label: "alpha",
      account: provider,
      chainId: sepolia.id,
      requirements: {
        scheme: "exact",
        network: "eip155:11155111",
        asset: env("USDC_SEPOLIA"),
        amount: "1000",
        payTo: provider.address,
        maxTimeoutSeconds: 60,
        extra: { name, version },
      },
      settlement: selfSettlement(client, sepolia, provider),
      quote: quoter(client, env("V4_QUOTER"), env("USDC_SEPOLIA")),
      replayMs: 60_000,
      dropMs: 60_000,
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/agents/alpha/mcp`;
    clearInterval(heartbeat);
    // from here on blocks come as slowly as on Sepolia
    await anvil.setAutomine(false);
    await anvil.setIntervalMining({ interval: 12 });
  });

  after(() => {
    server?.close();
    node?.kill();
  });

  const request = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "quote_swap", arguments: { amountInWei: "1000000000000000" } },
  };
  const limits = () => ({
    network: "eip155:11155111" as const,
    asset: env("USDC_SEPOLIA"),
    maxPrice: 1000n,
    // the prober's own
    timeoutMs: 10_000,
  });

  /** Wait until the provider has no transaction pending. */
  const mined = async () => {
    // a few blocks: a transfer still pending after that is stuck
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const [pending, latest] = await Promise.all(
        (["pending", "latest"] as const).map((blockTag) =>
          client.getTransactionCount({ address: provider.address, blockTag }),
        ),
      );
      if (pending === latest) return;
      await new Promise((done) => setTimeout(done, 500));
    }
    assert.fail("the provider's transactions were not mined");
  };
  const sentByProvider = () => client.getTransactionCount({ address: provider.address, blockTag: "pending" });

  test("calls are answered with a live quote within the prober's timeout, and each is paid", async () => {
    const samples = await Promise.all(buyers.map((b) => paidCall(url, request, b, limits())));
    assert.deepEqual(samples.map((s) => s.ok), [true, true, true, true]);
    assert.ok(samples.every((s) => s.latencyMs < 10_000));
    assert.ok(matchesShape(samples[0].body, { jsonrpc: "string", result: "object" }));
    assert.ok(BigInt((samples[0].body as any).result.structuredContent.amountOut) > 0n);
    await mined();
    assert.equal(await balance(provider.address), 4000n);
    assert.equal(await balance(buyer.address), 4000n);
  });

  test("one payment sent many times, or many payments from one price, cost one transaction", async () => {
    // a buyer holding exactly one price
    const poor = privateKeyToAccount(generatePrivateKey());
    const holder = env("ROOT_NAME_OWNER");
    const hash = await wallet.writeContract({
      account: holder,
      address: env("USDC_SEPOLIA"),
      abi: erc20Abi,
      functionName: "transfer",
      args: [poor.address, 1000n],
    });
    await client.waitForTransactionReceipt({ hash });

    let before = await sentByProvider();
    // many authorizations at once
    const many = await Promise.all(Array.from({ length: 10 }, () => paidCall(url, request, poor, limits())));
    assert.equal(many.filter((s) => s.ok).length, 1);
    await mined();
    assert.equal((await sentByProvider()) - before, 1);

    // one authorization, ten different bodies
    before = await sentByProvider();
    let header: string | undefined;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      const sent = headers.get("payment-signature");
      if (sent) {
        header = sent;
        return new Response("{}", { status: 500 });
      }
      return realFetch(input, init);
    };
    try {
      await paidCall(url, request, buyers[1], limits());
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.ok(header);
    const replies = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        fetch(url, {
          method: "POST",
          headers: { "payment-signature": header! },
          body: JSON.stringify({ ...request, id: i }),
        }),
      ),
    );
    assert.equal(replies.filter((r) => r.status === 200).length, 1);
    await mined();
    assert.equal((await sentByProvider()) - before, 1);
    assert.equal(await balance(provider.address), 6000n);
  });

  test("a payer is held until its transfer is mined, then served again", async () => {
    const again = buyers[2];
    await mined();
    assert.equal((await paidCall(url, request, again, limits())).ok, true);
    assert.equal((await paidCall(url, request, again, limits())).ok, false);
    await mined();
    // the receipt is looked up by the next request itself
    assert.equal((await paidCall(url, request, again, limits())).ok, true);
    await mined();
    assert.equal(await balance(provider.address), 8000n);
  });

  test("the funding heuristic recognises who the pool funded", async () => {
    const isProbe = fundedBy(client, env("USDC_SEPOLIA"), env("ROOT_NAME_OWNER"));
    assert.equal(await isProbe(buyer.address), true);
    assert.equal(await isProbe(provider.address), false);
  });
});
