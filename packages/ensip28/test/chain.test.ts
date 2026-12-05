// Runs the RPC adapter against real contract behaviour on a local anvil, and against a stub
// node for errors anvil does not produce.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { type Hex, createPublicClient, encodeAbiParameters, encodeErrorResult, http, parseAbi } from "viem";
import { rpcAccountChain } from "../src/chain.ts";
import { type AccountChain, verifyAccount, verifyAll } from "../src/verify.ts";

const ACCOUNT = "0x00000000000000000000000000000000000e8a01";
const OTHER = "0x00000000000000000000000000000000000e8a02";
const HASH: Hex = `0x${"11".repeat(32)}`;
const MAGIC = "1626ba7e".padEnd(64, "0");
const NOW = 1_800_000_000n;
const CTX = { recordsChainId: 31337n, node: HASH, accountChainId: 31337n, now: NOW };
const RECORD = encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [NOW + 60n, "0x1234"]);

const client = (url: string) => createPublicClient({ transport: http(url, { retryCount: 0, timeout: 20_000 }) });

/** Runtime that returns the first `length` bytes of the magic word followed by zeros. */
const returns = (word: string, length: number): Hex =>
  `0x7f${word}600052600060205260${length.toString(16).padStart(2, "0")}6000f3`;

/** Runtime that reverts with `data`. */
function revertsWith(data: Hex): Hex {
  const length = ((data.length - 2) / 2).toString(16).padStart(4, "0");
  return `0x61${length}61000f60003961${length}6000fd${data.slice(2)}`;
}

let anvil: ChildProcess;
let gateway: Server;
let gatewayHits = 0;
let local: ReturnType<typeof client>;
let chain: AccountChain;

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`)),
  );

const setCode = (account: string, code: Hex) =>
  local.request({ method: "anvil_setCode", params: [account, code] } as never);

before(async () => {
  anvil = spawn("anvil", ["--port", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  const url = await new Promise<string>((resolve, reject) => {
    let out = "";
    anvil.on("error", reject);
    anvil.stdout!.on("data", (chunk) => {
      out += chunk;
      const m = out.match(/Listening on (127\.0\.0\.1:\d+)/);
      if (m) resolve(`http://${m[1]}`);
    });
  });
  local = client(url);
  chain = await rpcAccountChain(local);
  gateway = createServer((_, res) => {
    gatewayHits++;
    res.setHeader("content-type", "application/json");
    res.end('{"data":"0x"}');
  });
});

after(() => {
  anvil.kill();
  gateway.close();
});

for (const [name, code, expected] of [
  ["magic word", returns(MAGIC, 32), "magic"],
  ["magic word with an extra word", returns(MAGIC, 64), "magic"],
  ["31 bytes of the magic word", returns(MAGIC, 31), "other"],
  ["dirty bytes after the magic selector", returns("1626ba7e".padEnd(64, "1"), 32), "other"],
  ["no return data", "0x00", "other"],
  ["revert", "0x60006000fd", "reverted"],
  ["invalid opcode", "0xfe", "reverted"],
  ["stack underflow", "0x01", "reverted"],
  ["bad jump", "0x600056", "reverted"],
  ["out of gas", "0x5b600056", "reverted"],
] as const) {
  test(`isValidSignature: ${name} is ${expected}`, async () => {
    await setCode(ACCOUNT, code);
    assert.equal(await chain.isValidSignature(ACCOUNT, HASH, "0x1234"), expected);
  });
}

test("an OffchainLookup revert is a revert and no gateway is contacted", async () => {
  const url = await listen(gateway);
  const data = encodeErrorResult({
    abi: parseAbi(["error OffchainLookup(address,string[],bytes,bytes4,bytes)"]),
    errorName: "OffchainLookup",
    args: [ACCOUNT, [`${url}/{sender}`], "0x", "0x12345678", "0x"],
  });
  await setCode(ACCOUNT, revertsWith(data));
  assert.equal(await chain.isValidSignature(ACCOUNT, HASH, "0x1234"), "reverted");
  assert.equal(gatewayHits, 0);
});

test("a failing wallet does not affect another listed account", async () => {
  await setCode(ACCOUNT, "0xfe");
  await setCode(OTHER, returns(MAGIC, 32));
  const got = await verifyAll(chain, CTX, [
    { account: ACCOUNT, record: RECORD },
    { account: OTHER, record: RECORD },
  ]);
  assert.deepEqual(got, [
    { verified: false, reason: "erc1271_reverted" },
    { verified: true, reason: null },
  ]);
});

test("a client on another chain is refused", async () => {
  await assert.rejects(verifyAccount(chain, { ...CTX, accountChainId: 1n }, ACCOUNT, RECORD), /different chain/);
});

/** A node that answers `eth_chainId` and fails every `eth_call` as given. */
async function stub(status: number, error: { code: number; message: string }) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { id, method } = JSON.parse(body);
      const ok = method === "eth_chainId";
      res.statusCode = ok ? 200 : status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, ...(ok ? { result: "0x7a69" } : { error }) }));
    });
  });
  const failing = await rpcAccountChain(client(await listen(server)));
  return { call: () => failing.isValidSignature(ACCOUNT, HASH, "0x1234"), close: () => server.close() };
}

for (const [name, error] of [
  ["a revert without data reported as -32000", { code: -32000, message: "execution reverted" }],
  ["an EVM error reported as -32003", { code: -32003, message: "EVM error: InvalidFEOpcode" }],
  ["out of gas reported as -32003", { code: -32003, message: "out of gas: gas required exceeds: 16777216" }],
  ["geth's invalid opcode as -32000", { code: -32000, message: "invalid opcode: INVALID" }],
  ["geth's stack underflow as -32000", { code: -32000, message: "stack underflow (0 <=> 2)" }],
  ["geth's bad jump as -32000", { code: -32000, message: "invalid jump destination" }],
] as const) {
  test(`${name} is reverted`, async () => {
    const node = await stub(200, error);
    try {
      assert.equal(await node.call(), "reverted");
    } finally {
      node.close();
    }
  });
}

for (const [name, status, error] of [
  ["rate limit", 429, { code: -32005, message: "rate limit exceeded" }],
  ["internal node error", 200, { code: -32603, message: "internal error" }],
  ["missing state", 200, { code: -32000, message: "missing trie node" }],
] as const) {
  test(`${name}: thrown, not turned into a verdict`, async () => {
    const node = await stub(status, error);
    try {
      await assert.rejects(node.call());
    } finally {
      node.close();
    }
  });
}
