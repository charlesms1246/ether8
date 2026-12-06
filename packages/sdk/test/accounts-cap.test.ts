// A provider that lists more ENSIP-28 accounts than the cap is refused at once, without reading a
// single proof, and a normal provider checked beside it is not held up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountChain, MAX_ACCOUNTS } from "@ether8/ensip28";
import {
  type Address,
  type Hex,
  decodeFunctionData,
  encodeFunctionResult,
  parseAbi,
  toHex,
} from "viem";
import { packetToBytes } from "viem/ens";
import { ConsentCache, erc7930, verifyProvider } from "../src/verify.ts";

const urAbi = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes result, address resolver)",
  "function multicall(bytes[] calls) returns (bytes[])",
  "function text(bytes32 node, string key) view returns (string)",
  "function data(bytes32 node, string key) view returns (bytes)",
  "function addr(bytes32 node) view returns (address)",
]);

const REGISTRY = "0x00000000000000000000000000000000000000f0" as Address;
const UR = "0x00000000000000000000000000000000000000f1" as Address;
const CHAIN_ID = 31337;
const address = (i: number) => `0x${i.toString(16).padStart(40, "0")}` as Address;
const word = (a: Address) => a.slice(2).padStart(64, "0");

type Entry = { label: string; provider: Address; agentId: bigint; listed: Address[] };

/** A node that knows these providers and counts the Universal Resolver reads made of it. */
function node(entries: Entry[]) {
  const reads = new Map<Address, number>();
  const nameOf = (e: Entry) => `${e.label}.providers.ether8.eth`;
  const client = {
    getChainId: async () => CHAIN_ID,
    readContract: async (call: { functionName: string; args: readonly unknown[] }) => {
      if (call.functionName === "ownerOf") return entries.find((e) => e.agentId === call.args[0])!.provider;
      if (call.functionName === "tokenURI") {
        const e = entries.find((x) => x.agentId === call.args[0])!;
        return `data:application/json,${encodeURIComponent(JSON.stringify({ services: [{ name: "ENS", endpoint: nameOf(e) }] }))}`;
      }
      // `readMulticall`: one Universal Resolver call carrying a multicall
      const entry = entries.find((e) => toHex(packetToBytes(nameOf(e))) === call.args[0])!;
      reads.set(entry.provider, (reads.get(entry.provider) ?? 0) + 1);
      const { args } = decodeFunctionData({ abi: urAbi, data: call.args[1] as Hex });
      const answers = (args![0] as Hex[]).map((inner): Hex => {
        const c = decodeFunctionData({ abi: urAbi, data: inner });
        if (c.functionName === "addr") return encodeFunctionResult({ abi: urAbi, functionName: "addr", result: entry.provider });
        if (c.functionName === "text") {
          const text = c.args[1] === "agent-endpoint[mcp]" ? "https://provider.example/agents/x/mcp" : "1";
          return encodeFunctionResult({ abi: urAbi, functionName: "text", result: text });
        }
        // the list of accounts, or a proof, which nobody wrote
        const list = c.args[1] === `accounts[${CHAIN_ID}]` ? (`0x${entry.listed.map(word).join("")}` as Hex) : "0x";
        return encodeFunctionResult({ abi: urAbi, functionName: "data", result: list });
      });
      return [encodeFunctionResult({ abi: urAbi, functionName: "multicall", result: answers }), UR];
    },
  };
  return { client, reads };
}

function context(client: unknown) {
  const accountChain: AccountChain = { chainId: BigInt(CHAIN_ID), hasCode: async () => false, isValidSignature: async () => "other" };
  return {
    client: client as never,
    universalResolver: UR,
    rootName: "ether8.eth",
    identityRegistry: REGISTRY,
    directory: {
      labelOf: async (p: Address) => (p === address(1) ? "greedy" : "honest"),
      agentIdOf: async (p: Address) => BigInt(p),
    },
    alarms: { refresh: async () => {}, open: () => [], covers: () => true, coversIntent: () => true, onInvalidate: () => {}, onRaised: () => {} },
    consents: new ConsentCache(),
    now: async () => 0n,
    accountChain,
  };
}

test("a provider listing more accounts than the cap is refused without reading a proof, and does not hold up another", async () => {
  const greedy: Entry = { label: "greedy", provider: address(1), agentId: 1n, listed: [address(1), ...Array.from({ length: 500 }, (_, i) => address(1000 + i))] };
  const honest: Entry = { label: "honest", provider: address(2), agentId: 2n, listed: [address(2)] };
  const { client, reads } = node([greedy, honest]);
  const ctx = context(client);
  assert.ok(erc7930(CHAIN_ID, REGISTRY).startsWith("0x0001"));

  const started = Date.now();
  const [many, normal] = await Promise.all([
    verifyProvider(ctx, { validUntil: 10n }, greedy.provider),
    verifyProvider(ctx, { validUntil: 10n }, honest.provider),
  ]);
  assert.ok(Date.now() - started < 1_000, "both are decided at once");

  assert.equal(!many.ok && many.check, "accounts");
  assert.match(!many.ok ? many.reason : "", new RegExp(`more than ${MAX_ACCOUNTS} accounts`));
  assert.equal(reads.get(greedy.provider), 1, "only the first read: no proof was asked for");

  // the normal provider got past the cap and was judged on its own consent (nobody wrote one)
  assert.equal(!normal.ok && normal.check, "accounts");
  assert.match(!normal.ok ? normal.reason : "", /no_record/);
  assert.equal(reads.get(honest.provider), 2, "its proofs were read");
});

test("a provider at the cap is not turned away for its length", async () => {
  const full: Entry = { label: "full", provider: address(3), agentId: 3n, listed: [address(3), ...Array.from({ length: MAX_ACCOUNTS - 1 }, (_, i) => address(2000 + i))] };
  const { client, reads } = node([full]);
  const ctx = { ...context(client), directory: { labelOf: async () => "full", agentIdOf: async () => 3n } };
  const v = await verifyProvider(ctx, { validUntil: 10n }, full.provider);
  assert.doesNotMatch(!v.ok ? v.reason : "", /more than/);
  assert.equal(reads.get(full.provider), 2);
});

test("one account over the cap is refused, without reading a proof", async () => {
  const over: Entry = { label: "over", provider: address(4), agentId: 4n, listed: [address(4), ...Array.from({ length: MAX_ACCOUNTS }, (_, i) => address(3000 + i))] };
  assert.equal(over.listed.length, MAX_ACCOUNTS + 1);
  const { client, reads } = node([over]);
  const ctx = { ...context(client), directory: { labelOf: async () => "over", agentIdOf: async () => 4n } };
  const v = await verifyProvider(ctx, { validUntil: 10n }, over.provider);
  assert.match(!v.ok ? v.reason : "", /more than 8 accounts/);
  assert.equal(reads.get(over.provider), 1);
});
