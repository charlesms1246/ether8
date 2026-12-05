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
