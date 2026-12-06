// The provider (this package) and the buyer's SDK are separate packages that must agree on two
// things they each write out: the receipt a provider signs for an order, and the gas padding. They
// cannot share code (each ships as its own image), so this test is what ties the copies together.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { type Address, type PublicClient, keccak256, stringToHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { fetchDelivery, paddedGas as sdkPaddedGas, signReceipt } from "../../sdk/src/buy.ts";
import { receiptSigner } from "../provider/src/deliver.ts";
import { paddedGas as agentPaddedGas } from "../src/wallet.ts";

const provider = privateKeyToAccount(generatePrivateKey());
const hook: Address = "0x5555555555555555555555555555555555555555";
const orderId = keccak256(stringToHex("an order"));
const record = {
  buyer: "0x1111111111111111111111111111111111111111" as Address,
  provider: provider.address,
  price: 10_000n,
  fee: 1000n,
  pool: 1,
  due: 1,
  window: 600,
  requestHash: keccak256(stringToHex("the request")),
};
const response = '{"jsonrpc":"2.0","id":1,"result":{"amountOut":"7"}}';
const responseHash = keccak256(stringToHex(response));

test("a receipt the provider signs is the one the SDK signs and accepts", async () => {
  const bySigner = await receiptSigner(provider, sepolia.id, hook)(orderId, record.requestHash, responseHash);
  const bySdk = await signReceipt({ chain: sepolia, account: provider, hook, orderId, record, responseHash });
  assert.equal(bySigner, bySdk, "same typed data, same key, same signature");

  const server = createServer((_, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ response, providerSignature: bySigner }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/agents/alpha/mcp`;
    const fetched = await fetchDelivery({ endpoint, chain: sepolia, hook, orderId, record });
    assert.equal(fetched.responseHash, responseHash);
    // a receipt for another hook is not accepted: the domain is part of what is signed
    const elsewhere = await receiptSigner(provider, sepolia.id, "0x6666666666666666666666666666666666666666")(orderId, record.requestHash, responseHash);
    server.removeAllListeners("request");
    server.on("request", (_, res) => res.end(JSON.stringify({ response, providerSignature: elsewhere })));
    await assert.rejects(fetchDelivery({ endpoint, chain: sepolia, hook, orderId, record }), /does not match/);
  } finally {
    server.close();
  }
});

test("both copies of paddedGas add half to the node's estimate, up to the block's limit", async () => {
  const call = { account: provider, address: hook, abi: [], functionName: "x" } as never;
  for (const [estimate, blockLimit] of [
    [100_000n, 30_000_000n], // padded
    [1n, 30_000_000n], // rounds down
    [25_000_000n, 30_000_000n], // padding would pass the limit
    [40_000_000n, 30_000_000n], // the estimate itself is above it
  ] as const) {
    const client = { estimateContractGas: async () => estimate, getBlock: async () => ({ gasLimit: blockLimit }) } as unknown as PublicClient;
    assert.equal(await sdkPaddedGas(client, call), await agentPaddedGas(client, call), `estimate ${estimate}, limit ${blockLimit}`);
  }
  const small = { estimateContractGas: async () => 100_000n, getBlock: async () => ({ gasLimit: 30_000_000n }) } as unknown as PublicClient;
  assert.equal(await agentPaddedGas(small, call), 150_000n, "and the padding is half");
});
