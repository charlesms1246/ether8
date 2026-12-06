// Opt-in (ETHER8_LIVE=1): every provider routed by the live best.swap-eth-usd title passes the
// buyer's checks on Sepolia, and the checks refuse an address that is no provider.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Address, type PublicClient, createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import type { AlarmView, FeedAlarm } from "../src/alarms.ts";
import { resolve } from "../src/resolve.ts";
import { buyerContext, chainDirectory, verifyProvider } from "../src/verify.ts";

const env = (k: string) => process.env[k] as string;

test("live providers verify; a stranger and an alarm are refused", { skip: process.env.ETHER8_LIVE !== "1" }, async (t) => {
  const client = createPublicClient({ chain: sepolia, transport: http(env("SEPOLIA_RPC_URL"), { retryCount: 5 }) }) as PublicClient;
  const universalResolver = env("ENS_UNIVERSAL_RESOLVER") as Address;
  const identityRegistry = env("ERC8004_IDENTITY_REGISTRY") as Address;
  const rootName = `${env("ROOT_LABEL")}.eth`;
  let open: FeedAlarm[] = [];
  const alarms: AlarmView = { refresh: async () => {}, open: () => open, covers: () => true, coversIntent: () => true, onInvalidate: () => {}, onRaised: () => {} };
  const ctx = buyerContext({
    client,
    universalResolver,
    rootName,
    identityRegistry,
    alarms,
    directory: chainDirectory(client, { providerBook: env("PROVIDERBOOK_ADDRESS") as Address, identityRegistry, universalResolver, rootName, labels: ["alpha", "beta"] }),
    now: async () => (await client.getBlock()).timestamp,
  });
  const answer = await resolve(`best.swap-eth-usd.${rootName}`, { rpcUrl: env("SEPOLIA_RPC_URL"), universalResolver });
  // between epochs, or before the first award, a title can be pending or expired: nothing to verify
  if (answer.state !== "live") return t.skip(`title is ${answer.state}`);
  for (const { address } of answer.providers) {
    const v = await verifyProvider(ctx, answer, address);
    assert.ok(v.ok, JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)));
  }
  assert.ok(ctx.consents.size > 0, "consents are cached");

  const stranger = await verifyProvider(ctx, answer, "0x000000000000000000000000000000000000dEaD");
  assert.equal(!stranger.ok && stranger.check, "name");
  assert.equal(!(await verifyProvider(ctx, { validUntil: 1n }, answer.providers[0].address)).ok, true, "expired");

  const p = answer.providers[0].address;
  open = [{ kind: "unexpected_write", seq: 1, id: "x", block: 1, address: p, slot: null, tx: null, reason: "test", blocking: true, role: "provider-resolver", provider: p }];
  const v = await verifyProvider(ctx, answer, p);
  assert.equal(!v.ok && v.check, "tree_integrity");
});
