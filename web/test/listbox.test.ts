// The listbox's keyboard logic (lib/listbox.ts): the select-only combobox keys and type-ahead.
import assert from "node:assert/strict";
import { test } from "node:test";
import { listKey, printable, typeahead } from "../lib/listbox.ts";

const closed = { open: false, active: 0 };

test("a closed list opens on the selected option with arrows, Enter and Space", () => {
  for (const key of ["ArrowDown", "ArrowUp", "Enter", " "]) {
    const s = listKey(closed, key, 4, 2);
    assert.deepEqual(s, { open: true, active: 2, commit: false, handled: true }, key);
  }
  assert.equal(listKey(closed, "Home", 4, 2).active, 0);
  assert.equal(listKey(closed, "End", 4, 2).active, 3);
  assert.equal(listKey(closed, "Escape", 4, 2).handled, false);
  assert.equal(listKey(closed, "Tab", 4, 2).handled, false);
});

test("an open list moves the active option and stops at the ends", () => {
  const open = { open: true, active: 1 };
  assert.equal(listKey(open, "ArrowDown", 4, 0).active, 2);
  assert.equal(listKey(open, "ArrowUp", 4, 0).active, 0);
  assert.equal(listKey({ open: true, active: 3 }, "ArrowDown", 4, 0).active, 3);
  assert.equal(listKey({ open: true, active: 0 }, "ArrowUp", 4, 0).active, 0);
  assert.equal(listKey(open, "End", 4, 0).active, 3);
  assert.equal(listKey(open, "Home", 4, 0).active, 0);
  assert.equal(listKey(open, "PageDown", 40, 0).active, 11);
  assert.equal(listKey(open, "PageUp", 40, 0).active, 0);
});

test("Enter, Space, Alt+Up and Tab choose; Escape closes and keeps the choice", () => {
  const open = { open: true, active: 3 };
  for (const [key, alt] of [["Enter", false], [" ", false], ["ArrowUp", true]] as const) {
    assert.deepEqual(listKey(open, key, 4, 1, alt), { open: false, active: 3, commit: true, handled: true }, key);
  }
  // Tab chooses but is not swallowed, so focus moves on.
  assert.deepEqual(listKey(open, "Tab", 4, 1), { open: false, active: 3, commit: true, handled: false });
  assert.deepEqual(listKey(open, "Escape", 4, 1), { open: false, active: 1, commit: false, handled: true });
});

test("an empty list ignores every key", () => {
  assert.equal(listKey(closed, "ArrowDown", 0, 0).handled, false);
});

test("type-ahead finds a prefix, wraps, and cycles on a repeated letter", () => {
  const labels = ["All chains", "Arbitrum", "Base", "Sepolia"];
  assert.equal(typeahead(labels, "s", 0), 3);
  assert.equal(typeahead(labels, "b", 3), 2); // wraps
  assert.equal(typeahead(labels, "a", 0), 1); // the next "a", not the current one
  assert.equal(typeahead(labels, "aa", 1), 0); // repeated letter cycles on
  assert.equal(typeahead(labels, "ar", 1), 1); // a longer prefix may stay put
  assert.equal(typeahead(labels, "SEP", 0), 3); // case-insensitive
  assert.equal(typeahead(labels, "x", 0), -1);
  assert.equal(typeahead([], "a", 0), -1);
});

test("only single printable keys feed type-ahead", () => {
  assert.equal(printable("a"), true);
  assert.equal(printable(" "), false);
  assert.equal(printable("ArrowDown"), false);
  assert.equal(printable("c", true), false);
  assert.equal(printable("v", false, true), false);
});
