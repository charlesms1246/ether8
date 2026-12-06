import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { AlarmStore, UnknownTarget, ackRemote, createToken, serve } from "../src/alarms.ts";
import type { Finding } from "../src/policy.ts";

const finding = (slot: string, tx = "0xaa", block = 7): Finding => ({
  kind: "unexpected_write",
  block,
  timestamp: 1,
  address: "0x00000000000000000000000000000000000000aa",
  slot: slot as `0x${string}`,
  value: null,
  tx: tx as `0x${string}`,
  txIndex: 0,
  from: null,
  to: null,
  selector: null,
  reason: "test",
  blocking: true,
  role: "title-resolver",
});

test("findings are stored once and persisted; sequence numbers and the cursor survive a restart", () => {
  const path = `${mkdtempSync(`${tmpdir()}/alarms-`)}/alarms.jsonl`;
  const store = new AlarmStore(path);
  let emitted = 0;
  store.on("alarm", () => emitted++);
  assert.equal(store.add([finding("0x01"), finding("0x02"), finding("0x03", "0xbb")], "rpc").length, 3);
  assert.equal(store.add([finding("0x01")], "rpc").length, 0, "reprocessing a block adds nothing");
  assert.equal(emitted, 3);
  store.ack("0xaa");
  assert.equal(store.open().length, 1);
  store.processed(41);
  store.processed(42);
  assert.deepEqual([store.status.resumedFrom, store.status.lastProcessedBlock], [41, 42]);

  const restarted = new AlarmStore(path);
  assert.equal(restarted.cursor, 42);
  assert.notEqual(restarted.status.instanceId, store.status.instanceId);
  assert.equal(restarted.status.lastProcessedBlock, null, "nothing processed by this instance yet");
  assert.equal(restarted.open().length, 1);
  assert.equal(restarted.add([finding("0x09", "0xcc", 43)], "rpc")[0].seq, 5, "numbering goes on in the same log");
  assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 5, "append-only");
});

test("only open alarms that exist can be acknowledged, never a future one", () => {
  const store = new AlarmStore();
  assert.throws(() => store.ack("0xaa"), UnknownTarget, "nothing to acknowledge yet");
  store.add([finding("0x01")], "rpc");
  const ack = store.ack("0xaa");
  assert.equal(ack.ids.length, 1);
  // a later write by the same transaction hash (say, a replay in another block) is a new alarm
  store.add([finding("0x01", "0xaa", 8)], "rpc");
  assert.equal(store.open().length, 1);
  assert.throws(() => store.ack(ack.ids[0]), UnknownTarget, "already closed");
});

test("the HTTP feed reports status and coverage; acks need the token, no browser origin, and an existing target", async () => {
  const dir = mkdtempSync(`${tmpdir()}/alarms-`);
  const token = createToken(`${dir}/ack.token`);
  assert.equal(statSync(`${dir}/ack.token`).mode & 0o777, 0o600);
  const store = new AlarmStore();
  store.add([finding("0x01"), finding("0x02", "0xbb")], "trace");
  store.processed(9);
  const server = await serve(store, 0, { token });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (target: string, headers: Record<string, string>) => fetch(`${base}/alarms/ack?target=${target}`, { method: "POST", headers });
  try {
    const all = await (await fetch(`${base}/alarms?since=0`)).json();
    assert.equal(all.events.length, 2);
    assert.equal(all.next, 2);
    assert.equal(all.status.lastProcessedBlock, 9);
    assert.equal(all.status.instanceId, store.status.instanceId);
    assert.deepEqual(all.coverage, { providers: [], intents: [] });
    const later = await (await fetch(`${base}/alarms?since=1`)).json();
    assert.deepEqual(later.events.map((e: { seq: number }) => e.seq), [2]);
    assert.equal((await fetch(`${base}/alarms?since=-1`)).status, 400);

    assert.equal((await post("0xbb", {})).status, 401);
    assert.equal((await post("0xbb", { authorization: "Bearer wrong" })).status, 401);
    const browser = await post("0xbb", { authorization: `Bearer ${token}`, origin: "https://evil.example" });
    assert.equal(browser.status, 403);
    assert.equal(browser.headers.get("access-control-allow-origin"), null);
    assert.equal((await post("0xfuture", { authorization: `Bearer ${token}` })).status, 404);

    const ack = await ackRemote(base, token, "0xbb", "checked");
    assert.equal(ack.ids.length, 1);
    const open = await (await fetch(`${base}/alarms/open`)).json();
    assert.equal(open.alarms.length, 1);
    await assert.rejects(ackRemote(base, "wrong", "0xaa"), /401/);
  } finally {
    server.close();
  }
  const off = await serve(store, 0);
  try {
    const port = (off.address() as AddressInfo).port;
    assert.equal((await fetch(`http://127.0.0.1:${port}/alarms/ack?target=0xaa`, { method: "POST", headers: { authorization: "Bearer x" } })).status, 401);
  } finally {
    off.close();
  }
});
