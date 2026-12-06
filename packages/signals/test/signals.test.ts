// The signals against fixtures: what links providers, the evidence, and that nothing more is claimed.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { type Address, type Hex, type PublicClient, encodeAbiParameters, getAddress, pad } from "viem";
import { decodeAccounts, readFacts } from "../src/read.ts";
import { type Facts, NOTE, computeSignals } from "../src/signals.ts";

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const A = a(0xa1), B = a(0xb1), C = a(0xc1), D = a(0xd1);
const FUNDER = a(0xf0), PAYEE = a(0xe0), ACCOUNT = a(0xac);
const tx = (n: number) => pad(`0x${n.toString(16)}`) as Hex;

const facts = (address: Address, over: Partial<Facts> = {}): Facts => ({
  address,
  label: { [A]: "alpha", [B]: "beta", [C]: "gamma", [D]: "delta" }[address],
  status: "claimed",
  listedBlock: 100,
  listedAt: 1_000_000,
  accounts: [address],
  cluster: 0,
  funding: [],
  ...over,
});
const kinds = (reports: ReturnType<typeof computeSignals>, address: Address) => reports.find((r) => r.provider === address)!.signals.map((s) => s.kind);

test("providers with nothing in common have no signals, and every report carries the note", () => {
  const reports = computeSignals([facts(A, { listedAt: 0 }), facts(B, { listedAt: 100_000 }), facts(C, { listedAt: 900_000, payee: PAYEE, funding: [{ from: FUNDER, to: C, tx: tx(1), block: 90, valueWei: 1n }] })]);
  assert.deepEqual(reports.map((r) => r.signals), [[], [], []]);
  assert.ok(reports.every((r) => r.note === NOTE && /change nothing here.*cluster rule of the contracts/.test(r.note)));
});

test("a payee two providers name is shared, with the addresses as evidence", () => {
  const reports = computeSignals([facts(A, { payee: PAYEE, listedAt: 0 }), facts(B, { payee: PAYEE.toUpperCase().replace("0X", "0x") as Address, listedAt: 100_000 }), facts(C, { payee: C, listedAt: 900_000 })]);
  assert.deepEqual(kinds(reports, A), ["shared_payee"]);
  assert.deepEqual(kinds(reports, B), ["shared_payee"], "addresses are compared in any case");
  assert.deepEqual(kinds(reports, C), []);
  const s = reports[0].signals[0];
  assert.deepEqual(s.with, [B]);
  assert.ok(s.evidence.addresses.includes(getAddress(PAYEE)), "checksummed evidence");
  assert.match(s.reason, /alpha is paid to .*the same address that beta names as payee/);
});

test("a listed account two providers share is a signal; a provider's own address in its own list is not", () => {
  const own = computeSignals([facts(A, { accounts: [A], listedAt: 0 }), facts(B, { accounts: [B], listedAt: 100_000 })]);
  assert.deepEqual(own.map((r) => r.signals), [[], []]);
  const shared = computeSignals([facts(A, { accounts: [A, ACCOUNT], listedAt: 0 }), facts(B, { accounts: [B, ACCOUNT], listedAt: 100_000 }), facts(C, { accounts: [C], listedAt: 900_000 })]);
  assert.deepEqual(kinds(shared, A), ["shared_account"]);
  assert.deepEqual(kinds(shared, B), ["shared_account"]);
  assert.deepEqual(kinds(shared, C), []);
});

test("funding from one address before the listing links the providers it funded, with the transactions", () => {
  const reports = computeSignals([
    facts(A, { listedAt: 0, funding: [{ from: FUNDER, to: A, tx: tx(1), block: 95, valueWei: 5n }] }),
    facts(B, { listedAt: 100_000, funding: [{ from: FUNDER, to: ACCOUNT, tx: tx(2), block: 97, valueWei: 5n }] }),
    facts(C, { listedAt: 900_000, funding: [{ from: a(0xf1), to: C, tx: tx(3), block: 99, valueWei: 5n }] }),
  ]);
  assert.deepEqual(kinds(reports, A), ["funding_link"]);
  assert.deepEqual(kinds(reports, B), ["funding_link"]);
  assert.deepEqual(kinds(reports, C), [], "another funder is no link");
  const s = reports[0].signals[0];
  assert.deepEqual(s.evidence.txs.sort(), [tx(1), tx(2)].sort());
  assert.deepEqual(s.with, [B]);
  assert.match(s.reason, /alpha .* was funded by 0x0{0,}.*f0 shortly before it was listed, as beta was\./);
  // one provider funded twice by the same address is not a link to anyone
  const alone = computeSignals([facts(A, { listedAt: 0, funding: [{ from: FUNDER, to: A, tx: tx(1), block: 95, valueWei: 5n }, { from: FUNDER, to: A, tx: tx(4), block: 96, valueWei: 5n }] })]);
  assert.deepEqual(alone[0].signals, []);
});

test("listings in a short window are a burst only from three, and only those within the window", () => {
  const t = 5_000_000;
  const three = [facts(A, { listedAt: t, listedBlock: 100 }), facts(B, { listedAt: t + 1800, listedBlock: 101 }), facts(C, { listedAt: t + 3600, listedBlock: 102 }), facts(D, { listedAt: t + 3600 + 3601, listedBlock: 103 })];
  const reports = computeSignals(three);
  assert.deepEqual(kinds(reports, A), ["listing_burst"]);
  assert.deepEqual(kinds(reports, C), ["listing_burst"]);
  assert.deepEqual(kinds(reports, D), [], "listed over an hour after the last of them");
  assert.deepEqual(reports[0].signals[0].evidence.blocks, [100, 101, 102]);
  // two are not a burst, and the size and the window are settings
  assert.deepEqual(computeSignals(three.slice(0, 2)).map((r) => r.signals), [[], []]);
  assert.deepEqual(kinds(computeSignals(three.slice(0, 2), { burstSize: 2 }), A), ["listing_burst"]);
  assert.deepEqual(computeSignals(three, { burstSeconds: 60 }).map((r) => r.signals.length), [0, 0, 0, 0]);
});

test("the cluster the provider book recorded is shown, for the members it names", () => {
  const reports = computeSignals([facts(A, { cluster: 7, listedAt: 0 }), facts(B, { cluster: 7, listedAt: 100_000 }), facts(C, { cluster: 9, listedAt: 900_000 }), facts(D, { cluster: 0, listedAt: 2_000_000 })]);
  assert.deepEqual(kinds(reports, A), ["cluster"]);
  assert.deepEqual(kinds(reports, B), ["cluster"]);
  assert.deepEqual(kinds(reports, C), [], "a cluster of one is none");
  assert.deepEqual(kinds(reports, D), []);
  assert.match(reports[0].signals[0].reason, /cluster 7 with beta/);
});

test("an account list reads as addresses, at most eight", () => {
  const word = (x: Address) => x.slice(2).padStart(64, "0");
  const list = `0x${[A, B, C].map(word).join("")}` as Hex;
  assert.deepEqual(decodeAccounts(list), [A, B, C]);
  assert.deepEqual(decodeAccounts("0x"), []);
  const many = `0x${Array.from({ length: 12 }, (_, i) => word(a(i + 1))).join("")}` as Hex;
  assert.equal(decodeAccounts(many).length, 8);
});

test("readFacts reads the book's events, the accounts, the cluster and the funding of a window, in bounded steps", async () => {
  // a chain of 300 blocks: alpha is listed and claimed at block 250, beta listed at 252; the deployer funds both at 240
  const DEPLOYER = a(0xde);
  const blocks = new Map<number, { hash: Hex; transactions: { hash: Hex; from: Address; to: Address; value: Hex }[] }>();
  const requestedBlocks: number[] = [];
  const fund = (block: number, to: Address, n: number) => blocks.set(block, { hash: tx(block), transactions: [{ hash: tx(n), from: DEPLOYER, to, value: "0x5" }] });
  fund(240, A, 1);
  blocks.set(241, { hash: tx(241), transactions: [{ hash: tx(2), from: DEPLOYER, to: B, value: "0x7" }, { hash: tx(3), from: DEPLOYER, to: C, value: "0x0" }] });
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const calls = JSON.parse(body) as { id: number; method: string; params: [Hex, boolean] }[];
      const out = calls.map((c) => {
        const n = Number(BigInt(c.params[0]));
        requestedBlocks.push(n);
        return { jsonrpc: "2.0", id: c.id, result: blocks.get(n) ?? { hash: tx(n), transactions: [] } };
      });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const word = (x: Address) => x.slice(2).padStart(64, "0");
  const accountsOf: Record<string, Hex> = { alpha: `0x${word(A)}${word(ACCOUNT)}` as Hex, beta: `0x${word(B)}${word(ACCOUNT)}` as Hex };
  const logRanges: [bigint, bigint][] = [];
  const client = {
    getBlockNumber: async () => 300n,
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      logRanges.push([fromBlock, toBlock]);
      const inRange = (b: bigint) => b >= fromBlock && b <= toBlock;
      return [
        { eventName: "Listed", blockNumber: 250n, args: { provider: A } },
        { eventName: "Claimed", blockNumber: 250n, args: { provider: A, label: "alpha", payee: PAYEE, cluster: 1n } },
        { eventName: "Listed", blockNumber: 252n, args: { provider: B } },
        { eventName: "Claimed", blockNumber: 252n, args: { provider: B, label: "beta", payee: PAYEE, cluster: 1n } },
        { eventName: "Listed", blockNumber: 255n, args: { provider: C } },
        { eventName: "Delisted", blockNumber: 256n, args: { provider: C } },
      ].filter((l) => inRange(l.blockNumber));
    },
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: 1_000n + blockNumber * 12n }),
    readContract: async ({ functionName, args }: { functionName: string; args: readonly unknown[] }) => {
      if (functionName === "clusterOf") return 1n;
      // the Universal Resolver: the name says which provider's record
      const name = Buffer.from((args[0] as string).slice(2), "hex").toString("latin1");
      const record = name.includes("alpha") ? accountsOf.alpha : accountsOf.beta;
      return [encodeAbiParameters([{ type: "bytes" }], [record]), a(0x99)];
    },
  } as unknown as PublicClient;
  try {
    const found = await readFacts({ rpcUrl: url, client, providerBook: a(0xb0), fromBlock: 0n, universalResolver: a(0x88), rootName: "ether8.eth", chainId: 11155111, lookbackBlocks: 20 });
    assert.deepEqual(found.map((f) => f.label), ["alpha", "beta"], "a delisted provider is left out");
    const [alpha, beta] = found;
    assert.deepEqual([alpha.status, alpha.listedBlock, alpha.listedAt, alpha.cluster, alpha.payee], ["claimed", 250, 1_000 + 250 * 12, 1, PAYEE]);
    assert.deepEqual(alpha.accounts, [A, ACCOUNT]);
    assert.deepEqual(alpha.funding.map((f) => [f.from, f.to, f.tx, f.block]), [[DEPLOYER, A, tx(1), 240]]);
    assert.deepEqual(beta.funding.map((f) => [f.from, f.to, f.tx, f.block]), [[DEPLOYER, B, tx(2), 241]], "a transfer of no value is not funding");
    // the window is bounded: 20 blocks before each listing, and the blocks they share are asked once
    assert.ok(requestedBlocks.every((b) => b >= 230 && b <= 252));
    assert.equal(new Set(requestedBlocks).size, requestedBlocks.length);
    assert.deepEqual(logRanges, [[0n, 300n]]);
    // and the whole picture
    const reports = computeSignals(found);
    assert.deepEqual(reports.map((r) => r.signals.map((s) => s.kind).sort()), [["cluster", "funding_link", "shared_account", "shared_payee"], ["cluster", "funding_link", "shared_account", "shared_payee"]]);
  } finally {
    server.close();
  }
  await assert.rejects(readFacts({ rpcUrl: url, client: { ...client, getBlockNumber: async () => 900_000n } as never, providerBook: a(0xb0), fromBlock: 0n, universalResolver: a(0x88), rootName: "ether8.eth", chainId: 1 }), /over 500000 blocks/);
});

test("a funder's fan-out is said, a funder can be left out, and the funding search is capped in blocks and bytes", async () => {
  const funded = (to: Address, n: number) => [{ from: FUNDER, to, tx: tx(n), block: 90, valueWei: 1n }];
  const set = [facts(A, { listedAt: 0, funding: funded(A, 1) }), facts(B, { listedAt: 100_000, funding: funded(B, 2) }), facts(C, { listedAt: 900_000, funding: funded(C, 3) })];
  const link = computeSignals(set)[0].signals[0];
  assert.equal(link.fanOut, 3);
  assert.match(link.reason, /funded 3 listed providers: typical of a faucet, an exchange or the operator itself, and not proof of one owner/);
  assert.deepEqual(computeSignals(set, { ignoreFunders: [FUNDER.toUpperCase().replace("0X", "0x") as Address] }).map((r) => r.signals), [[], [], []]);

  const blocks = { getBlockNumber: async () => 300n, getLogs: async () => [{ eventName: "Listed", blockNumber: 250n, args: { provider: A } }], getBlock: async () => ({ timestamp: 1n }), readContract: async () => 0n } as unknown as PublicClient;
  const base = { rpcUrl: "http://127.0.0.1:1", client: blocks, providerBook: a(0xb0), fromBlock: 0n, universalResolver: a(0x88), rootName: "ether8.eth", chainId: 1 };
  // 250 + 1 blocks asked for, over a cap of 100: refused before any is fetched
  await assert.rejects(readFacts({ ...base, lookbackBlocks: 250, maxBlocks: 100 }), /over the cap of 100: use a shorter --lookback/);

  // a node that answers a batch with far more than the limit is refused as the bytes arrive
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.write("[" + JSON.stringify({ jsonrpc: "2.0", id: 0, result: { transactions: [], padding: "x".repeat(2_000_000) } }));
    res.end("]");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    await assert.rejects(readFacts({ ...base, rpcUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, lookbackBlocks: 3, maxBatchBytes: 100_000 }), /over 100000 bytes/);
  } finally {
    server.close();
  }
});
