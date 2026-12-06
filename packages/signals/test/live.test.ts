// Opt-in (ETHER8_LIVE=1): the deployed providers on Sepolia. Alpha and beta are both funded by the
// deployer before they were listed: a true positive, and the signal says so without judging it.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Address } from "viem";
import { readFacts } from "../src/read.ts";
import { computeSignals } from "../src/signals.ts";

test("alpha and beta show the deployer's funding, and nothing is claimed beyond what the chain shows", { skip: process.env.ETHER8_LIVE !== "1", timeout: 240_000 }, async () => {
  const env = (name: string) => process.env[name] as string;
  const facts = await readFacts({
    rpcUrl: env("SEPOLIA_RPC_URL"),
    providerBook: env("PROVIDERBOOK_ADDRESS") as Address,
    fromBlock: BigInt(env("ETHER8_FROM_BLOCK")),
    universalResolver: env("ENS_UNIVERSAL_RESOLVER") as Address,
    rootName: `${env("ROOT_LABEL")}.eth`,
    chainId: 11155111,
  });
  const reports = computeSignals(facts);
  const byLabel = new Map(reports.map((r) => [r.label, r]));
  for (const label of ["alpha", "beta"]) {
    const report = byLabel.get(label);
    assert.ok(report, `${label} is listed`);
    const link = report.signals.find((s) => s.kind === "funding_link");
    assert.ok(link, `${label} was funded by the same address as the other`);
    assert.ok(link.evidence.txs.length >= 2 && link.evidence.txs.every((t) => /^0x[0-9a-f]{64}$/.test(t)));
    assert.match(link.reason, /shortly before it was listed/);
  }
  // every signal of every provider is a known kind with a reason and evidence a person can follow
  const known = new Set(["shared_payee", "shared_account", "funding_link", "listing_burst", "cluster"]);
  for (const report of reports) {
    for (const signal of report.signals) {
      assert.ok(known.has(signal.kind) && signal.reason.length > 20 && signal.evidence.addresses.length > 0, `${report.label}: ${signal.kind}`);
    }
  }
});
