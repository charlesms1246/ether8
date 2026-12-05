import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { cdp } from "../src/sources/cdp.ts";
import { circle } from "../src/sources/circle.ts";
import { defillama } from "../src/sources/defillama.ts";
import { mcp } from "../src/sources/mcp.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// A catalogue answering 200 with an error body must fail the source, not look like an empty list.
for (const source of [cdp, circle, mcp, defillama]) {
  test(`${source.name}: a 200 error body fails the source`, async () => {
    globalThis.fetch = (async () => Response.json({ error: "rate limited" })) as typeof fetch;
    await assert.rejects(async () => {
      for await (const _ of source.pages(1));
    }, /array/);
  });
}

// End to end: every catalogue answers 200 with an error body, so the crawl must not report a complete index.
const stubWith = (body: string) =>
  `data:text/javascript,globalThis.fetch=async()=>Response.json(${body});globalThis.setTimeout=(f)=>queueMicrotask(f);`;
const errorBody = stubWith(`{error:"x"}`);
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function crawl(...args: string[]) {
  return crawlWith(errorBody, ...args);
}

function crawlWith(stub: string, ...args: string[]) {
  const out = mkdtempSync(join(tmpdir(), "indexer-"));
  const run = spawnSync(process.execPath, ["--import", stub, cli, "crawl", "--out", out, ...args], { encoding: "utf8" });
  return { run, out };
}

test("a crawl where every source returns an error body is incomplete and exits 1", () => {
  const { run, out } = crawl("--max-pages", "1");
  assert.equal(run.status, 1, run.stderr);
  const root = JSON.parse(readFileSync(join(out, "root.json"), "utf8"));
  assert.equal(root.incomplete, true);
  assert.deepEqual(root.failedSources.sort(), ["cdp", "circle", "defillama", "mcp"]);
});

test("--max-pages must be a positive integer", () => {
  for (const bad of ["abc", "0", "-1", "1.5"]) {
    const { run } = crawl(`--max-pages=${bad}`);
    assert.notEqual(run.status, 0, bad);
    assert.match(run.stderr, /--max-pages must be an integer/);
  }
});

test("a source whose items are all unreadable fails instead of giving a complete empty index", () => {
  // Items without the identifying field, as after an upstream rename.
  const { run, out } = crawlWith(stubWith(`{items:[{x:1}],pagination:{total:1}}`), "--sources", "cdp", "--max-pages", "1");
  assert.equal(run.status, 1, run.stderr);
  const root = JSON.parse(readFileSync(join(out, "root.json"), "utf8"));
  assert.equal(root.incomplete, true);
  assert.deepEqual(root.failedSources, ["cdp"]);
  assert.match(run.stderr, /no readable items \(1 fetched\)/);
});
