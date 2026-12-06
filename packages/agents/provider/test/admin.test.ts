// The operator's calls from a provider's account: who may ask, and for what. No chain.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Address, type Hex, concatHex, decodeFunctionData, encodeAbiParameters, erc20Abi, pad, parseAbi, toHex, verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { namehash, packetToBytes } from "viem/ens";
import { type AdminRequest, admin, adminDomain, adminMessage, adminTypes, readRecord } from "../src/admin.ts";

const operator = privateKeyToAccount(generatePrivateKey());
const provider: Address = "0x1111111111111111111111111111111111111111";
const other: Address = "0x2222222222222222222222222222222222222222";
const hook: Address = "0x5555555555555555555555555555555555555555";
const usdc: Address = "0x6666666666666666666666666666666666666666";
const resolver: Address = "0x7777777777777777777777777777777777777777";
const dnsName: Hex = "0x05616c706861";
const chain = 11155111;
const hookAbi = parseAbi(["function optIn(string intent, uint32 version)", "function optOut(string intent)", "function withdrawBond(string intent)"]);
const resolverAbi = parseAbi(["function setData(bytes name, string key, bytes value)"]);
const packed = (...accounts: Address[]) => concatHex(accounts.map((a) => pad(a)));
const consentOf = (expiresAt: number, signatureBytes = 65) =>
  encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [BigInt(expiresAt), `0x${"11".repeat(signatureBytes)}`]);

let clock = 1_000_000;
let held: Hex = packed(provider);
let verified = 0;
const sent: { to: Address; data: Hex }[] = [];
const options = {
  label: "alpha",
  hook,
  usdc,
  operator: operator.address,
  provider,
  chainId: chain,
  dnsName,
  resolver: async () => resolver,
  readData: async () => held,
  verify: (message: AdminRequest, signature: Hex) => {
    verified++;
    return verifyTypedData({ address: operator.address, domain: adminDomain(chain), types: adminTypes, primaryType: "Admin", message: adminMessage(message), signature });
  },
  send: async (to: Address, data: Hex) => (sent.push({ to, data }), "0xabc" as Hex),
  now: () => clock,
};
const handle = admin(options);

let nonce = 0;
async function ask(over: Partial<AdminRequest> = {}, signer = operator) {
  const request: AdminRequest = {
    hook,
    label: "alpha",
    call: "optIn",
    intent: "swap-eth-usd",
    value: "1",
    key: "",
    data: "0x",
    nonce: String(++nonce),
    issuedAt: String(clock),
    expiry: String(clock + 100),
    ...over,
  };
  const signature = await signer.signTypedData({ domain: adminDomain(chain), types: adminTypes, primaryType: "Admin", message: adminMessage(request) });
  const body = JSON.stringify({ request, signature });
  return { request, signature, body, handle: () => handle(body) };
}
// each test starts a minute later, so the limit on requests per minute is not what it tests
const nextMinute = () => (clock += 61);

test("the calls are sent to the right contract with the right arguments", async () => {
  sent.length = 0;
  const list = `accounts[${chain}]`;
  const consentKey = `accounts[${chain}][${other}]`;
  const consent = consentOf(clock + 10_000);
  held = packed(provider, other);
  const cases: [Partial<AdminRequest>, (s: (typeof sent)[0]) => void][] = [
    [{ call: "approve", intent: "", value: "100000" }, (s) => {
      assert.equal(s.to, usdc);
      assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: s.data }).args, [hook, 100000n]);
    }],
    [{ call: "optIn", value: "3" }, (s) => {
      assert.equal(s.to, hook);
      assert.deepEqual(decodeFunctionData({ abi: hookAbi, data: s.data }).args, ["swap-eth-usd", 3]);
    }],
    [{ call: "optOut", intent: "featured.swap-eth-usd" }, (s) => assert.deepEqual(decodeFunctionData({ abi: hookAbi, data: s.data }).args, ["featured.swap-eth-usd"])],
    [{ call: "withdrawBond" }, (s) => assert.equal(decodeFunctionData({ abi: hookAbi, data: s.data }).functionName, "withdrawBond")],
    [{ call: "setData", intent: "", key: list, data: packed(provider, other) }, (s) => {
      assert.equal(s.to, resolver);
      assert.deepEqual(decodeFunctionData({ abi: resolverAbi, data: s.data }).args, [dnsName, list, packed(provider, other)]);
    }],
    [{ call: "setData", intent: "", key: consentKey, data: consent }, (s) => assert.deepEqual(decodeFunctionData({ abi: resolverAbi, data: s.data }).args, [dnsName, consentKey, consent])],
  ];
  for (const [over, check] of cases) {
    nextMinute();
    const result = await (await ask(over)).handle();
    assert.deepEqual(result, { status: 200, body: { transaction: "0xabc" } }, JSON.stringify(over));
    check(sent.at(-1)!);
  }
  assert.equal(sent.length, cases.length);
  held = packed(provider);
});

test("only the records of the operator's accounts can be written, and the list keeps what it had", async () => {
  sent.length = 0;
  nextMinute();
  // seven seconds apart: ten requests a minute are the most there are room for
  const setData = (key: string, data: Hex) => ask({ call: "setData", intent: "", key, data }).then((r) => ((clock += 7), r.handle()));
  const list = `accounts[${chain}]`;
  const consentKey = `accounts[${chain}][${other}]`;
  held = packed(provider, other);
  const refused = [
    await setData("text:name", "0x"),
    await setData("accounts[1]", packed(provider)),
    await setData(`accounts[${chain}][0x${"AB".repeat(20)}]`, consentOf(clock + 10_000)),
    // a consent for an account the list does not hold
    await setData(`accounts[${chain}][0x${"cd".repeat(20)}]`, consentOf(clock + 10_000)),
    await setData(list, packed(other)),
    await setData(list, packed(provider)),
    await setData(list, "0x1234"),
    await setData(list, `0x${"01".repeat(12)}${provider.slice(2)}`),
    await setData(consentKey, "0x1234"),
    await setData(consentKey, consentOf(clock - 1)),
    await setData(consentKey, consentOf(clock + 10_000, 64)),
  ];
  for (const r of refused) assert.equal(r.status, 400, JSON.stringify(r));
  // a key or data on a call that takes none
  nextMinute();
  assert.equal((await (await ask({ call: "optOut", key: "x" })).handle()).status, 400);
  assert.equal((await (await ask({ call: "optOut", data: "0x00" })).handle()).status, 400);
  assert.equal(sent.length, 0);
  held = packed(provider);
});

test("a nonce works once, in this process and not in another", async () => {
  sent.length = 0;
  nextMinute();
  const request = await ask();
  assert.equal((await request.handle()).status, 200);
  assert.deepEqual(await request.handle(), { status: 409, body: { error: "nonce already used" } });
  assert.equal(sent.length, 1);
  // a restart: a new process takes nothing issued before it started
  clock += 5;
  const restarted = admin({ ...options, now: () => clock });
  assert.equal((await restarted(request.body)).status, 401);
  const fresh = await ask();
  assert.equal((await restarted(fresh.body)).status, 200);
});

test("an expired request, or one valid for too long or from the future, is refused", async () => {
  sent.length = 0;
  nextMinute();
  assert.equal((await (await ask({ expiry: String(clock) })).handle()).status, 401);
  assert.equal((await (await ask({ expiry: String(clock + 121) })).handle()).status, 401);
  assert.equal((await (await ask({ issuedAt: String(clock + 31), expiry: String(clock + 100) })).handle()).status, 401);
  const late = await ask({ expiry: String(clock + 10) });
  clock += 11;
  assert.equal((await late.handle()).status, 401);
  assert.equal(sent.length, 0);
});

test("only the operator's signature, for this provider and hook and a listed call, is taken", async () => {
  sent.length = 0;
  nextMinute();
  const stranger = privateKeyToAccount(generatePrivateKey());
  assert.equal((await (await ask({}, stranger)).handle()).status, 401);
  const optIn = await ask();
  assert.equal((await handle(JSON.stringify({ request: { ...optIn.request, call: "withdrawBond" }, signature: optIn.signature }))).status, 401);
  nextMinute();
  assert.equal((await (await ask({ label: "beta" })).handle()).status, 400);
  assert.equal((await (await ask({ hook: other })).handle()).status, 400);
  assert.equal((await (await ask({ call: "transfer" as never })).handle()).status, 400);
  assert.equal((await (await ask({ intent: "x; drop" })).handle()).status, 400);
  assert.equal((await (await ask({ intent: "a.b" })).handle()).status, 400);
  assert.equal((await (await ask({ call: "approve", intent: "swap-eth-usd" })).handle()).status, 400);
  assert.equal((await handle("not json")).status, 400);
  assert.equal((await (await ask({ call: "optIn", value: "4294967296" })).handle()).status, 400);
  assert.equal(sent.length, 0);
});

test("an amount past 2^256 is refused and costs no nonce", async () => {
  sent.length = 0;
  nextMinute();
  // nobody can sign such an amount, so the request is made by hand
  const real = await ask({ call: "approve", intent: "", value: "1" });
  const huge = JSON.stringify({ request: { ...real.request, value: "9".repeat(78) }, signature: real.signature });
  assert.equal((await handle(huge)).status, 400);
  assert.equal((await handle(huge)).status, 400);
  assert.equal(sent.length, 0);
});

test("a send that failed leaves the nonce free", async () => {
  nextMinute();
  const failing = admin({ ...options, now: () => clock, send: async () => { throw new Error("rpc down"); } });
  const request = await ask();
  assert.equal((await failing(request.body)).status, 502);
  assert.equal((await failing(request.body)).status, 502);
});

test("the same request twice at once is one call", async () => {
  nextMinute();
  held = packed(provider);
  const slow = admin({ ...options, now: () => clock, readData: async () => (await new Promise((done) => setTimeout(done, 20)), held) });
  const request = await ask({ call: "setData", intent: "", key: `accounts[${chain}]`, data: packed(provider, other) });
  sent.length = 0;
  const [a, b] = await Promise.all([slow(request.body), slow(request.body)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(sent.length, 1);
});

test("junk costs no node call and does not keep a good request out", async () => {
  nextMinute();
  const reads: string[] = [];
  const watched = admin({ ...options, now: () => clock, readData: async () => (reads.push("read"), held), resolver: async () => (reads.push("resolver"), resolver) });
  const stranger = privateKeyToAccount(generatePrivateKey());
  const junk = await ask({ call: "setData", intent: "", key: `accounts[${chain}]`, data: packed(provider) }, stranger);
  for (let i = 0; i < 200; i++) assert.equal((await watched(junk.body)).status, 401);
  assert.deepEqual(reads, []);
  assert.equal((await watched(JSON.stringify({ request: { ...junk.request, hook: {} }, signature: junk.signature }))).status, 400);
  assert.equal((await watched((await ask()).body)).status, 200);
});

test("a record is read through the resolver's resolve call, wrapped twice in bytes, empty when never set", async () => {
  const asked: { name: Hex; data: Hex }[] = [];
  const answers: Hex[] = [
    // `data(...)` of a list holding one account, as a resolver returns it from `resolve`
    encodeAbiParameters([{ type: "bytes" }], [packed(provider)]),
    encodeAbiParameters([{ type: "bytes" }], ["0x"]),
  ];
  const client = {
    readContract: async ({ address, args }: { address: Address; args: [Hex, Hex] }) => {
      assert.equal(address, resolver);
      asked.push({ name: args[0], data: args[1] });
      return answers.shift();
    },
  } as never;
  assert.equal(await readRecord(client, resolver, "alpha.providers.ether8.eth", "accounts[11155111]"), packed(provider));
  assert.equal(await readRecord(client, resolver, "alpha.providers.ether8.eth", "accounts[11155111][0xab]"), "0x");
  // the name goes DNS-encoded, and the call is `data(node, key)`
  assert.equal(asked[0].name, toHex(packetToBytes("alpha.providers.ether8.eth")));
  assert.deepEqual(decodeFunctionData({ abi: parseAbi(["function data(bytes32 node, string key)"]), data: asked[0].data }).args, [
    namehash("alpha.providers.ether8.eth"),
    "accounts[11155111]",
  ]);
});
