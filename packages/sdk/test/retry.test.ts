// A scripted JSON-RPC server: no chain needed.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { test } from "node:test";
import { encodeErrorResult, parseAbi, toHex, zeroAddress } from "viem";
import { resolve } from "../src/resolve.ts";

const notFound = encodeErrorResult({
  abi: parseAbi(["error ResolverNotFound(bytes name)"]),
  errorName: "ResolverNotFound",
  args: [toHex("x")],
});
const behind = { code: -32000, message: "block not found" };
const offchain = {
  code: 3,
  message: "execution reverted",
  data: encodeErrorResult({
    abi: parseAbi(["error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)"]),
    errorName: "OffchainLookup",
    args: [zeroAddress, ["https://gateway.invalid/{data}"], "0x", "0x12345678", "0x"],
  }),
};
const reverted = { code: 3, message: "execution reverted", data: notFound };

/** Resolve against a node whose successive eth_calls fail with `errors`. */
async function run(errors: object[]) {
  let calls = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const { id, method } = JSON.parse(body);
      const reply =
        method === "eth_getBlockByNumber"
          ? { result: { number: "0x1", timestamp: "0x1", transactions: [] } }
          : { error: errors[calls++] };
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await resolve("best.swap-eth-usd.ether8.eth", { rpcUrl, universalResolver: zeroAddress });
  } finally {
    server.close();
  }
}

test("a node that is behind is asked once more, and only once", async () => {
  assert.equal((await run([behind, reverted])).state, "unresolved");
  await assert.rejects(run([behind, behind, reverted]), /block not found/);
});

test("a name only the search gateway can answer is unresolved (offchain), not an error", async () => {
  assert.deepEqual(await run([offchain]), { state: "unresolved", name: "best.swap-eth-usd.ether8.eth", reason: "offchain" });
});

test("search never leaves the trusted root: foreign and invalid names make no call at all", async () => {
  let calls = 0;
  const server = createServer((request, response) => {
    calls++;
    request.resume();
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "unexpected" } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const config = { rpcUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, universalResolver: zeroAddress, search: true };
  try {
    for (const [name, reason] of [
      ["vitalik.eth", "untrusted_root"],
      ["best.swap-eth-usd.evil.eth", "untrusted_root"],
      ["ether8.eth.evil.eth", "untrusted_root"],
      ["ether8.eth", "invalid_name"],
      ["a.b.c.ether8.eth", "invalid_name"],
      ["bad\u0000name.ether8.eth", "invalid_name"],
    ]) {
      assert.deepEqual(await resolve(name, config), { state: "no_match", reason }, name);
    }
    assert.equal(calls, 0);
    // a misspelling under the root is searched: that does reach the node
    await assert.rejects(resolve("swpa-eth-usd.ether8.eth", config));
    assert.ok(calls > 0);
  } finally {
    server.close();
  }
});
