// Runs against a local anvil fork of Sepolia. A fresh stock resolver is put on the root name by
// impersonating its owner, then records are written the way the tree's contracts write them.
import { type AddressInfo, createServer } from "node:net";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { after, before, describe, test } from "node:test";
import {
  type Address,
  type Hex,
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  keccak256,
  parseAbi,
  parseEther,
  toHex,
  zeroAddress,
} from "viem";
import { sepolia } from "viem/chains";
import { namehash, packetToBytes } from "viem/ens";
import { type Config, resolve } from "../src/resolve.ts";

const abi = parseAbi([
  "struct Grant { address account; uint256 roleBitmap; }",
  "function initialize(Grant[] grants, bytes[] calls)",
  "function deployProxy(address implementation, uint256 salt, bytes data) returns (address)",
  "function setResolver(uint256 anyId, address resolver)",
  "function setText(bytes name, string key, string value)",
  "function setData(bytes name, string key, bytes value)",
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
  "function linkToNode(bytes sourceName, bytes32 targetNode)",
]);
// SET_ADDRESS, SET_TEXT, SET_DATA, LINK
const ROLES = (1n << 0n) | (1n << 4n) | (1n << 24n) | (1n << 28n);

// A free port from the OS, so parallel runs and other sessions' anvils never collide.
const PORT = await new Promise<number>((done) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    server.close(() => done(port));
  });
});
const LOCAL = `http://127.0.0.1:${PORT}`;
const env = (key: string) => process.env[key] as string;

const client = createPublicClient({ chain: sepolia, transport: http(LOCAL) });
const anvil = createTestClient({ mode: "anvil", chain: sepolia, transport: http(LOCAL) });
const wallet = createWalletClient({ chain: sepolia, transport: http(LOCAL) });

const A: Address = "0x1111111111111111111111111111111111111111";
const B: Address = "0x2222222222222222222222222222222222222222";
const dns = (name: string) => toHex(packetToBytes(name));
const weights = (list: [Address, number][]) =>
  encodeAbiParameters(
    [{ type: "address[]" }, { type: "uint32[]" }],
    [list.map(([a]) => a), list.map(([, w]) => w)],
  );

describe("resolve on a Sepolia fork", { skip: !process.env.SEPOLIA_RPC_URL }, () => {
  let node: ChildProcess;
  let owner: Address;
  let resolver: Address;
  let config: Config;
  let validUntil: bigint;

  async function send(address: Address, functionName: string, args: unknown[]) {
    const hash = await wallet.writeContract({ account: owner, address, abi, functionName, args } as never);
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success", functionName);
  }

  const setText = (name: Hex, key: string, value: string) => send(resolver, "setText", [name, key, value]);

  /** A live record as the awarder leaves it, with single fields overridable. */
  async function award(name: string, override: { ranking?: string; root?: string; weights?: Hex } = {}) {
    const id = dns(name);
    await setText(id, "status", "live");
    await setText(id, "canonical", name);
    await setText(id, "root", override.root ?? "ether8.eth");
    await setText(id, "ranking", override.ranking ?? "organic");
    await setText(id, "rankingRule", "organic-v1");
    await setText(id, "epoch", "7");
    await send(resolver, "setData", [id, "weights", override.weights ?? weights([[A, 7000], [B, 3000]])]);
    await send(resolver, "setData", [id, "validUntil", encodeAbiParameters([{ type: "uint64" }], [validUntil])]);
    await send(resolver, "setAddress", [id, 60n, A]);
  }

  before(async () => {
    node = spawn("anvil", ["--fork-url", env("SEPOLIA_RPC_URL"), "--port", String(PORT), "--silent"], {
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
    config = { rpcUrl: LOCAL, universalResolver: env("ENS_UNIVERSAL_RESOLVER") as Address };
    owner = env("ROOT_NAME_OWNER") as Address;
    await anvil.impersonateAccount({ address: owner });
    await anvil.setBalance({ address: owner, value: parseEther("10") });

    const init = encodeFunctionData({
      abi,
      functionName: "initialize",
      args: [[{ account: owner, roleBitmap: ROLES }], []],
    });
    const deploy = {
      account: owner,
      address: env("ENS_VERIFIABLE_FACTORY") as Address,
      abi,
      functionName: "deployProxy",
      args: [env("ENS_PERMISSIONED_RESOLVER_IMPL") as Address, BigInt(Date.now()), init],
    } as const;
    resolver = (await client.simulateContract(deploy)).result;
    await client.waitForTransactionReceipt({ hash: await wallet.writeContract(deploy) });

    validUntil = (await client.getBlock()).timestamp + 3600n;
  });

  after(() => {
    node?.kill();
  });

  const rootId = () => BigInt(keccak256(toHex(env("ROOT_LABEL"))));
  const setRootResolver = (address: Address) =>
    send(env("ENSV2_ETH_REGISTRY") as Address, "setResolver", [rootId(), address]);

  test("a tree with no resolver is unresolved, not an error", async () => {
    await setRootResolver(zeroAddress);
    assert.deepEqual(await resolve("best.swap-eth-usd.ether8.eth", config), {
      state: "unresolved",
      name: "best.swap-eth-usd.ether8.eth",
    });
  });

  test("every record state", async () => {
    await setRootResolver(resolver);
    await setText("0x00", "status", "unresolved");
    await setText("0x00", "search", "https://search.example");
    await award("best.swap-eth-usd.ether8.eth");
    await setText(dns("second.swap-eth-usd.ether8.eth"), "status", "pending");
    await award("featured.swap-eth-usd.ether8.eth", { ranking: "organic" });
    await award("fastest.swap-eth-usd.ether8.eth", { root: "ether9.eth" });
    await award("lowgas.swap-eth-usd.ether8.eth", { weights: weights([[A, 7000], [B, 2999]]) });
    await send(resolver, "linkToNode", [
      dns("cheapest.swap-eth-usd.ether8.eth"),
      namehash("best.swap-eth-usd.ether8.eth"),
    ]);

    const live = await resolve("ethtousdswap.ether8.eth", config);
    assert.ok(live.state === "live", JSON.stringify(live, (_, v) => (typeof v === "bigint" ? `${v}` : v)));
    const { blockNumber, readAt, ...rest } = live;
    assert.ok(blockNumber > 0n);
    assert.equal(readAt, (await client.getBlock({ blockNumber })).timestamp);
    assert.deepEqual(rest, {
      state: "live",
      name: "best.swap-eth-usd.ether8.eth",
      qualifier: "best",
      intent: "swap-eth-usd",
      family: "organic",
      holder: A,
      providers: [{ address: A, weight: 7000 }, { address: B, weight: 3000 }],
      rankingRule: "organic-v1",
      epoch: 7n,
      validUntil,
    });

    const outcome = async (qualifier: string) => {
      const answer = await resolve(`${qualifier}.swap-eth-usd.ether8.eth`, config);
      return answer.state === "refused" ? answer.reason : answer.state;
    };
    assert.equal(await outcome("no2"), "pending");
    assert.equal(await outcome("featured"), "family_mismatch");
    assert.equal(await outcome("fastest"), "untrusted_root");
    assert.equal(await outcome("lowgas"), "bad_record");
    assert.equal(await outcome("cheapest"), "canonical_mismatch");

    assert.deepEqual(await resolve("best.bridge-btc.ether8.eth", config), {
      state: "unresolved",
      name: "best.bridge-btc.ether8.eth",
      search: "https://search.example",
    });
  });

  test("an answer is refused from validUntil on", async () => {
    await anvil.setNextBlockTimestamp({ timestamp: validUntil });
    await anvil.mine({ blocks: 1 });
    assert.deepEqual(await resolve("best.swap-eth-usd.ether8.eth", config), {
      state: "refused",
      name: "best.swap-eth-usd.ether8.eth",
      reason: "expired",
    });
  });
});

test("no match needs no chain, and a transport fault is not an answer", async () => {
  const dead = { rpcUrl: "http://127.0.0.1:1", universalResolver: zeroAddress };
  assert.deepEqual(await resolve("best.swap.ether9.eth", dead), { state: "no_match", reason: "untrusted_root" });
  await assert.rejects(resolve("best.swap-eth-usd.ether8.eth", dead));
});
