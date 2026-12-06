// `prepareOrder` and `routerCall` build a purchase without signing or sending anything; `buy` is
// made of them. A fake node answers the reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Address,
  type Hex,
  type PublicClient,
  decodeAbiParameters,
  getAddress,
  keccak256,
  stringToHex,
  verifyTypedData,
  zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { orderTypedData, prepareOrder, routerCall } from "../src/buy.ts";

const HOOK: Address = "0x5555555555555555555555555555555555555555";
const USDC: Address = "0x1111111111111111111111111111111111111111";
const TICKET: Address = "0x0000000000000000000000000000000000000fff";
const ALIASES: Address = "0x6666666666666666666666666666666666666666";
const ROOT: Hex = `0x${"ab".repeat(32)}`;

function node(over: { epoch?: bigint; usdcFirst?: boolean } = {}) {
  const usdcFirst = over.usdcFirst ?? true;
  const key = usdcFirst
    ? { currency0: USDC, currency1: TICKET, fee: 0x800000, tickSpacing: 1, hooks: HOOK }
    : { currency0: TICKET, currency1: USDC, fee: 0x800000, tickSpacing: 1, hooks: HOOK };
  const pools: string[] = [];
  return {
    pools,
    client: {
      getBlock: async () => ({ timestamp: 1_000n }),
      readContract: async (call: { functionName: string; args?: readonly unknown[] }) => {
        if (call.functionName === "routing") {
          pools.push(call.args![0] as string);
          return [over.epoch ?? 7n, 1, 10_000n, 1_000n, [], [], [], 0];
        }
        if (call.functionName === "poolKey") return key;
        if (call.functionName === "USDC") return USDC;
        if (call.functionName === "ALIASES") return ALIASES;
        if (call.functionName === "ROOT_NODE") return ROOT;
        throw new Error(`unexpected read ${call.functionName}`);
      },
    } as unknown as PublicClient,
  };
}

const buyer = privateKeyToAccount(generatePrivateKey());
const base = { hook: HOOK, intent: "swap-eth-usd", buyer: buyer.address, request: '{"a":1}', maxEth: 10n ** 15n, nonce: 5n };

test("an order is prepared for the buyer: price and fee read live, the request hashed, nothing signed", async () => {
  const { client, pools } = node();
  const p = await prepareOrder(client, 11155111, base);
  assert.deepEqual(pools, ["swap-eth-usd"]);
  assert.equal(p.paid, 11_000n);
  assert.equal(p.order.maxPrice, 10_000n);
  assert.equal(p.order.buyer, buyer.address);
  assert.equal(p.order.requestHash, keccak256(stringToHex('{"a":1}')));
  assert.equal(p.order.deadline, 1_300n);
  assert.equal(p.order.nonce, 5n);
  assert.equal(p.ticket, TICKET);
  assert.equal(p.usdcFirst, true);
  const featured = await prepareOrder(client, 11155111, { ...base, qualifier: "featured" });
  assert.equal(featured.pool, "featured.swap-eth-usd");
  assert.notEqual(featured.order.intentNode, p.order.intentNode, "the title is part of the order");
  assert.equal((await prepareOrder(client, 1, { ...base, nonce: undefined })).order.nonce > 0n, true, "a random nonce by default");
});

test("no snapshot, no order", async () => {
  await assert.rejects(prepareOrder(node({ epoch: 0n }).client, 1, base), /no routing snapshot/);
});

test("the typed data is what the hook verifies: the buyer's signature over it is valid for the order", async () => {
  const p = await prepareOrder(node().client, 11155111, base);
  const typed = orderTypedData(p.chainId, p.hook, p.order);
  assert.equal(typed.primaryType, "Order");
  assert.equal(typed.domain.verifyingContract, HOOK);
  const signature = await buyer.signTypedData(typed);
  assert.equal(await verifyTypedData({ address: buyer.address, ...typed, signature }), true);
});

for (const usdcFirst of [true, false]) {
  test(`the router call carries the signed order to the ticket pool (USDC is currency${usdcFirst ? 0 : 1})`, async () => {
    const p = await prepareOrder(node({ usdcFirst }).client, 11155111, base);
    const signature: Hex = `0x${"cd".repeat(65)}`;
    const { commands, inputs, deadline } = routerCall(p, signature);
    assert.equal(commands, "0x1004", "a v4 swap, then a sweep of the ETH left");
    assert.equal(deadline, p.order.deadline);

    const [actions, params] = decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], inputs[0]);
    assert.equal(actions, "0x08080c0f", "two exact-output swaps, settle ETH, take the ticket");
    const swap = [
      {
        type: "tuple",
        components: [
          { name: "poolKey", type: "tuple", components: [
            { name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" },
            { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" } ] },
          { name: "zeroForOne", type: "bool" }, { name: "amountOut", type: "uint128" }, { name: "amountInMaximum", type: "uint128" },
          { name: "hookData", type: "bytes" },
        ],
      },
    ] as const;
    const [first] = decodeAbiParameters(swap, params[0]);
    assert.equal(first.poolKey.currency0, zeroAddress);
    assert.equal(first.amountOut, 11_000n, "the ETH swap buys exactly price + fee USDC");
    assert.equal(first.amountInMaximum, 10n ** 15n);
    const [second] = decodeAbiParameters(swap, params[1]);
    assert.equal(second.zeroForOne, usdcFirst);
    assert.equal(second.amountOut, 1n, "one ticket");
    assert.equal(second.amountInMaximum, 11_000n);
    const [order, sig, request] = decodeAbiParameters(
      [
        { type: "tuple", components: [
          { name: "buyer", type: "address" }, { name: "intentNode", type: "bytes32" }, { name: "maxPrice", type: "uint256" },
          { name: "requestHash", type: "bytes32" }, { name: "deadline", type: "uint256" }, { name: "nonce", type: "uint256" } ] },
        { type: "bytes" },
        { type: "bytes" },
      ],
      second.hookData,
    );
    assert.deepEqual({ ...order }, { ...p.order });
    assert.equal(sig, signature);
    assert.equal(request, stringToHex('{"a":1}'));
    assert.deepEqual(decodeAbiParameters([{ type: "address" }, { type: "uint256" }], params[2]), [zeroAddress, 10n ** 15n]);
    assert.deepEqual(decodeAbiParameters([{ type: "address" }, { type: "uint256" }], params[3]), [getAddress(TICKET), 1n]);
  });
}
