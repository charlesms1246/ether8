// The watcher loop against a scripted chain.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { type Address, type Hex, keccak256, pad, toHex } from "viem";
import { AlarmStore } from "../src/alarms.ts";
import type { BalSource } from "../src/bal.ts";
import type { Tx, WatchSet } from "../src/policy.ts";
import { Watcher, plannedCalls } from "../src/watcher.ts";

const WATCHED = "0x00000000000000000000000000000000000000aa" as Address;
const set: WatchSet = {
  watched: new Map([[WATCHED, { address: WATCHED, role: "title-resolver" }]]),
  rules: [],
  consentAccounts: new Map(),
  timing: [],
  reloadOn: [],
};

/** A chain whose head is `head.value`; every block has one unexplained write to the watched address. */
function scripted(head: { value: bigint }) {
  const fetched: bigint[] = [];
  const source: BalSource = {
    kind: "trace",
    async get(block) {
      fetched.push(block);
      return [{ address: WATCHED, storageChanges: [{ slot: pad("0x1"), changes: [{ index: 1, value: pad("0x2") }] }], storageReads: [], codeChanges: [] }];
    },
  };
  const request = async (method: string, params: unknown[]) => {
    if (method === "eth_blockNumber") return toHex(head.value);
    if (method === "eth_getBlockByNumber") {
      const n = params[0] as Hex;
      return { number: n, hash: pad(n), timestamp: "0x1", transactions: [{ hash: pad(n), from: WATCHED, to: WATCHED, input: "0x", transactionIndex: "0x0" }] };
    }
    throw new Error(method);
  };
  return { source, request, fetched };
}

async function followFor(watcher: Watcher, until: () => boolean) {
  const controller = new AbortController();
  const running = watcher.follow({ lag: 0, pollMs: 5, signal: controller.signal });
  for (let i = 0; i < 400 && !until(); i++) await new Promise((done) => setTimeout(done, 5));
  controller.abort();
  await running;
}

test("follow processes every block without a callback, and marks each one processed", async () => {
  const head = { value: 10n };
  const { source, request, fetched } = scripted(head);
  const store = new AlarmStore();
  const watcher = new Watcher({ source, request, store, set });
  setTimeout(() => (head.value = 12n), 30);
  await followFor(watcher, () => store.status.lastProcessedBlock === 12);
  assert.deepEqual(fetched, [10n, 11n, 12n]);
  assert.equal(store.open().length, 3, "each block's write raised its alarm");
  assert.deepEqual([store.status.resumedFrom, store.status.lastProcessedBlock], [10, 12]);
});

test("a restart resumes after the persisted cursor and backfills the gap first", async () => {
  const path = `${mkdtempSync(`${tmpdir()}/watcher-`)}/alarms.jsonl`;
  const head = { value: 5n };
  const first = scripted(head);
  const before = new AlarmStore(path);
  await followFor(new Watcher({ source: first.source, request: first.request, store: before, set }), () => before.status.lastProcessedBlock === 5);

  head.value = 9n; // blocks 6..9 pass while it is down
  const second = scripted(head);
  const after = new AlarmStore(path);
  assert.equal(after.cursor, 5);
  await followFor(new Watcher({ source: second.source, request: second.request, store: after, set }), () => after.status.lastProcessedBlock === 9);
  assert.deepEqual(second.fetched, [6n, 7n, 8n, 9n]);
  assert.equal(after.status.resumedFrom, 6);
  assert.equal(after.seq, 5, "one log: the numbering went on");
});

test("planned calls match by hash, or by target, selector and argument hash, from the operator only, until they expire", () => {
  const dir = mkdtempSync(`${tmpdir()}/planned-`);
  const operator = "0x00000000000000000000000000000000000000ee" as Address;
  const input = "0x12345678abcdef" as Hex;
  const tx = (over: Partial<Tx> = {}): Tx => ({ index: 0, hash: pad("0x77"), from: operator, to: WATCHED, input, ...over });
  writeFileSync(
    `${dir}/planned.json`,
    JSON.stringify({
      calls: [
        { tx: pad("0x77") },
        { to: WATCHED, selector: "0x12345678", argsHash: keccak256("0xabcdef") },
        { tx: pad("0x99"), expires: 10 },
      ],
    }),
  );
  const planned = plannedCalls(`${dir}/planned.json`, () => operator, () => 100);
  assert.ok(planned(tx()));
  assert.ok(planned(tx({ hash: pad("0x01") })), "by target, selector and arguments");
  assert.ok(!planned(tx({ hash: pad("0x01"), input: "0x12345678abcdee" })), "other arguments");
  assert.ok(!planned(tx({ from: WATCHED })), "not the operator");
  assert.ok(!planned(tx({ hash: pad("0x99"), input: "0x" })), "expired");
  assert.ok(!plannedCalls(`${dir}/missing.json`, () => operator)(tx()), "no file, nothing planned");
});
