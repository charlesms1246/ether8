// M8 exit, scripted on an anvil fork of Sepolia: normal keeper traffic raises no alarm, an
// unexpected registry write does, and the buyer's route() then refuses the title.
//
// Anvil does not serve eth_getBlockAccessList, so on the fork the watcher uses the trace-derived
// source (prestate traces of each transaction). The real block the fork replays is first checked
// with the node's own list (rpc source) on Sepolia, and the two sources must agree on what that
// keeper transaction wrote to the tree.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { AlarmFeed } from "@ether8/sdk/alarms";
import { CircuitBreaker, type Target, route } from "@ether8/sdk/route";
import { resolve } from "@ether8/sdk";
import { buyerContext, chainDirectory } from "@ether8/sdk/verify";
import {
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  hexToBigInt,
  http,
  labelhash,
  parseAbi,
  parseAbiItem,
  parseEther,
} from "viem";
import { packetToBytes } from "viem/ens";
import { sepolia } from "viem/chains";
import { AlarmStore, serve } from "../src/alarms.ts";
import { jsonRpc, rpcBalSource, traceBalSource } from "../src/bal.ts";
import type { WatchSet } from "../src/policy.ts";
import { type TreeConfig, watchSet } from "../src/tree.ts";
import { Watcher } from "../src/watcher.ts";

/** A port no other session holds right now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  return port;
}
const PORT = await freePort();
const LOCAL = `http://127.0.0.1:${PORT}`;
const env = (k: string) => process.env[k] as string;
const INTENT = "swap-eth-usd";
const published = parseAbiItem("event Published(bytes32 indexed intent, uint64 indexed epoch, address[] providers, uint32[] weights)");

const cfg = (): TreeConfig => ({
  ranker: env("ORGANIC_RANKER_ADDRESS") as Address,
  ethRegistry: env("ENSV2_ETH_REGISTRY") as Address,
  rootLabel: env("ROOT_LABEL"),
  intents: [INTENT],
  verifiableFactory: env("ENS_VERIFIABLE_FACTORY") as Address,
  routeHook: env("ROUTE_HOOK") as Address,
  labels: ["alpha", "beta"],
});

/** Writes (address, slot, value) of one transaction to watched addresses. */
function writes(bal: Awaited<ReturnType<ReturnType<typeof rpcBalSource>["get"]>>, set: WatchSet, index: number) {
  const out: string[] = [];
  for (const e of bal) {
    if (!set.watched.has(e.address)) continue;
    for (const s of e.storageChanges) for (const c of s.changes) if (c.index === index) out.push(`${e.address}:${s.slot}:${c.value}`);
  }
  return out.sort();
}

describe("M8 exit on a Sepolia fork", { skip: !process.env.SEPOLIA_RPC_URL }, () => {
  const live = createPublicClient({ chain: sepolia, transport: http(env("SEPOLIA_RPC_URL"), { retryCount: 5 }) }) as PublicClient;
  const fork = createPublicClient({ chain: sepolia, transport: http(LOCAL) }) as PublicClient;
  const anvil = createTestClient({ mode: "anvil", chain: sepolia, transport: http(LOCAL) });
  let node: ChildProcess;
  let keeperBlock: bigint;
  let keeperTxs: { from: Address; to: Address; input: Hex; gas: bigint; index: number }[];
  let realBal: Awaited<ReturnType<ReturnType<typeof rpcBalSource>["get"]>>;
  let liveSet: WatchSet;

  before(async () => {
    // the latest block in which the keeper published the intent's ranking
    const head = await live.getBlockNumber();
    const logs = await live.getLogs({ address: cfg().ranker, event: published, fromBlock: head - 150n, toBlock: head - 3n });
    assert.ok(logs.length > 0, "no keeper close in the last 150 blocks");
    keeperBlock = logs[logs.length - 1].blockNumber!;
    const block = await live.getBlock({ blockNumber: keeperBlock, includeTransactions: true });
    const keeper = block.transactions[logs[logs.length - 1].transactionIndex!].from;
    // everything the keeper sent in that block, in order (a score close can share it)
    keeperTxs = block.transactions
      .filter((t) => t.from.toLowerCase() === keeper.toLowerCase())
      .map((t) => ({ from: t.from, to: t.to!, input: t.input, gas: t.gas, index: t.transactionIndex }));

    liveSet = (await watchSet(live, cfg())).set;
    realBal = await rpcBalSource(jsonRpc(env("SEPOLIA_RPC_URL"))).get(keeperBlock);

    node = spawn(
      "anvil",
      ["--fork-url", env("SEPOLIA_RPC_URL"), "--fork-block-number", String(keeperBlock - 1n), "--port", String(PORT), "--no-mining"],
      { stdio: process.env.ANVIL_LOG ? ["ignore", "inherit", "inherit"] : "ignore" },
    );
    for (let i = 0; ; i++) {
      try {
        await fork.getBlockNumber();
        break;
      } catch (error) {
        if (i > 150) throw error;
        await new Promise((done) => setTimeout(done, 200));
      }
    }
    // the replayed block gets the real one's timestamp, so the awarder writes the same epoch
    await anvil.request({ method: "evm_setNextBlockTimestamp" as never, params: [Number(block.timestamp)] as never });
    for (const t of keeperTxs) {
      await anvil.impersonateAccount({ address: t.from });
      await anvil.request({
        method: "eth_sendTransaction" as never,
        params: [{ from: t.from, to: t.to, data: t.input, gas: `0x${t.gas.toString(16)}` }] as never,
      });
    }
    await anvil.mine({ blocks: 1 });
    await anvil.setAutomine(true);
  });

  after(() => node?.kill());

  test("normal keeper traffic: no alarm from the node's list on Sepolia, none from traces on the fork, and both agree", async () => {
    const store = new AlarmStore();
    const real = new Watcher({ source: rpcBalSource(jsonRpc(env("SEPOLIA_RPC_URL"))), request: jsonRpc(env("SEPOLIA_RPC_URL")), store, set: liveSet });
    const report = await real.processBlock(keeperBlock);
    assert.ok(report.touched);
    assert.deepEqual(report.alarms.filter((a) => a.blocking), [], "real keeper block raised an alarm");

    const forkSet = (await watchSet(fork, cfg())).set;
    const forkStore = new AlarmStore();
    const replay = new Watcher({ source: traceBalSource(jsonRpc(LOCAL)), request: jsonRpc(LOCAL), store: forkStore, set: forkSet });
    const forkReport = await replay.processBlock(keeperBlock);
    assert.deepEqual(forkReport.alarms.filter((a) => a.blocking), [], "replayed keeper traffic raised an alarm");

    // the trace-derived list sees what the node's list saw, for every keeper transaction
    const traced = await traceBalSource(jsonRpc(LOCAL)).get(keeperBlock);
    keeperTxs.forEach((t, i) => {
      assert.deepEqual(writes(traced, forkSet, i + 1), writes(realBal, liveSet, t.index + 1), `keeper tx ${t.index}`);
    });
    assert.ok(writes(realBal, liveSet, keeperTxs[keeperTxs.length - 1].index + 1).length > 0, "the close wrote the title");
  });

  test("an unexpected registry write raises an alarm and the buyer stops routing the title", async () => {
    const forkSet = (await watchSet(fork, cfg())).set;
    const store = new AlarmStore();
    const watcher = new Watcher({
      source: traceBalSource(jsonRpc(LOCAL)),
      request: jsonRpc(LOCAL),
      store,
      set: forkSet,
      reload: async () => (await watchSet(fork, cfg())).set,
    });
    const server = await serve(store, 0);
    const feedUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // as `follow` does: every block up to the fork's head, in order, each marked processed
    const catchUp = async () => {
      const alarms = [];
      for (let n = BigInt(store.cursor ?? Number(keeperBlock) - 1) + 1n; n <= (await fork.getBlockNumber({ cacheTime: 0 })); n++) {
        alarms.push(...(await watcher.processBlock(n)).alarms);
        store.processed(Number(n));
      }
      return alarms;
    };
    try {
      await catchUp();
      const rootName = `${env("ROOT_LABEL")}.eth`;
      const universalResolver = env("ENS_UNIVERSAL_RESOLVER") as Address;
      const identityRegistry = env("ERC8004_IDENTITY_REGISTRY") as Address;
      // agent ids from Sepolia's logs (a fork serves old logs only slowly); names are checked on the fork
      const liveDirectory = chainDirectory(live, { providerBook: env("PROVIDERBOOK_ADDRESS") as Address, identityRegistry, universalResolver, rootName });
      const providers = (await resolve(`best.${INTENT}.${rootName}`, { rpcUrl: LOCAL, universalResolver })) as { providers: { address: Address }[] };
      const agentIds: Record<string, bigint> = {};
      for (const p of providers.providers) agentIds[p.address] = (await liveDirectory.agentIdOf(p.address))!;
      const ctx = buyerContext({
        client: fork,
        universalResolver,
        rootName,
        identityRegistry,
        directory: chainDirectory(fork, { providerBook: env("PROVIDERBOOK_ADDRESS") as Address, identityRegistry, universalResolver, rootName, labels: ["alpha", "beta"], agentIds }),
        alarms: new AlarmFeed(feedUrl, { head: () => fork.getBlockNumber({ cacheTime: 0 }) }),
        now: async () => (await fork.getBlock()).timestamp,
      });
      const calls: Address[] = [];
      let hang: Address | undefined;
      const call = async (target: Target, signal: AbortSignal) => {
        calls.push(target.provider);
        if (target.provider === hang) await new Promise((_, fail) => signal.addEventListener("abort", () => fail(new Error("aborted"))));
        return { served: target.name };
      };
      const breaker = new CircuitBreaker({ failures: 1, cooldownMs: 60_000 });
      const params = { intent: INTENT, resolver: { rpcUrl: LOCAL, universalResolver }, verify: ctx, call, breaker, timeoutMs: 500, requestId: "req-1" };

      // before: both providers verify; the first times out and the request moves to the next (G4)
      const first = await route(params);
      assert.ok(first.ok, JSON.stringify(first));
      hang = first.provider;
      calls.length = 0;
      const failover = await route(params);
      assert.ok(failover.ok, JSON.stringify(failover));
      assert.notEqual(failover.provider, hang);
      assert.deepEqual(failover.attempts.map((a) => a.outcome), ["failed", "ok"]);
      assert.deepEqual(calls, [hang, failover.provider]);
      // the breaker now keeps the provider that timed out out of routing
      const third = await route(params);
      assert.ok(third.ok && third.attempts.some((a) => a.provider === hang && a.outcome === "breaker_open"));
      // G3: an unhealthy provider gets weight 0
      const timedOut = hang;
      hang = undefined;
      const healthy = await route({ ...params, breaker: new CircuitBreaker(), health: async (p) => p !== failover.provider });
      assert.ok(healthy.ok && healthy.provider === timedOut, JSON.stringify(healthy));
      assert.deepEqual(healthy.attempts.find((a) => a.outcome === "unhealthy")?.provider, failover.provider);

      // the scripted takeover: impersonating the title awarder (a contract: no known transaction
      // is ever sent from it), point the title's routing at an attacker
      const awarder = [...forkSet.watched.values()].find((w) => w.role === "title-awarder")!.address;
      const titleResolver = [...forkSet.watched.values()].find((w) => w.role === "title-resolver")!.address;
      const attacker = "0x000000000000000000000000000000000000dEaD" as Address;
      await anvil.impersonateAccount({ address: awarder });
      await anvil.setBalance({ address: awarder, value: parseEther("1") });
      const wallet = createWalletClient({ chain: sepolia, transport: http(LOCAL) });
      const name = toDns(`best.${INTENT}.${rootName}`);
      const hijack = await wallet.sendTransaction({
        account: awarder,
        to: titleResolver,
        data: encodeFunctionData({
          abi: parseAbi(["function setData(bytes name, string key, bytes value)"]),
          functionName: "setData",
          args: [name, "weights", encodeAbiParameters([{ type: "address[]" }, { type: "uint32[]" }], [[attacker], [10_000]])],
        }),
      });
      const receipt = await fork.waitForTransactionReceipt({ hash: hijack });
      assert.equal(receipt.status, "success", "the awarder's role lets the write through: only the watcher can tell");

      const alarm = (await catchUp()).find((a) => a.blocking);
      assert.ok(alarm, "no alarm for the takeover");
      assert.equal(alarm.kind, "unexpected_write");
      assert.equal(alarm.address, titleResolver.toLowerCase());
      assert.equal(alarm.tx, hijack);
      assert.ok(alarm.slot);
      assert.equal(alarm.source, "trace");

      // the record now routes to the attacker, and resolves as live...
      const hijacked = await resolve(`best.${INTENT}.${rootName}`, { rpcUrl: LOCAL, universalResolver });
      assert.equal(hijacked.state, "live");
      assert.deepEqual(hijacked.state === "live" && hijacked.providers.map((p) => p.address), [attacker]);
      // ...but the buyer refuses the whole title while the alarm is open
      calls.length = 0;
      const refused = await route({ ...params, breaker: new CircuitBreaker() });
      assert.equal(refused.ok, false);
      assert.equal(!refused.ok && refused.reason, "title_alarm");
      assert.deepEqual(calls, [], "nothing was called");

      // a provider-registry write by the operator outside any known flow: unregistering a provider
      store.ack(hijack, "scripted");
      const aliases = [...forkSet.watched.values()].find((w) => w.role === "alias-manager")!.address;
      const op = (await fork.readContract({ address: aliases, abi: parseAbi(["function owner() view returns (address)"]), functionName: "owner" })) as Address;
      const providerRegistry = [...forkSet.watched.values()].find((w) => w.role === "provider-registry")!.address;
      await anvil.impersonateAccount({ address: op });
      await anvil.setBalance({ address: op, value: parseEther("1") });
      const prune = await wallet.sendTransaction({
        account: op,
        to: providerRegistry,
        data: encodeFunctionData({ abi: parseAbi(["function unregister(uint256 anyId)"]), functionName: "unregister", args: [hexToBigInt(labelhash("alpha"))] }),
      });
      const pruned = await fork.waitForTransactionReceipt({ hash: prune });
      assert.equal(pruned.status, "success");
      const second = (await catchUp()).find((a) => a.blocking);
      assert.ok(second, "no alarm for the provider registry write");
      assert.equal(second.role, "provider-registry");
      assert.match(second.reason, /no known flow/);
      const stopped = await route({ ...params, breaker: new CircuitBreaker() });
      assert.equal(!stopped.ok && stopped.reason, "title_alarm");

      // repointing the root name in the .eth registry, by its owner, outside a planned call
      store.ack(prune, "scripted");
      const ethRegistry = env("ENSV2_ETH_REGISTRY") as Address;
      const repoint = await wallet.sendTransaction({
        account: op,
        to: ethRegistry,
        data: encodeFunctionData({
          abi: parseAbi(["function setResolver(uint256 anyId, address resolver)"]),
          functionName: "setResolver",
          args: [hexToBigInt(labelhash(env("ROOT_LABEL"))), attacker],
        }),
      });
      assert.equal((await fork.waitForTransactionReceipt({ hash: repoint })).status, "success");
      const faults: Error[] = [];
      watcher.on("fault", (error: Error) => faults.push(error));
      const anchorAlarm = (await catchUp()).find((a) => a.blocking);
      assert.ok(anchorAlarm, "no alarm for the root name's new resolver");
      assert.equal(anchorAlarm.kind, "anchor_changed");
      assert.equal(anchorAlarm.tx, repoint);
      // the reload refused the repointed tree; the watcher keeps going on the one it knew
      assert.match(faults[0]?.message ?? "", /neither is nor forwards/);
      const repointed = await route({ ...params, breaker: new CircuitBreaker() });
      assert.equal(!repointed.ok && repointed.reason, "title_alarm");
    } finally {
      server.close();
    }
  });
});

function toDns(name: string): Hex {
  return `0x${Buffer.from(packetToBytes(name)).toString("hex")}` as Hex;
}
