// The board's colour field: blobs tint the cells under them, cells away from them stay grey, and
// text keeps AA contrast over the strongest blob cell.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BLOB_ALPHA, type Rgb, blobAt, blobField, defaultBlobs, hexRgb } from "../lib/blob-field.ts";

const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
const token = (name: string) => {
  const m = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{3,6})`).exec(css);
  assert.ok(m, `token ${name}`);
  return hexRgb(m[1])!;
};

function field(blobs: ReturnType<typeof defaultBlobs>, cols = 40, rows = 20) {
  const out = new Uint8ClampedArray(cols * rows * 4);
  blobField(out, { cols, rows, pitch: 13, width: cols * 13, height: rows * 13, blobs, t: 0, grey: [139, 139, 149], quiet: new Float32Array(cols * rows).fill(1), greyAlpha: 0.11, blobAlpha: BLOB_ALPHA });
  return { out, at: (x: number, y: number) => Array.from(out.slice((y * cols + x) * 4, (y * cols + x) * 4 + 4)) };
}

test("hex colours parse, anything else is refused", () => {
  assert.deepEqual(hexRgb("#a9b4f2"), [169, 180, 242]);
  assert.deepEqual(hexRgb("#fff"), [255, 255, 255]);
  assert.equal(hexRgb("rgb(1 2 3)"), null);
});

test("a cell at a blob's centre takes its colour; a cell far from every blob stays grey", () => {
  const peach: Rgb = [245, 198, 165];
  const blobs = [{ colour: peach, x: 0.25, y: 0.5, r: 0.2, ax: 0, ay: 0, period: 60, phase: 0 }];
  const { at } = field(blobs);
  const centre = at(10, 10);
  centre.slice(0, 3).forEach((v, i) => assert.ok(Math.abs(v - peach[i]) <= 4, `channel ${i}: ${v}`));
  assert.ok(centre[3] > 100);
  const far = at(39, 0);
  assert.deepEqual(far.slice(0, 3), [139, 139, 149]);
  assert.equal(far[3], Math.round(0.11 * 255));
});

test("blobs drift slowly and come back after their period", () => {
  const [b] = defaultBlobs([[1, 2, 3]]);
  const [x0, y0] = blobAt(b, 0);
  const [x1, y1] = blobAt(b, 1);
  assert.ok(Math.hypot(x1 - x0, y1 - y0) < 0.01, "under 1% of the viewport per second");
  const [x2] = blobAt(b, b.period);
  assert.ok(Math.abs(x2 - x0) < 1e-9);
});

// WCAG relative luminance and contrast.
const lin = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const lum = ([r, g, b]: Rgb) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const contrast = (a: Rgb, b: Rgb) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test("text on the page keeps AA contrast over the strongest blob cell", () => {
  const bg = token("--bg");
  for (const blob of ["--blob-a", "--blob-b", "--blob-c"]) {
    const c = token(blob);
    const over = c.map((v, i) => Math.round(bg[i] + (v - bg[i]) * BLOB_ALPHA)) as Rgb;
    for (const text of ["--fg", "--muted", "--accent"]) {
      const ratio = contrast(token(text), over);
      assert.ok(ratio >= 4.5, `${text} on ${blob}: ${ratio.toFixed(2)}`);
    }
  }
});

// The footer and the auction's status line run edge to edge over the board, where a blob or a lit
// cell (the ink and accent snakes, at full strength away from the content) can sit under them; they
// sit on a light veil (--veil-alpha), so their small text and links keep AA over the worst cell.
test("footer and status text keep AA over the veil, on any cell under it", () => {
  const alpha = Number(/--veil-alpha:\s*([0-9.]+)/.exec(css)?.[1]);
  assert.ok(alpha > 0 && alpha <= 1, "--veil-alpha");
  const bg = token("--bg");
  const over = (cell: Rgb, a: number) => cell.map((v, i) => Math.round(bg[i] + (v - bg[i]) * a)) as Rgb;
  const cells: [string, Rgb][] = [
    ...["--blob-a", "--blob-b", "--blob-c"].map((b) => [b, over(token(b), BLOB_ALPHA)] as [string, Rgb]),
    ["--fg cell", token("--fg")],
    ["--accent cell", token("--accent")],
    ["--line-strong cell", token("--line-strong")],
  ];
  for (const [name, cell] of cells) {
    const veiled = cell.map((v) => Math.round(255 * alpha + v * (1 - alpha))) as Rgb;
    for (const text of ["--fg", "--muted", "--accent", "--good-fg"]) {
      const ratio = contrast(token(text), veiled);
      assert.ok(ratio >= 4.5, `${text} on the veil over ${name}: ${ratio.toFixed(2)}`);
    }
  }
});

test("the search bar's empty-field message keeps AA over the strongest blob cell", () => {
  const bg = token("--bg");
  for (const blob of ["--blob-a", "--blob-b", "--blob-c"]) {
    const c = token(blob);
    const over = c.map((v, i) => Math.round(bg[i] + (v - bg[i]) * BLOB_ALPHA)) as Rgb;
    const ratio = contrast(token("--bad-fg"), over);
    assert.ok(ratio >= 4.5, `--bad-fg on ${blob}: ${ratio.toFixed(2)}`);
  }
});
