// The bid path against the real contracts, on a local fork of Sepolia: a sale is opened on the
// deployed SponsoredMarket (the auction comes from the real CCA factory, the rules go to the real
// EligibilityHook), then every sale tool is used as an agent would, and what it prepares is sent.
// Nothing is sent to Sepolia. Opt-in: needs anvil, and SEPOLIA_RPC_URL, ROUTE_HOOK,
// ENS_UNIVERSAL_RESOLVER, UNIVERSAL_ROUTER, ERC8004_IDENTITY_REGISTRY and ETHER8_FROM_BLOCK (load
// .env; no secret is read). The market's owner is impersonated, and so is a provider, to list a fresh
// bidding account on its resolver, as a provider's operator would; the accounts that bid sign.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { after, before, describe, test } from "node:test";
import { consentHash } from "@ether8/ensip28";
import {
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  createTestClient,
  createWalletClient,
  decodeAbiParameters,
  decodeErrorResult,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  keccak256,
  parseAbi,
  parseEther,
  toBytes,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import * as abi from "../src/abi.ts";
import { configFromEnv } from "../src/config.ts";
import { createConnector } from "../src/server.ts";

const NEEDED = ["SEPOLIA_RPC_URL", "ROUTE_HOOK", "ENS_UNIVERSAL_RESOLVER", "UNIVERSAL_ROUTER", "ERC8004_IDENTITY_REGISTRY", "ETHER8_FROM_BLOCK"];
const hasAnvil = spawnSync("anvil", ["--version"]).status === 0;
const ready = hasAnvil && NEEDED.every((k) => process.env[k]);
const env = (k: string) => process.env[k] as string;

const INTENT = "swap-eth-usd";
const KEY = keccak256(toBytes(INTENT));
const ONE = 1n << 96n;
const TICK = ONE / 10_000n;
// small, so the test USDC goes far: at the floor the 100 units are worth 1 USDC, which two bids of 2 USDC together oversubscribe
const terms = { units: 100n * 10n ** 6n, floorPrice: 100n * TICK, tickSpacing: TICK, requiredRaised: 500_000n, cap: 2_000_000n, minBid: 200_000n, probationEpochs: 1n };
/** The most blocks a sale runs in these tests; fewer if the epoch is nearly over. Each block is 12 s on the fork's clock. */
const MAX_BLOCKS = 14n;
const MIN_BLOCKS = 10n;
const GAS = 8_000_000n;
const FEE = 50_000_000_000n; // well above the fork's base fee, so no transaction waits unmined

const marketOwnerAbi = parseAbi([
  "function owner() view returns (address)",
  "function open(string intent, (uint128 units, uint256 floorPrice, uint256 tickSpacing, uint128 requiredRaised, uint128 cap, uint128 minBid, uint64 probationEpochs) terms, uint64 endBlock, uint64 claimBlock) returns (address)",
]);
const scoresAbi = parseAbi([
  "function currentEpoch() view returns (uint64)",
  "function lastClosed() view returns (uint64)",
  "function EPOCH_SECONDS() view returns (uint32)",
  "function close(uint64 epoch)",
]);
const resolverAbi = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes)",
  "function data(bytes32 node, string key) view returns (bytes)",
  "function setData(bytes name, string key, bytes value)",
]);
const wrapperAbi = parseAbi(["error ValidationHookCallFailed(bytes reason)", "error InvalidAmount()"]);
const units = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const knownErrors = parseAbi([
  "error AlreadyOpen()", "error NoSale()", "error ScoresNotReady()", "error InvalidSchedule()", "error InvalidTerms()", "error TooEarly()", "error NotNext(uint64 expected)",
  "error OwnableUnauthorizedAccount(address account)", "error ValidationHookCallFailed(bytes reason)",
]);

/** The name of a revert, from whatever data the node gave. */
function why(error: unknown): string {
  let e = error as { data?: Hex | { data?: Hex }; cause?: unknown; shortMessage?: string } | undefined;
  while (e) {
    const data = typeof e.data === "string" ? e.data : e.data?.data;
    if (data) {
      try {
        return decodeErrorResult({ abi: [...knownErrors, ...abi.eligibility], data }).errorName;
      } catch {
        return `undecoded ${data.slice(0, 10)}`;
      }
    }
    e = e.cause as typeof e;
  }
  return (error as { shortMessage?: string })?.shortMessage ?? String(error);
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const { port } = server.address() as { port: number };
  await new Promise((done) => server.close(done));
  return port;
}

describe("a sponsored sale on a Sepolia fork, through the connector", { skip: !ready }, () => {
  let node: ChildProcess;
  let local = "";
  let client: PublicClient;
  let anvil: ReturnType<typeof createTestClient>;
  let connector: ReturnType<typeof createConnector>;
  const operator = privateKeyToAccount(generatePrivateKey()); // a provider's bidding account, once listed
  const second = privateKeyToAccount(generatePrivateKey()); // another account of the same provider, bidding lower
  const stranger = privateKeyToAccount(generatePrivateKey()); // an account no provider lists
  let provider: Address;
  let market: Address;
  let usdc: Address;
  let marketOwner: Address;
  let usdcHolder: Address;
  let auction: Address;
  let endBlock: bigint;
  let claimBlock: bigint;

  const rpc = async <T>(method: string, params: unknown[] = []) =>
    ((await (await fetch(local, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as { result: T }).result;
  const call = async (name: string, input: Record<string, unknown>) => (await connector.call(name, input)).structuredContent as Record<string, any>;
  const mineTo = async (block: bigint) => {
    const head = await client.getBlockNumber();
    if (block > head) await anvil.mine({ blocks: Number(block - head), interval: 12 });
  };

  /** Waits for a receipt; a transaction anvil left in its pool is mined by hand, and said so. */
  async function confirm(hash: Hex) {
    return client.waitForTransactionReceipt({ hash, timeout: 20_000 }).catch(async () => {
      console.log(`# not mined in 20 s, pool ${JSON.stringify(await rpc("txpool_status"))}; mining one block`);
      await anvil.mine({ blocks: 1 });
      return client.waitForTransactionReceipt({ hash, timeout: 20_000 });
    });
  }

  /** Sends from an impersonated account and waits; fails on a revert. */
  async function sendAs(from: Address, to: Address, data: Hex, gas = GAS) {
    const wallet = createWalletClient({ account: from, chain: sepolia, transport: http(local) });
    await client.call({ account: from, to, data, gas }).catch((e) => assert.fail(`${to} ${data.slice(0, 10)} would revert: ${why(e)}`));
    const hash = await wallet.sendTransaction({ to, data, gas, maxFeePerGas: FEE, maxPriorityFeePerGas: 1_000_000_000n });
    const receipt = await confirm(hash);
    assert.equal(receipt.status, "success", `${to} ${data.slice(0, 10)} reverted`);
    return receipt;
  }
  /** Sends a step the connector prepared, signed by the account that is to send it. */
  async function sendStep(account: typeof operator, step: { to: Address; data: Hex; value: string }) {
    const wallet = createWalletClient({ account, chain: sepolia, transport: http(local) });
    await client.call({ account: account.address, to: step.to, data: step.data, value: BigInt(step.value), gas: GAS }).catch((e) => assert.fail(`${step.to} would revert: ${why(e)}`));
    const hash = await wallet.sendTransaction({ to: step.to, data: step.data, value: BigInt(step.value), gas: GAS, maxFeePerGas: FEE, maxPriorityFeePerGas: 1_000_000_000n });
    return confirm(hash);
  }

  before(async () => {
    // the sale must open with room in the epoch: wait out the end of one if it is under way
    const live = createPublicClient({ chain: sepolia, transport: http(env("SEPOLIA_RPC_URL")) });
    const hook = env("ROUTE_HOOK") as Address;
    const scores = await live.readContract({ address: hook, abi: abi.hookExtra, functionName: "SCORES" });
    const epochSeconds = BigInt(await live.readContract({ address: scores, abi: scoresAbi, functionName: "EPOCH_SECONDS" }));
    const left = (ts: bigint) => (ts / epochSeconds + 1n) * epochSeconds - ts;
    const ts = (await live.getBlock()).timestamp;
    // the fork is made a few blocks behind the head, and setting up takes about half a minute of its clock
    if (left(ts) < 240n) await new Promise((done) => setTimeout(done, Number(left(ts) + 15n) * 1000));

    const port = await freePort();
    local = `http://127.0.0.1:${port}`;
    const forkBlock = (await live.getBlockNumber()) - 2n;
    node = spawn("anvil", ["--fork-url", env("SEPOLIA_RPC_URL"), "--fork-block-number", String(forkBlock), "--port", String(port), "--silent"], { stdio: "ignore" });
    client = createPublicClient({ chain: sepolia, transport: http(local), pollingInterval: 100 }) as PublicClient;
    anvil = createTestClient({ mode: "anvil", chain: sepolia, transport: http(local) });
    for (let i = 0; ; i++) {
      try {
        await client.getBlockNumber();
        break;
      } catch (error) {
        if (i > 150) throw error;
        await new Promise((done) => setTimeout(done, 200));
      }
    }
    // the node answering is the fork started here, of the chain meant
    const info = await rpc<{ forkConfig: { forkBlockNumber: number } }>("anvil_nodeInfo");
    assert.equal(info.forkConfig.forkBlockNumber, Number(forkBlock), "not the fork started here");
    assert.equal(await client.getChainId(), sepolia.id);

    connector = createConnector({ ...configFromEnv(), rpcUrl: local, labels: ["alpha", "beta"], alarmsUrl: undefined, perMinute: 100_000, cacheSeconds: 0 });
    const d = await connector.ctx.discover();
    assert.ok(d.market && d.eligibility && d.currency, "the hook names a market");
    market = d.market;
    usdc = d.currency;
    marketOwner = await client.readContract({ address: market, abi: marketOwnerAbi, functionName: "owner" });
    // an account that holds test USDC to fund the bidders: the market's owner
    usdcHolder = marketOwner;
    for (const who of [marketOwner]) await anvil.setBalance({ address: who, value: parseEther("10") });
    for (const who of [operator.address, second.address, stranger.address]) await anvil.setBalance({ address: who, value: parseEther("10") });
    await anvil.impersonateAccount({ address: marketOwner });

    // the first provider of the intent that holds a name: the one that bids
    const members = await client.readContract({ address: d.providers, abi: parseAbi(["function membersOf(string) view returns (address[])"]), functionName: "membersOf", args: [INTENT] });
    provider = members[0];
    await anvil.setBalance({ address: provider, value: parseEther("10") });
    await anvil.impersonateAccount({ address: provider });
  });

  after(() => {
    node?.kill();
  });

  test("a provider lists its operator's account, and the operator is funded", async () => {
    const d = await connector.ctx.discover();
    const label = (await connector.ctx.deps.directory(d).labelOf(provider))!;
    assert.ok(label, "the provider's name is known");
    const names = await client.readContract({ address: await client.readContract({ address: d.eligibility!, abi: abi.eligibility, functionName: "NAMES" }), abi: abi.names, functionName: "liveProvider", args: [provider, label] });
    const [resolver, node, name] = names;
    assert.notEqual(resolver, "0x0000000000000000000000000000000000000000");

    const key = `accounts[${sepolia.id}]`;
    const read = async (k: string) =>
      decodeAbiParameters([{ type: "bytes" }], await client.readContract({ address: resolver, abi: resolverAbi, functionName: "resolve", args: [name, encodeFunctionData({ abi: resolverAbi, functionName: "data", args: [node, k] })] }))[0];
    const listed = await read(key);
    assert.ok(listed.length > 2, "the provider already lists its own account");
    // the existing accounts stay; the operators are added, each with a consent only it can sign
    const operators = [operator, second];
    await sendAs(provider, resolver, encodeFunctionData({ abi: resolverAbi, functionName: "setData", args: [name, key, `${listed}${operators.map((o) => o.address.slice(2).padStart(64, "0")).join("")}` as Hex] }));
    const expiresAt = (await client.getBlock()).timestamp + 86_400n;
    for (const o of operators) {
      const hash = consentHash({ recordsChainId: BigInt(sepolia.id), node, accountChainId: BigInt(sepolia.id), now: 0n }, o.address, expiresAt);
      const consent = encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [expiresAt, await o.sign({ hash })]);
      await sendAs(provider, resolver, encodeFunctionData({ abi: resolverAbi, functionName: "setData", args: [name, `${key}[${o.address.toLowerCase()}]`, consent] }));
    }

    // USDC for both bidders, from the market's owner
    const erc = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);
    for (const who of [operator.address, second.address, stranger.address]) {
      await sendAs(usdcHolder, usdc, encodeFunctionData({ abi: erc, functionName: "transfer", args: [who, 3_000_000n] }));
    }
  });

  test("the sale opens on the real market, with the real auction and the real eligibility hook", async () => {
    const d = await connector.ctx.discover();
    // the scores of the epoch before must be closed, as the keeper closes them
    const epoch = await client.readContract({ address: d.scores, abi: scoresAbi, functionName: "currentEpoch" });
    for (let e = (await client.readContract({ address: d.scores, abi: scoresAbi, functionName: "lastClosed" })) + 1n; e < epoch; e++) {
      await sendAs(marketOwner, d.scores, encodeFunctionData({ abi: scoresAbi, functionName: "close", args: [e] }), 5_000_000n);
    }
    const block = await client.getBlockNumber();
    const epochSeconds = BigInt(await client.readContract({ address: d.scores, abi: scoresAbi, functionName: "EPOCH_SECONDS" }));
    const now = (await client.getBlock()).timestamp;
    const room = ((now / epochSeconds + 1n) * epochSeconds - now) / 12n - 1n;
    const blocks = room < MAX_BLOCKS ? room : MAX_BLOCKS;
    assert.ok(blocks >= MIN_BLOCKS, `only ${blocks} blocks are left in the epoch`);
    endBlock = block + blocks;
    claimBlock = endBlock + 1n;
    await sendAs(marketOwner, market, encodeFunctionData({ abi: marketOwnerAbi, functionName: "open", args: [INTENT, terms, endBlock, claimBlock] }), 15_000_000n);

    const status = await call("auction_status", { intent: INTENT });
    assert.equal(status.status, "ok");
    assert.equal(status.marketVersion, "v3");
    assert.equal(status.sales.length, 1);
    const sale = status.sales[0];
    auction = sale.auction;
    assert.equal(sale.status, "bidding");
    assert.equal(sale.endBlock, String(endBlock));
    assert.equal(sale.claimBlock, String(claimBlock));
    assert.equal(sale.floorPrice, "0.01");
    assert.equal(sale.rules.capUsdc, "2");
    assert.equal(sale.rules.minBidUsdc, "0.2");
    assert.equal(sale.bidCount, 0);
  });

  const bid = (bidder: Address, amount = "1200000") => ({ intent: INTENT, bidder, owner: provider, amount, maxPrice: "0.02" });

  test("check_eligibility: the operator passes every rule, and the hook itself admits it in a dry run", async () => {
    const r = await call("check_eligibility", { intent: INTENT, provider, bidder: operator.address, amount: "1200000" });
    assert.equal(r.status, "ok");
    assert.equal(r.eligible, true, JSON.stringify(r.checks.filter((c: any) => !c.ok)));
    assert.deepEqual(r.checks.map((c: any) => c.check), ["auction_registered", "min_bid", "live_provider", "probation", "score_floor", "account_listed", "consent", "provider_cap", "cluster_cap", "hook_dry_run"]);
    assert.equal(r.auction, auction);
  });

  test("prepare_bid: its steps, sent by the operator, get the bid accepted", async () => {
    const r = await call("prepare_bid", bid(operator.address));
    assert.equal(r.status, "ok", JSON.stringify(r));
    assert.ok(r.steps.length >= 2, "the approvals, then the bid");
    for (const step of r.steps) {
      const receipt = await sendStep(operator, step);
      assert.equal(receipt.status, "success", step.description);
    }
    const bidStruct = parseAbi(["function bids(uint256) view returns ((uint64 startBlock, uint24 startCumulativeMps, uint64 exitedBlock, uint256 maxPrice, address owner, uint256 amountQ96, uint256 tokensFilled))", "function nextBidId() view returns (uint256)"]);
    assert.equal(await client.readContract({ address: auction, abi: bidStruct, functionName: "nextBidId" }), 1n);
    const accepted = await client.readContract({ address: auction, abi: bidStruct, functionName: "bids", args: [0n] });
    assert.equal(accepted.owner, provider, "the provider owns the bid the operator sent");
    assert.equal(accepted.amountQ96 >> 96n, 1_200_000n);
    assert.equal((await call("auction_status", { intent: INTENT })).sales[0].bidCount, 1);
  });

  test("an account no provider lists: check_eligibility names the rule, prepare_bid refuses, and the raw submit reverts with the same reason", async () => {
    const r = await call("check_eligibility", { intent: INTENT, provider, bidder: stranger.address, amount: "400000" });
    assert.equal(r.eligible, false);
    const failed = r.checks.filter((c: any) => !c.ok).map((c: any) => c.check);
    assert.ok(failed.includes("account_listed"), `failed: ${failed}`);
    assert.ok(failed.includes("hook_dry_run"), "and the hook itself says no");
    assert.match(r.checks.find((c: any) => c.check === "hook_dry_run").reason, /AccountNotListed/);

    const refused = await call("prepare_bid", bid(stranger.address, "400000"));
    assert.equal(refused.code, "not_eligible");
    assert.ok(refused.checks.some((c: any) => c.check === "account_listed"));

    // the same bid the operator sent, sent raw by the stranger, with its USDC and approvals in place
    const prepared = await call("prepare_bid", bid(operator.address, "400000"));
    const submit = prepared.steps.at(-1);
    const erc = parseAbi(["function approve(address spender, uint256 amount) returns (bool)"]);
    const p2 = parseAbi(["function approve(address token, address spender, uint160 amount, uint48 expiration)"]);
    const wallet = createWalletClient({ account: stranger, chain: sepolia, transport: http(local) });
    for (const [to, data] of [[usdc, encodeFunctionData({ abi: erc, functionName: "approve", args: [abi.PERMIT2, 10n ** 7n] })], [abi.PERMIT2, encodeFunctionData({ abi: p2, functionName: "approve", args: [usdc, auction, 10n ** 7n, 4_000_000_000] })]] as const) {
      await confirm(await wallet.sendTransaction({ to, data, gas: GAS, maxFeePerGas: FEE, maxPriorityFeePerGas: 1_000_000_000n }));
    }
    const error = await client.call({ account: stranger.address, to: auction, data: submit.data, gas: GAS }).then(() => null, (e: { walk: (f: (x: unknown) => boolean) => { data?: Hex | { data?: Hex } } | null }) => e);
    assert.ok(error, "the raw submit reverts");
    const raw = error.walk((x) => typeof (x as { data?: unknown }).data !== "undefined") as { data?: Hex | { data?: Hex } } | null;
    const data = (typeof raw?.data === "string" ? raw.data : raw?.data?.data) as Hex;
    const outer = decodeErrorResult({ abi: wrapperAbi, data });
    assert.equal(outer.errorName, "ValidationHookCallFailed");
    const inner = decodeErrorResult({ abi: abi.eligibility, data: outer.args![0] as Hex });
    assert.equal(inner.errorName, "AccountNotListed");
    assert.equal((inner.args![0] as string).toLowerCase(), stranger.address.toLowerCase(), "the reason the check gave, from the hook itself");
  });

  test("a second eligible account bids lower, across several ticks, so that its bid ends partly filled", async () => {
    // 1.2 USDC at up to 0.02 and 0.8 USDC at up to 0.015 for 100 units worth 1 USDC at the floor: demand
    // outruns supply until the price is 0.015, where the first bid alone (80 units) no longer does
    const r = await call("prepare_bid", { ...bid(second.address, "800000"), maxPrice: "0.015" });
    assert.equal(r.status, "ok", JSON.stringify(r));
    for (const step of r.steps) assert.equal((await sendStep(second, step)).status, "success", step.description);
    assert.equal((await call("auction_status", { intent: INTENT })).sales[0].bidCount, 2);
    const bids = parseAbi(["function bids(uint256) view returns ((uint64 startBlock, uint24 startCumulativeMps, uint64 exitedBlock, uint256 maxPrice, address owner, uint256 amountQ96, uint256 tokensFilled))"]);
    const lower = await client.readContract({ address: auction, abi: bids, functionName: "bids", args: [1n] });
    assert.equal(lower.maxPrice, 150n * TICK, "0.015 is 150 ticks above zero, 50 above the floor");
    assert.equal(lower.amountQ96 >> 96n, 800_000n);
  });

  test("prepare_exit_and_claim: refused while the auction runs; after its end, checkpoint, exit and claim succeed", async () => {
    const early = await call("prepare_exit_and_claim", { intent: INTENT, bidId: "0" });
    assert.equal(early.code, "auction_not_over");

    await mineTo(endBlock);
    const first = await call("prepare_exit_and_claim", { intent: INTENT, bidId: "0" });
    assert.equal(first.status, "ok");
    if (first.ready === false) {
      assert.equal(decodeFunctionData({ abi: abi.auction, data: first.steps[0].data }).functionName, "checkpoint");
      for (const step of first.steps) assert.equal((await sendStep(operator, step)).status, "success");
    }
    const r = first.ready === false ? await call("prepare_exit_and_claim", { intent: INTENT, bidId: "0" }) : first;
    assert.equal(r.ready, true, JSON.stringify(r));
    assert.equal(r.graduated, true, "1.2 USDC clears the 0.5 USDC the sale required");
    const names = r.steps.map((s: any) => decodeFunctionData({ abi: abi.auction, data: s.data }).functionName);
    assert.equal(names.at(-1), "claimTokens");
    assert.ok(names[0] === "exitBid" || names[0] === "exitPartiallyFilledBid");

    await mineTo(claimBlock);
    for (const step of r.steps) {
      const receipt = await sendStep(stranger, step); // anyone may send these
      assert.equal(receipt.status, "success", step.description);
    }
    const held = await client.readContract({ address: (await client.readContract({ address: market, abi: abi.market, functionName: "sales", args: [KEY, (await call("auction_status", { intent: INTENT })).sales[0].saleEpoch] }))[1], abi: units, functionName: "balanceOf", args: [provider] });
    assert.ok(held > 0n, "the units went to the provider that owns the bid");
    // the auction zeroes a claimed bid's fill: a second look reads the claim event, and reports the units
    const again = await call("prepare_exit_and_claim", { intent: INTENT, bidId: "0" });
    assert.equal(again.code, "already_claimed");
    assert.equal(BigInt(again.units), held, "the units the event names are the units the provider holds");
  });

  test("a partly filled bid: exitPartiallyFilledBid with the checkpoint hints, the refund is the unfilled part, and the claim follows", async () => {
    const bids = parseAbi(["function bids(uint256) view returns ((uint64 startBlock, uint24 startCumulativeMps, uint64 exitedBlock, uint256 maxPrice, address owner, uint256 amountQ96, uint256 tokensFilled))"]);
    const usdcBalance = parseAbi(["function balanceOf(address) view returns (uint256)"]);
    const bidOne = await client.readContract({ address: auction, abi: bids, functionName: "bids", args: [1n] });
    const maxPrice = bidOne.maxPrice;

    const r = await call("prepare_exit_and_claim", { intent: INTENT, bidId: "1" });
    assert.equal(r.status, "ok", JSON.stringify(r));
    assert.equal(r.ready, true);
    const decoded = r.steps.map((s: any) => decodeFunctionData({ abi: abi.auction, data: s.data }));
    assert.deepEqual(decoded.map((d: any) => d.functionName), ["exitPartiallyFilledBid", "claimTokens"]);
    const [, lastFull, outbid] = decoded[0].args as [bigint, bigint, bigint];

    // the hints, found again by reading every checkpoint from the end back to the first
    const chain: { block: bigint; price: bigint }[] = [];
    for (let b = await client.readContract({ address: auction, abi: abi.auction, functionName: "lastCheckpointedBlock" }); b !== 0n; ) {
      const c = await client.readContract({ address: auction, abi: abi.auction, functionName: "checkpoints", args: [b] });
      chain.unshift({ block: b, price: c.clearingPrice });
      b = c.prev;
    }
    const prices = new Set(chain.map((c) => c.price));
    assert.ok(prices.size >= 3, `the price moved over several ticks: ${[...prices].map((p) => Number(p / TICK))}`);
    const wantFull = chain.filter((c) => c.price < maxPrice).at(-1)!.block;
    const after = chain.filter((c) => c.block > wantFull && c.price > maxPrice)[0];
    assert.equal(lastFull, wantFull, "the last checkpoint below the bid's price");
    assert.equal(outbid, after?.block ?? 0n, "the first checkpoint above it, or 0 if the price only reached it");
    assert.ok(chain.at(-1)!.price >= maxPrice - TICK, "the sale did clear near the lower bid's price");

    // the exit: the refund is what the bid did not spend; what it spent is bounded by what it was filled at
    const before = await client.readContract({ address: usdc, abi: usdcBalance, functionName: "balanceOf", args: [provider] });
    assert.equal((await sendStep(stranger, r.steps[0])).status, "success");
    const refund = (await client.readContract({ address: usdc, abi: usdcBalance, functionName: "balanceOf", args: [provider] })) - before;
    const exited = await client.readContract({ address: auction, abi: bids, functionName: "bids", args: [1n] });
    const amount = bidOne.amountQ96 >> 96n;
    const spent = amount - refund;
    assert.ok(refund > 0n && refund < amount, `partly filled: refund ${refund} of ${amount}`);
    assert.ok(exited.tokensFilled > 0n, "some units were bought");
    assert.ok(spent <= (exited.tokensFilled * maxPrice) / ONE + 1n, "it never pays above its own price");
    assert.ok(spent >= (exited.tokensFilled * terms.floorPrice) / ONE, "and never below the floor");

    assert.equal((await sendStep(stranger, r.steps[1])).status, "success");
    const sale = await client.readContract({ address: market, abi: abi.market, functionName: "sales", args: [KEY, (await call("auction_status", { intent: INTENT })).sales[0].saleEpoch] });
    const held = await client.readContract({ address: sale[1], abi: units, functionName: "balanceOf", args: [provider] });
    assert.ok(held >= exited.tokensFilled, "the units of both bids are with the provider");
    const again = await call("prepare_exit_and_claim", { intent: INTENT, bidId: "1" });
    assert.equal(again.code, "already_claimed");
    assert.equal(BigInt(again.units), exited.tokensFilled, "the claim event holds what the exit filled");
  });
});
