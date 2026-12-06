// The provider console's derivations: the records check verdicts, ERC-7930 parsing, settlement
// outcome counts, the ScoreBook's median report, rank, title shares and the sparkline path.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Address, Hex } from "viem";
import {
  type RecordsContext,
  type RecordsInput,
  medianReport,
  outcomeCounts,
  parseErc7930,
  parseSignals,
  rankOf,
  recordsChecks,
  sparkPath,
  titleShares,
} from "../lib/console.ts";

const P = "0x66AB601416C1160B4f2e2798514Fcb62AcC6F04b" as Address;
const Q = "0x66F754Db3C1Cb5A9354f7a4ccFd15AA9BE789412" as Address;
const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as Address;
const SEPOLIA = 11155111;
const pref = (chainHex: string, address: Address) =>
  `0x00010000${(chainHex.length / 2).toString(16).padStart(2, "0")}${chainHex}14${address.slice(2).toLowerCase()}` as Hex;

const good: RecordsInput = {
  address: P,
  name: "alpha.providers.ether8.eth",
  records: {
    context: "Ether8 provider alpha",
    endpoints: [{ key: "agent-endpoint[mcp]", value: "https://example.org/agents/alpha/mcp" }],
    paymentPreference: pref("aa36a7", USDC),
  },
  recordsError: null,
  listed: 1,
  accounts: [{ account: P, verified: true, reason: null }],
  accountsError: null,
  agent: { agentId: 11888n, ensRecord: "1", ensError: null, ownerIsProvider: true, namesEns: true },
  agentNote: null,
};
const ctx: RecordsContext = { chainId: SEPOLIA, maxAccounts: 8, usdc: USDC, mcp: { state: "pass", reason: "answered" } };
const states = (input: RecordsInput, c = ctx) => Object.fromEntries(recordsChecks(input, c).map((x) => [x.id, x.state]));

test("a provider with every record right passes every check", () => {
  assert.deepEqual(states(good), { context: "pass", endpoint: "pass", mcp: "pass", link: "pass", accounts: "pass", payment: "pass" });
});

test("records that cannot be read make every check unavailable, never failed", () => {
  const unread = { ...good, records: null, recordsError: "resolution failed", listed: null, accounts: [], agent: null, agentNote: "not read" };
  const checks = recordsChecks(unread, ctx);
  assert.ok(checks.every((c) => c.state === "unavailable"));
  assert.match(checks.find((c) => c.id === "context")!.reason, /resolution failed/);
});

test("a missing context or a non-https endpoint fails, and the probe is not asked", () => {
  const s = states({ ...good, records: { ...good.records!, context: null, endpoints: [{ key: "agent-endpoint[mcp]", value: "http://x.org/mcp" }] } });
  assert.equal(s.context, "fail");
  assert.equal(s.endpoint, "fail");
  assert.equal(s.mcp, "unavailable");
});

test("the endpoint probe's verdict is passed through", () => {
  assert.equal(states(good, { ...ctx, mcp: { state: "fail", reason: "no answer" } }).mcp, "fail");
  assert.equal(states(good, { ...ctx, mcp: { state: "unavailable", reason: "not probed" } }).mcp, "unavailable");
});

test("ENSIP-25: a one-way link fails; an unreadable side is unavailable; a missing key fails", () => {
  assert.equal(states({ ...good, agent: { ...good.agent!, namesEns: false } }).link, "fail");
  assert.equal(states({ ...good, agent: { ...good.agent!, ownerIsProvider: false } }).link, "fail");
  assert.equal(states({ ...good, agent: { ...good.agent!, namesEns: null } }).link, "unavailable");
  assert.equal(states({ ...good, agent: { ...good.agent!, ensRecord: null, namesEns: null } }).link, "fail");
  assert.equal(states({ ...good, agent: null, agentNote: "no agent-registration[0x…][…] record was written to x since block 1" }).link, "fail");
  assert.equal(states({ ...good, agent: null, agentNote: "ERC8004_IDENTITY_REGISTRY is not configured" }).link, "unavailable");
});

test("ENSIP-28: none listed, over the cap or an unverified proof fail; a failed verification is unavailable", () => {
  assert.equal(states({ ...good, listed: 0, accounts: [] }).accounts, "fail");
  const over = recordsChecks({ ...good, listed: 9, accounts: [] }, ctx).find((c) => c.id === "accounts")!;
  assert.equal(over.state, "fail");
  assert.match(over.reason, /9 of 8/);
  assert.equal(states({ ...good, listed: 2, accounts: [good.accounts[0], { account: Q, verified: false, reason: "expired" }] }).accounts, "fail");
  assert.equal(states({ ...good, accounts: [], accountsError: "rpc down" }).accounts, "unavailable");
  assert.match(recordsChecks(good, ctx).find((c) => c.id === "accounts")!.reason, /1 of 8/);
});

test("ENSIP-31: unset, malformed or another chain fails; Sepolia USDC passes", () => {
  const pay = (paymentPreference: Hex | null, c = ctx) => recordsChecks({ ...good, records: { ...good.records!, paymentPreference } }, c).find((x) => x.id === "payment")!;
  assert.equal(pay(null).state, "fail");
  assert.equal(pay("0x1234").state, "fail");
  assert.equal(pay(pref("01", USDC)).state, "fail");
  assert.match(pay(pref("aa36a7", USDC)).reason, /RouteHook's USDC/);
  assert.match(pay(pref("aa36a7", Q)).reason, /not the RouteHook's USDC/);
});

test("ERC-7930: version, chain type, lengths and trailing bytes are checked", () => {
  assert.deepEqual(parseErc7930(pref("aa36a7", USDC)), { chainId: SEPOLIA, address: USDC });
  assert.deepEqual(parseErc7930(pref("01", USDC)), { chainId: 1, address: USDC });
  assert.match((parseErc7930(`0x0002${pref("01", USDC).slice(6)}` as Hex) as { error: string }).error, /version 2/);
  assert.match((parseErc7930(`0x00010001${pref("01", USDC).slice(10)}` as Hex) as { error: string }).error, /chain type/);
  assert.match((parseErc7930(`${pref("01", USDC)}00` as Hex) as { error: string }).error, /after the address/);
  assert.match((parseErc7930(pref("01", USDC).slice(0, -2) as Hex) as { error: string }).error, /inside the address/);
});

test("outcomes count each order once by how it ended, for this provider only", () => {
  const ev = (eventName: string, orderId: string, provider: Address, extra: Record<string, unknown> = {}) => ({ eventName, args: { orderId, provider, ...extra } });
  const events = [
    ev("Routed", "0x1", P),
    ev("Released", "0x1", P, { price: 10n }),
    ev("Routed", "0x2", P),
    ev("Disputed", "0x2", P),
    ev("Refunded", "0x2", P, { amount: 7n }),
    ev("Routed", "0x3", P),
    ev("Burned", "0x3", P, { price: 5n }),
    ev("Routed", "0x4", P),
    ev("Routed", "0x5", Q),
    ev("Released", "0x5", Q, { price: 99n }),
    { eventName: "Opened", args: { orderId: "0x6" } },
  ];
  assert.deepEqual(outcomeCounts(events, P), {
    routed: 4,
    released: 1,
    refunded: 1,
    burned: 1,
    disputed: 1,
    open: 1,
    releasedAmount: 10n,
    refundedAmount: 7n,
    burnedAmount: 5n,
  });
  assert.equal(outcomeCounts(events, Q).released, 1);
});

test("the median report follows ScoreBook: lower median, schema by strict majority", () => {
  const r = (latencyP50: number, availabilityBps: number, schemaOk: boolean) => ({ latencyP50, availabilityBps, schemaOk });
  assert.equal(medianReport([], 2000), null);
  const m = medianReport([r(300, 10000, true), r(100, 9000, true), r(200, 9500, false)], 2000)!;
  assert.deepEqual([m.latencyP50, m.availabilityBps, m.schemaOk], [200, 9500, true]);
  assert.equal(m.score, Math.floor((9500 * 2000) / 2200));
  // two reveals: the lower of the two middles, and a tie on schema is not a majority
  const two = medianReport([r(100, 10000, true), r(300, 8000, false)], 2000)!;
  assert.deepEqual([two.latencyP50, two.availabilityBps, two.schemaOk, two.score], [100, 8000, false, 0]);
});

test("rank is 1 + those scored higher; unscored providers are left out", () => {
  const rows = [
    { provider: P, score: 8000 },
    { provider: Q, score: 9000 },
    { provider: USDC, score: null },
  ];
  assert.deepEqual(rankOf(rows, P), { rank: 2, of: 2 });
  assert.deepEqual(rankOf(rows, Q), { rank: 1, of: 2 });
  assert.equal(rankOf(rows, USDC), null);
});

test("title shares come from the weights; a holder without weights holds it all", () => {
  const t = (qualifier: string, weights: { address: Address; weight: number }[] | null, holder: Address | null = null) => ({
    name: `${qualifier}.swap-eth-usd.ether8.eth`,
    qualifier,
    family: qualifier === "featured" ? ("sponsored" as const) : ("organic" as const),
    holder,
    weights,
  });
  const held = titleShares(
    [t("best", [{ address: P, weight: 6000 }, { address: Q, weight: 4000 }]), t("second", [{ address: Q, weight: 10000 }]), t("cheapest", null, P), t("featured", [{ address: P, weight: 0 }])],
    P,
  );
  assert.deepEqual(held.map((h) => [h.qualifier, h.share]), [["best", 6000], ["cheapest", 10000]]);
});

test("the sparkline breaks at a missing score and scales 0..10000", () => {
  assert.equal(sparkPath([10000, 0], 100, 20, 10000, 0), "M0.0 0.0 L100.0 20.0");
  assert.equal(sparkPath([5000, null, 5000], 100, 20, 10000, 0), "M0.0 10.0 M100.0 10.0");
  assert.equal(sparkPath([], 100, 20), "");
});

test("signals: the service's list or { computedAt, reports } is accepted; anything else is refused whole", () => {
  const report = {
    provider: P,
    status: "claimed",
    signals: [{ kind: "funding_link", reason: "funded by one address", with: [Q], evidence: { addresses: [P, Q], txs: [`0x${"ab".repeat(32)}`] } }],
    note: "These signals change nothing here.",
  };
  assert.deepEqual(parseSignals([report]), { reports: [report], computedAt: null });
  assert.deepEqual(parseSignals({ computedAt: "2026-12-06T15:00:00Z", reports: [report] }), { reports: [report], computedAt: "2026-12-06T15:00:00Z" });
  assert.ok("error" in parseSignals({ hello: 1 }));
  assert.ok("error" in parseSignals([{ ...report, note: undefined }]));
  assert.ok("error" in parseSignals([{ ...report, signals: [{ ...report.signals[0], with: ["nope"] }] }]));
  assert.ok("error" in parseSignals([{ ...report, signals: [{ ...report.signals[0], evidence: { addresses: [], txs: ["0x12"] } }] }]));
});
