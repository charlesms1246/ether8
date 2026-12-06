// The colour under the background board: a few large soft blobs of light, desaturated colour that
// drift slowly. The board samples this field once per cell, so each rounded cell takes the colour
// of the blobs beneath it, and cells away from every blob keep the neutral grey. Pure, so it is
// tested without a canvas.

export type Rgb = [number, number, number];
/** The most a blob cell shows (at a blob's centre, away from the content). Text contrast is checked at it. */
export const BLOB_ALPHA = 0.62;
/** One blob: a home position and radius in viewport fractions, and a slow elliptical drift. */
export type Blob = { colour: Rgb; x: number; y: number; r: number; ax: number; ay: number; period: number; phase: number };

/** `#rrggbb` (or `#rgb`) to RGB; null for anything else. */
export function hexRgb(value: string): Rgb | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/** Four blobs spread over the page, each on its own slow orbit (periods of one to two minutes). */
export function defaultBlobs(colours: Rgb[]): Blob[] {
  const c = (i: number) => colours[i % colours.length];
  return [
    { colour: c(0), x: 0.18, y: 0.3, r: 0.36, ax: 0.08, ay: 0.06, period: 97, phase: 0 },
    { colour: c(1), x: 0.82, y: 0.26, r: 0.32, ax: 0.07, ay: 0.08, period: 113, phase: 2.1 },
    { colour: c(2), x: 0.7, y: 0.84, r: 0.34, ax: 0.09, ay: 0.05, period: 127, phase: 4.2 },
    { colour: c(0), x: 0.26, y: 0.88, r: 0.26, ax: 0.06, ay: 0.06, period: 83, phase: 1.3 },
  ];
}

/** Where a blob's centre is at time `t` seconds, in viewport fractions. */
export function blobAt(b: Blob, t: number): [number, number] {
  const a = (2 * Math.PI * t) / b.period + b.phase;
  return [b.x + b.ax * Math.sin(a), b.y + b.ay * Math.sin(a * 0.8 + 1.1)];
}

export type FieldInput = {
  cols: number;
  rows: number;
  /** Cell pitch and viewport size in px, so blobs stay round on any aspect ratio. */
  pitch: number;
  width: number;
  height: number;
  blobs: Blob[];
  t: number;
  grey: Rgb;
  /** Per cell, 0..1: how much the board shows there (it dims behind the content column). */
  quiet: Float32Array;
  /** Alpha of a grey cell at full `quiet`, and of a cell fully inside a blob. */
  greyAlpha: number;
  blobAlpha: number;
};

/** Fills `out` (cols × rows RGBA) with each cell's colour: the blobs' blend over neutral grey. */
export function blobField(out: Uint8ClampedArray, f: FieldInput) {
  const scale = Math.max(f.width, f.height);
  const centres = f.blobs.map((b) => {
    const [x, y] = blobAt(b, f.t);
    return { cx: x * f.width, cy: y * f.height, r2: (b.r * scale) ** 2, c: b.colour };
  });
  for (let y = 0; y < f.rows; y++) {
    const py = (y + 0.5) * f.pitch;
    for (let x = 0; x < f.cols; x++) {
      const px = (x + 0.5) * f.pitch;
      let sum = 0;
      let r = 0;
      let g = 0;
      let bl = 0;
      for (const b of centres) {
        const d2 = ((px - b.cx) ** 2 + (py - b.cy) ** 2) / b.r2;
        if (d2 >= 1) continue;
        const w = (1 - d2) ** 2; // soft edge, full at the centre, zero at the radius
        sum += w;
        r += w * b.c[0];
        g += w * b.c[1];
        bl += w * b.c[2];
      }
      const k = Math.min(1, sum);
      const mix = (grey: number, tint: number) => (sum ? grey + (tint / sum - grey) * k : grey);
      const i = (y * f.cols + x) * 4;
      const q = f.quiet[y * f.cols + x];
      out[i] = mix(f.grey[0], r);
      out[i + 1] = mix(f.grey[1], g);
      out[i + 2] = mix(f.grey[2], bl);
      // Blobs dim behind the content too, but less than the grey, so their colour still reads there.
      out[i + 3] = 255 * (f.greyAlpha * q * (1 - k) + f.blobAlpha * (0.55 + 0.45 * q) * k);
    }
  }
}
