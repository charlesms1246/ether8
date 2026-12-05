import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { OUT, exportProofs } from "../scripts/export-proofs.ts";

test("committed Solidity proof fixture matches the current tree (regenerate: node scripts/export-proofs.ts)", () => {
  assert.deepEqual(JSON.parse(readFileSync(OUT, "utf8")), exportProofs());
});
