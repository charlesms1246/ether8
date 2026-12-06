// A local x402 server: the payment is really signed, and no chain is needed.
import assert from "node:assert/strict";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { after, test } from "node:test";
import { type Address, verifyTypedData } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import {
  MAX_CALLS_PER_EPOCH,
  PAYER_ACCOUNT_BASE,
  POOL_ACCOUNT,
  PROBER_ACCOUNT,
  PROVIDER_ACCOUNT,
  fundingPlan,
  funded,
  topUp,
  paidCall,
  payer,
} from "../src/call.ts";

// the public test mnemonic
const mnemonic = "test test test test test test test test test test test junk";
const asset: Address = "0x3333333333333333333333333333333333333333";
const payTo: Address = "0x4444444444444444444444444444444444444444";
const limits = { network: "eip155:11155111" as const, asset, maxPrice: 1000n, timeoutMs: 2000 };

type Handler = (request: IncomingMessage, response: ServerResponse) => void;
const servers: ReturnType<typeof createServer>[] = [];
async function serve(handler: Handler) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
}
after(() => servers.forEach((s) => s.close()));

const json = (response: ServerResponse, status: number, value: unknown, headers = {}) => {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(value));
};

/** Ask `amount` of `token`, and record the payments offered. */
function paywall(amount: string, token: Address, paid: any[]): Handler {
  return (request, response) => {
    const signature = request.headers["payment-signature"];
    if (typeof signature === "string") {
      paid.push(JSON.parse(Buffer.from(signature, "base64").toString()));
      return json(response, 200, { price: 1 });
    }
    const required = {
      x402Version: 2,
      resource: { url: "http://localhost/mcp" },
      accepts: [
        {
          scheme: "exact",
          network: limits.network,
          amount,
          asset: token,
          payTo,
          maxTimeoutSeconds: 60,
          extra: { name: "USDC", version: "2" },
        },
      ],
    };
    json(response, 402, {}, { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64") });
  };
}

test("pays an offer within the limit with a signature from the given account", async () => {
  const paid: any[] = [];
  const account = payer(mnemonic, 0, 6_000_000n, 0);
  const sample = await paidCall(await serve(paywall("1000", asset, paid)), { q: 1 }, account, limits);
  assert.ok(sample.ok);
  assert.deepEqual(sample.body, { price: 1 });
  assert.equal(paid.length, 1);
  const { authorization, signature } = paid[0].payload;
  assert.equal(authorization.from, account.address);
  assert.equal(authorization.value, "1000");
  const valid = await verifyTypedData({
    address: account.address,
    signature,
    domain: { name: "USDC", version: "2", chainId: 11155111, verifyingContract: asset },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: authorization,
  });
  assert.ok(valid);
});

test("the latency is both legs, without the time to sign between them", async () => {
  const wall = paywall("1000", asset, []);
  const delays = { offer: 0, offerBody: 0, paid: 0 };
  const url = await serve((request, response) => {
    if (request.headers["payment-signature"]) return void setTimeout(() => wall(request, response), delays.paid);
    // the offer's headers, then its body
    setTimeout(() => {
      const end = response.end.bind(response);
      response.end = ((body: string) => {
        response.flushHeaders();
        setTimeout(() => end(body), delays.offerBody);
        return response;
      }) as typeof response.end;
      wall(request, response);
    }, delays.offer);
  });
  const account = payer(mnemonic, 0, 6_000_000n, 4);
  const slowSigner = {
    ...account,
    signTypedData: async (typed: Parameters<typeof account.signTypedData>[0]) => {
      await new Promise((done) => setTimeout(done, 400));
      return account.signTypedData(typed);
    },
  } as typeof account;
  const measure = async (next: Partial<typeof delays>) => {
    Object.assign(delays, { offer: 0, offerBody: 0, paid: 0 }, next);
    const sample = await paidCall(url, {}, slowSigner, limits);
    assert.ok(sample.ok);
    return sample.latencyMs;
  };
  const none = await measure({});
  assert.ok(none < 300, String(none));
  for (const next of [{ offer: 300 }, { offerBody: 300 }, { paid: 300 }, { offer: 150, paid: 150 }]) {
    const latency = await measure(next);
    assert.ok(latency >= 290 && latency < 600, `${JSON.stringify(next)}: ${latency}`);
  }
});

test("never pays above the limit or in another asset", async () => {
  const paid: any[] = [];
  const account = payer(mnemonic, 0, 6_000_000n, 1);
  for (const server of [paywall("1001", asset, paid), paywall("1", payTo, paid)]) {
    assert.equal((await paidCall(await serve(server), {}, account, limits)).ok, false);
  }
  assert.equal(paid.length, 0);
});

test("a known stablecoin other than the configured asset is not paid", async () => {
  const paid: any[] = [];
  // Circle's USDC on Sepolia, which the client allows by default
  const usdc: Address = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
  const account = payer(mnemonic, 0, 6_000_000n, 3);
  assert.equal((await paidCall(await serve(paywall("1", usdc, paid)), {}, account, limits)).ok, false);
  const configured = { ...limits, asset: usdc };
  assert.ok((await paidCall(await serve(paywall("1000", usdc, paid)), {}, account, configured)).ok);
  assert.equal((await paidCall(await serve(paywall("1001", usdc, paid)), {}, account, configured)).ok, false);
  assert.equal(paid.length, 1);
});

test("errors, redirects, oversized, non-JSON and slow answers are unavailable", async () => {
  const account = payer(mnemonic, 0, 6_000_000n, 2);
  const target = await serve((_, response) => json(response, 200, { price: 1 }));
  const handlers: Handler[] = [
    (_, response) => json(response, 500, {}),
    (_, response) => void response.writeHead(307, { location: target }).end(),
    (_, response) => json(response, 200, { big: "x".repeat(70_000) }),
    (_, response) => void response.end("not json"),
    () => {},
  ];
  for (const handler of handlers) {
    const url = await serve(handler);
    assert.equal((await paidCall(url, {}, account, { ...limits, timeoutMs: 300 })).ok, false);
  }
  servers.forEach((s) => s.closeAllConnections());
});

test("payers differ by prober, epoch and call, in the reserved key range", () => {
  const addresses = [
    payer(mnemonic, 0, 6_000_000n, 0),
    payer(mnemonic, 1, 6_000_000n, 0),
    payer(mnemonic, 0, 6_000_001n, 0),
    payer(mnemonic, 0, 6_000_000n, 1),
  ].map((a) => a.address);
  assert.equal(new Set(addresses).size, 4);
  assert.ok(PAYER_ACCOUNT_BASE >= 100);
  assert.throws(() => payer(mnemonic, 0, 1n, 128));
});

test("each role derives its keys under its own HD account", () => {
  const at = (path: `m/44'/60'/${string}`) => mnemonicToAccount(mnemonic, { path }).address;
  const role = (accountIndex: number, addressIndex: number) =>
    mnemonicToAccount(mnemonic, { accountIndex, addressIndex }).address;
  // the paths in the table are the keys actually derived; providers use the default path
  assert.equal(mnemonicToAccount(mnemonic, { addressIndex: 1 }).address, at("m/44'/60'/0'/0/1"));
  assert.equal(role(PROBER_ACCOUNT, 3), at("m/44'/60'/1'/0/3"));
  assert.equal(role(POOL_ACCOUNT, 0), at("m/44'/60'/2'/0/0"));
  assert.equal(payer(mnemonic, 3, 7n, 5).address, at(`m/44'/60'/103'/0/${7 * MAX_CALLS_PER_EPOCH + 5}`));
  assert.equal(new Set([PROVIDER_ACCOUNT, PROBER_ACCOUNT, POOL_ACCOUNT, PAYER_ACCOUNT_BASE]).size, 4);
  assert.ok(PAYER_ACCOUNT_BASE > POOL_ACCOUNT);
});

test("funding goes to exactly the payers of those epochs, in small amounts", () => {
  const plan = (epochs: number, payers: number, amount: bigint) =>
    fundingPlan(mnemonic, 2, 100n, epochs, payers, amount, (below) => below - 1);
  const expected = [payer(mnemonic, 2, 100n, 0), payer(mnemonic, 2, 100n, 1), payer(mnemonic, 2, 101n, 0), payer(mnemonic, 2, 101n, 1)];
  assert.deepEqual(plan(2, 2, 10_000n), expected.map((a) => a.address));
  // shuffled by the given source of randomness
  const shuffled = fundingPlan(mnemonic, 2, 100n, 2, 2, 10_000n, () => 0);
  assert.notDeepEqual(shuffled, plan(2, 2, 10_000n));
  assert.deepEqual([...shuffled].sort(), plan(2, 2, 10_000n).sort());
  for (const [epochs, payers, amount] of [[0, 1, 1n], [1, 0, 1n], [1, 1, 0n], [1, 1, 100_001n], [1, 51, 100_000n]] as const) {
    assert.throws(() => plan(epochs, payers, amount), `${epochs} ${payers} ${amount}`);
  }
});

test("funding skips payers already funded and never resends what may still be mined", async () => {
  const payers = [1, 2, 3, 4, 5].map((i): Address => `0x${String(i).padStart(40, "0")}`);
  const balances = new Map<Address, bigint>([[payers[0], 10n]]);
  const transfers: Address[] = [];
  // sent but not yet mined: lands when the pool is next idle
  const onTheWay: Address[] = [];
  const funds = {
    idle: async () => void onTheWay.splice(0).forEach((to) => balances.set(to, 10n)),
    balance: async (of: Address) => balances.get(of) ?? 0n,
    transfer: async (to: Address) => {
      transfers.push(to);
      if (to === payers[1]) {
        onTheWay.push(to);
        throw new Error("timed out waiting for a receipt");
      }
      if (to === payers[2]) throw new Error("rpc refused it");
      balances.set(to, 10n);
    },
  };
  const first = await topUp(payers, 10n, funds, 2);
  assert.deepEqual([first.sent, first.unfunded], [4, [payers[2]]]);
  assert.match(String(first.error), /rpc refused it|timed out/);
  assert.deepEqual(transfers, payers.slice(1));

  // a rerun sends only what is still missing
  transfers.length = 0;
  const second = await topUp(payers, 10n, funds, 2);
  assert.deepEqual(transfers, [payers[2]]);
  assert.deepEqual(second.unfunded, [payers[2]]);
});

test("a payer found unfunded is paid for from the pool before its probe, within one budget", async () => {
  const [a, b, c, d]: Address[] = [1, 2, 3, 4].map((i) => `0x${String(i).padStart(40, "0")}` as Address);
  const balances = new Map<Address, bigint>([[a, 10n]]);
  const transfers: Address[] = [];
  const funds = {
    idle: async () => {},
    balance: async (of: Address) => balances.get(of) ?? 0n,
    transfer: async (to: Address) => {
      transfers.push(to);
      if (to === c) throw new Error("the pool is empty");
      // d's transfer never settles, and b's takes a while to be mined
      if (to === d) return new Promise(() => {});
      if (to === b) await new Promise((done) => setTimeout(done, 30));
      balances.set(to, 10n);
    },
  };
  const quick = { budgetMs: 200, pollMs: 10 };
  const ask = (who: Address, over = {}) => funded(who, 10n, { ...funds, ...over }, quick.budgetMs, quick.pollMs);
  assert.equal(await ask(a), 10n);
  assert.deepEqual(transfers, []);
  assert.equal(await ask(b), 10n);
  assert.deepEqual(transfers, [b]);
  // the pool cannot pay: the balance says so, nothing throws
  assert.equal(await ask(c), 0n);
  // a transfer that never settles costs the budget and no more
  const started = Date.now();
  assert.equal(await ask(d), 0n);
  assert.ok(Date.now() - started < 400, String(Date.now() - started));
  // a node that cannot be asked counts as unfunded
  assert.equal(await ask(a, { balance: async () => { throw new Error("rpc down"); } }), 0n);
});
