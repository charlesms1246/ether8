// End to end on a local anvil fork of Sepolia: the live ENSv2 registries and Universal Resolver, our
// tree and search resolver set up by contracts/test/e2e/SearchFork.s.sol, this gateway on localhost,
// and viem resolving with CCIP-Read. Needs anvil and forge on PATH and the project environment loaded
// (SEPOLIA_RPC_URL, ENS_UNIVERSAL_RESOLVER, ROOT_NAME_OWNER and the ENS addresses); skipped otherwise.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeEntry } from "@ether8/indexer/entry";
import { type Address, type Hex, createPublicClient, createTestClient, createWalletClient, getAddress, http, isAddress, toFunctionSelector } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { decodeMatch, encodeMatch } from "../src/answer.ts";
import { type Reader, SEARCH_ABI, onchain } from "../src/chain.ts";
import { dnsEncode } from "../src/dns.ts";
import { createGateway } from "../src/gateway.ts";
import { type Row, buildIndex } from "../src/index-data.ts";
import { createGatewayServer } from "../src/server.ts";

const CONTRACTS = fileURLToPath(new URL("../../../contracts/", import.meta.url));
// Inside the indexer's git-ignored out/, which forge may read.
const WORK = fileURLToPath(new URL(`../../indexer/out/e2e-${process.pid}/`, import.meta.url));
const TYPO = "best.swpethusd.ether8.eth";
const ALPHA: Address = getAddress("0x00000000000000000000000000000000000a1fa1");
const GATEWAY_KEY: Hex = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

const has = (bin: string) => {
  try {
    execFileSync(bin, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const env = process.env;
const ready = Boolean(env.SEPOLIA_RPC_URL && env.ENS_UNIVERSAL_RESOLVER && env.ROOT_NAME_OWNER) && has("anvil") && has("forge");

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  return port;
}

/** The environment for child processes, without any key or mnemonic. */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const clean = Object.fromEntries(Object.entries(env).filter(([k]) => !/KEY|MNEMONIC|SECRET/.test(k)));
  return { ...clean, ...extra };
}

let anvil: ChildProcess | undefined;
let rpc = "";
let resolver: Address;
let gatewayUrl = "";
let stopGateway: () => void = () => {};
let gateway: ReturnType<typeof createGateway>;

function row(endpoint: string, intent: string | null, status: "listed" | "live"): Row {
  const entry = makeEntry({ source: "cdp", endpoint, networks: ["eip155:11155111"], description: `e2e ${endpoint}`, intent: null });
  return { key: `|${endpoint}|`, ...entry, intent, status };
}

before(async () => {
  if (!ready) return;
  const anvilPort = await freePort();
  rpc = `http://127.0.0.1:${anvilPort}`;
  anvil = spawn("anvil", ["--fork-url", env.SEPOLIA_RPC_URL!, "--port", String(anvilPort), "--silent"], { stdio: "ignore" });
  const probe = createPublicClient({ transport: http(rpc) });
  for (let i = 0; ; i++) {
    try {
      await probe.getChainId();
      break;
    } catch {
      if (i > 120) throw new Error("anvil did not start");
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  // The index: a live and a dead entry for the intent, and one more.
  const rows = [
    row("https://alpha.example/mcp", "swap-eth-usd", "live"),
    row("https://dead.example/mcp", "swap-eth-usd", "listed"),
    row("https://lend.example/mcp", "lend-dai", "live"),
  ];
  const index = buildIndex(rows);
  mkdirSync(WORK, { recursive: true });
  writeFileSync(`${WORK}entries.jsonl`, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(`${WORK}root.json`, JSON.stringify({ root: index.root, count: index.count, incomplete: false }));

  const gatewayPort = await freePort();
  gatewayUrl = `http://127.0.0.1:${gatewayPort}/lookup`;
  const signer = privateKeyToAccount(GATEWAY_KEY);

  const operator = env.ROOT_NAME_OWNER as Address;
  const testClient = createTestClient({ mode: "anvil", transport: http(rpc) });
  await testClient.impersonateAccount({ address: operator });
  await testClient.setBalance({ address: operator, value: 10n ** 20n });

  const out = execFileSync(
    "forge",
    ["script", "test/e2e/SearchFork.s.sol:SearchFork", "--rpc-url", rpc, "--broadcast", "--unlocked", "--sender", operator, "--threads", "4"],
    {
      cwd: CONTRACTS,
      encoding: "utf8",
      env: childEnv({
        E2E_LOCAL_FORK: "true",
        E2E_PROVIDER: ALPHA,
        ENS_TREE_SALT: `ether8-e2e-${Date.now()}`,
        SEARCH_GATEWAY_URLS: gatewayUrl,
        SEARCH_GATEWAY_SIGNER: signer.address,
        INDEX_ROOT_JSON: `${WORK}root.json`,
      }),
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const found = /search resolver (0x[0-9a-fA-F]{40})/.exec(out)?.[1];
  assert.ok(found && isAddress(found), "the setup script printed no search resolver");
  resolver = found as Address;

  const chain = await onchain(createPublicClient({ transport: http(rpc) }) as Reader, resolver);
  // anvil's clock follows the wall clock from the fork, so the default `now` is chain time.
  gateway = createGateway({ chain, index, signer, ttl: 600 });
  const server = createGatewayServer({ gateway });
  server.listen(gatewayPort, "127.0.0.1");
  await once(server, "listening");
  stopGateway = () => server.close();
});

after(() => {
  stopGateway();
  anvil?.kill();
  rmSync(WORK, { recursive: true, force: true });
});

const client = (ccipRead?: Parameters<typeof createPublicClient>[0]["ccipRead"]) =>
  createPublicClient({ chain: sepolia, transport: http(rpc), ccipRead });
const ur = () => env.ENS_UNIVERSAL_RESOLVER as Address;

test("a never-seen typo resolves through the Universal Resolver to the canonical records", { skip: !ready }, async () => {
  const c = client();
  assert.equal(await c.getEnsAddress({ name: TYPO, universalResolverAddress: ur() }), ALPHA);
  assert.equal(await c.getEnsText({ name: TYPO, key: "canonical", universalResolverAddress: ur() }), "best.swap-eth-usd.ether8.eth");
  assert.equal(await c.getEnsText({ name: TYPO, key: "status", universalResolverAddress: ur() }), "live");
});

test("a low-confidence name answers no match: the default record", { skip: !ready }, async () => {
  const c = client();
  for (const name of ["audt.ether8.eth", "best.xyzzy.ether8.eth"]) {
    assert.equal(await c.getEnsAddress({ name, universalResolverAddress: ur() }), null);
    assert.equal(await c.getEnsText({ name, key: "status", universalResolverAddress: ur() }), "unresolved");
  }
});

test("a tampered proof fails resolution", { skip: !ready }, async () => {
  const tampering = client({
    async request({ data, sender }) {
      const res = await fetch(gatewayUrl, { method: "POST", body: JSON.stringify({ data, sender }) });
      const m = decodeMatch(((await res.json()) as { data: Hex }).data);
      m.proof[0] = `0x${"00".repeat(32)}`;
      return encodeMatch(m);
    },
  });
  // The Universal Resolver wraps the callback's revert, SearchResolver.InvalidProof().
  const invalidProof = toFunctionSelector("InvalidProof()").slice(2);
  await assert.rejects(tampering.getEnsAddress({ name: TYPO, universalResolverAddress: ur(), strict: true }), (err: Error) => {
    assert.match(String(err) + JSON.stringify(err, (_k, v) => (typeof v === "bigint" ? String(v) : v)), new RegExp(invalidProof));
    return true;
  });
});

test("after materialise the name resolves with no gateway", { skip: !ready }, async () => {
  const name = "best.ethusdswp.ether8.eth";
  const { match } = await gateway.answer(name);
  assert.equal(match.intent, "swap-eth-usd");

  const anyone = privateKeyToAccount("0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba");
  const testClient = createTestClient({ mode: "anvil", transport: http(rpc) });
  await testClient.setBalance({ address: anyone.address, value: 10n ** 18n });
  const wallet = createWalletClient({ account: anyone, chain: sepolia, transport: http(rpc) });
  const hash = await wallet.writeContract({ address: resolver, abi: SEARCH_ABI, functionName: "materialise", args: [dnsEncode(name), encodeMatch(match)] });
  const receipt = await client().waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, "success");
  console.log(`materialise gas used: ${receipt.gasUsed}`);

  const offline = client({ request: async () => assert.fail("the gateway was asked") });
  assert.equal(await offline.getEnsAddress({ name, universalResolverAddress: ur() }), ALPHA);
  assert.equal(await offline.getEnsText({ name, key: "canonical", universalResolverAddress: ur() }), "best.swap-eth-usd.ether8.eth");
});
