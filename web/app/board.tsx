"use client";

// The background: a board of identical rounded pixels behind every page, used as a mask over a few
// large soft colour blobs that drift slowly (lib/blob-field.ts): each cell takes the colour of the
// blobs beneath it, and cells away from them stay a neutral light grey. On top, the board shows
// what a search does: a query leaves the search bar and travels to the provider that holds the
// title of the answer on screen (read live, by the answer card). With no answer loaded the board
// only drifts. Cells glow faintly near the pointer, and each keystroke in the search bar sends a
// ring out from it. The board dims behind the content column, follows the theme tokens and is
// still (static blobs) under prefers-reduced-motion. One requestAnimationFrame, paused while the
// tab is hidden. Per frame, the blob field is sampled once per cell into a cols × rows image,
// scaled up without smoothing and cut by the cell mask, drawn once into an offscreen canvas.
// Decorative, so hidden from assistive technology.
import { useEffect, useRef } from "react";
import { type Blob, BLOB_ALPHA, type Rgb, blobField, defaultBlobs, hexRgb } from "@/lib/blob-field";
import { BOARD_EVENT, type BoardSignal, type BoardTarget, currentTarget } from "@/lib/board-signal";

type Point = [number, number];
type Snake = { path: Point[]; length: number[]; s: number; peak: number; toNode: boolean; arrived: boolean };
type Ring = { r: number; life: number };

const PITCH = 13;
const SIZE = 10;
const RADIUS = 2.4;
const BODY = 16; // cells of snake behind the head
const SPEED = 16; // cells per second
const NODE_RADIUS = 4.2;
const POINTER_RADIUS = 6;
const CONTENT = 760; // px: the content column the board dims behind
const MAX_DPR = 2;
const GREY_ALPHA = 0.11; // a neutral cell at the edge of the page

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export function Board() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const mask = document.createElement("canvas"); // the rounded cells, opaque, at device pixels
    const tint = document.createElement("canvas"); // one pixel per cell: the blob field
    const tintCtx = tint.getContext("2d");
    if (!tintCtx) return;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const started = performance.now();

    let colours = { accent: "", ink: "", faint: "", label: "", font: "" };
    let w = 0;
    let h = 0;
    let cols = 0;
    let rows = 0;
    let quiet = new Float32Array(0);
    let field: ImageData | null = null;
    let blobs: Blob[] = [];
    let grey: Rgb = [139, 139, 149];
    let hot = new Float32Array(0); // accent cells this frame
    let soft = new Float32Array(0); // ink cells this frame
    const lit: number[] = [];
    const snakes: Snake[] = [];
    const rings: Ring[] = [];
    let target: BoardTarget | null = currentTarget();
    let node: { at: Point; pulse: number } | null = null;
    let pointer: Point | null = null;

    function cell(c: CanvasRenderingContext2D, x: number, y: number) {
      c.beginPath();
      c.roundRect(x * PITCH + (PITCH - SIZE) / 2, y * PITCH + (PITCH - SIZE) / 2, SIZE, SIZE, RADIUS);
      c.fill();
    }

    const glow = (x: number, y: number, [cx, cy]: Point, r: number) => {
      const d = Math.hypot(x - cx, (y - cy) * 0.85) / r;
      return d >= 1 ? 0 : (1 - d * d) ** 2;
    };

    /** The search bar in cells, or null on a page without one. */
    function bar(): { x0: number; y0: number; x1: number; y1: number } | null {
      const box = document.querySelector(".search-box")?.getBoundingClientRect();
      if (!box || box.bottom < 0 || box.top > h) return null;
      return { x0: box.left / PITCH, y0: box.top / PITCH, x1: box.right / PITCH, y1: box.bottom / PITCH };
    }

    /** Where the title holder sits: a fixed spot beside the content column, from its address. */
    function place(holder: string): Point {
      const a = parseInt(holder.slice(2, 10), 16) / 2 ** 32;
      const b = parseInt(holder.slice(10, 18), 16) / 2 ** 32;
      const half = Math.min(w, CONTENT) / 2;
      const band = Math.max(0, w / 2 - half);
      const offset = half + band * (0.3 + 0.4 * ((a * 2) % 1));
      const px = a < 0.5 ? w / 2 - offset : w / 2 + offset;
      return [Math.min(cols - 3, Math.max(2, Math.round(px / PITCH))), Math.round((h * (0.28 + 0.44 * b)) / PITCH)];
    }

    function layout() {
      const css = getComputedStyle(document.documentElement);
      const read = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
      colours = {
        accent: read("--accent", "#2c46c9"),
        ink: read("--fg", "#18181b"),
        faint: read("--line-strong", "#8b8b95"),
        label: read("--muted", "#565660"),
        font: read("--font-ui", "sans-serif"),
      };
      const dpr = Math.min(devicePixelRatio || 1, MAX_DPR);
      w = canvas!.clientWidth;
      h = canvas!.clientHeight;
      canvas!.width = mask.width = Math.round(w * dpr);
      canvas!.height = mask.height = Math.round(h * dpr);
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
      cols = Math.ceil(w / PITCH);
      rows = Math.ceil(h / PITCH);
      quiet = new Float32Array(cols * rows);
      hot = new Float32Array(cols * rows);
      soft = new Float32Array(cols * rows);
      lit.length = 0;
      const half = Math.min(w, CONTENT) / 2;
      for (let y = 0; y < rows; y++)
        for (let x = 0; x < cols; x++) {
          const from = Math.abs((x + 0.5) * PITCH - w / 2) / half;
          quiet[y * cols + x] = 0.22 + 0.78 * smooth(0.8, 1.3, from);
        }
      node = target ? { at: place(target.holder), pulse: 0 } : null;
      snakes.length = 0;
      rings.length = 0;

      grey = hexRgb(colours.faint) ?? grey;
      const hue = (name: string, fallback: Rgb) => hexRgb(read(name, "")) ?? fallback;
      blobs = defaultBlobs([hue("--blob-a", [169, 180, 242]), hue("--blob-b", [159, 216, 207]), hue("--blob-c", [245, 198, 165])]);
      tint.width = cols;
      tint.height = rows;
      field = tintCtx!.createImageData(cols, rows);

      const m = mask.getContext("2d")!;
      m.setTransform(dpr, 0, 0, dpr, 0, 0);
      m.clearRect(0, 0, w, h);
      m.fillStyle = "#000";
      for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) cell(m, x, y);
    }

    /** The blobs at time `now` (still under reduced motion), sampled per cell and masked by the cells. */
    function paintField(now: number) {
      if (!field) return;
      const t = motion.matches ? 0 : (now - started) / 1000;
      blobField(field.data, { cols, rows, pitch: PITCH, width: w, height: h, blobs, t, grey, quiet, greyAlpha: GREY_ALPHA, blobAlpha: BLOB_ALPHA });
      tintCtx!.putImageData(field, 0, 0);
      ctx!.globalAlpha = 1;
      ctx!.imageSmoothingEnabled = false;
      ctx!.drawImage(tint, 0, 0, cols * PITCH, rows * PITCH);
      ctx!.globalCompositeOperation = "destination-in";
      ctx!.drawImage(mask, 0, 0, w, h);
      ctx!.globalCompositeOperation = "source-over";
    }

    // Catmull-Rom through the waypoints with a slow lateral wave, sampled by length.
    function route(points: Point[]) {
      const path: Point[] = [];
      const wave = 0.8 + Math.random() * 0.8;
      const phase = Math.random() * Math.PI * 2;
      for (let i = 0; i < points.length - 1; i++) {
        const p0 = points[Math.max(0, i - 1)];
        const [p1, p2] = [points[i], points[i + 1]];
        const p3 = points[Math.min(points.length - 1, i + 2)];
        const steps = Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) * 3);
        for (let k = 0; k < steps; k++) {
          const t = k / steps;
          const f = (a: number, b: number, c: number, d: number) =>
            0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (-a + 3 * b - 3 * c + d) * t * t * t);
          const swing = Math.sin(Math.PI * t) * wave * Math.sin(t * Math.PI * 3 + phase + i);
          path.push([f(p0[0], p1[0], p2[0], p3[0]), f(p0[1], p1[1], p2[1], p3[1]) + swing]);
        }
      }
      path.push(points[points.length - 1]);
      const length = [0];
      for (let i = 1; i < path.length; i++) length.push(length[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
      return { path, length };
    }

    /** A query from the bar to the title holder, or, with no answer, a faint drift outwards. */
    function spawn() {
      const b = bar();
      if (!b) return;
      const cy = (b.y0 + b.y1) / 2;
      if (node) {
        const right = node.at[0] > (b.x0 + b.x1) / 2;
        const start: Point = [right ? b.x1 : b.x0, cy];
        const mid: Point = [(start[0] + node.at[0]) / 2, (cy + node.at[1]) / 2 + (Math.random() - 0.5) * 8];
        snakes.push({ ...route([start, mid, node.at]), s: 0, peak: 0.95, toNode: true, arrived: false });
      } else {
        const right = Math.random() < 0.5;
        const start: Point = [right ? b.x1 : b.x0, cy];
        const end: Point = [right ? cols + BODY : -BODY, cy + (Math.random() - 0.5) * rows * 0.7];
        const mid: Point = [(start[0] + end[0]) / 2, (cy + end[1]) / 2 + (Math.random() - 0.5) * 10];
        snakes.push({ ...route([start, mid, end]), s: 0, peak: 0.42, toNode: false, arrived: false });
      }
    }

    function at(sn: Snake, s: number): Point | null {
      if (s < 0 || s > sn.length[sn.length.length - 1]) return null;
      let lo = 0;
      let hi = sn.length.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (sn.length[mid] < s) lo = mid;
        else hi = mid;
      }
      const k = (s - sn.length[lo]) / (sn.length[hi] - sn.length[lo] || 1);
      return [sn.path[lo][0] + (sn.path[hi][0] - sn.path[lo][0]) * k, sn.path[lo][1] + (sn.path[hi][1] - sn.path[lo][1]) * k];
    }

    function light(buf: Float32Array, x: number, y: number, v: number) {
      x = Math.round(x);
      y = Math.round(y);
      if (x < 0 || y < 0 || x >= cols || y >= rows) return;
      const i = y * cols + x;
      if (!hot[i] && !soft[i]) lit.push(i);
      if (v > buf[i]) buf[i] = v;
    }

    function blob(buf: Float32Array, c: Point, r: number, strength: number) {
      const n = Math.ceil(r + 1);
      for (let dy = -n; dy <= n; dy++)
        for (let dx = -n; dx <= n; dx++) {
          const g = glow(Math.round(c[0]) + dx, Math.round(c[1]) + dy, c, r);
          if (g > 0.02) light(buf, Math.round(c[0]) + dx, Math.round(c[1]) + dy, strength * g);
        }
    }

    function draw(now: number) {
      for (const i of lit) hot[i] = soft[i] = 0;
      lit.length = 0;

      if (pointer) blob(soft, pointer, POINTER_RADIUS, 0.22);

      const b = rings.length ? bar() : null;
      if (b)
        for (const ring of rings) {
          // Cells at distance r from the bar's outline, fading as the ring grows.
          const strength = 0.32 * ring.life * ring.life;
          const pad = Math.ceil(ring.r + 1.5);
          for (let y = Math.floor(b.y0 - pad); y <= Math.ceil(b.y1 + pad); y++)
            for (let x = Math.floor(b.x0 - pad); x <= Math.ceil(b.x1 + pad); x++) {
              const dx = Math.max(b.x0 - (x + 0.5), 0, x + 0.5 - b.x1);
              const dy = Math.max(b.y0 - (y + 0.5), 0, y + 0.5 - b.y1);
              const band = 1 - Math.abs(Math.hypot(dx, dy) - ring.r) / 1.4;
              if (band > 0) light(hot, x, y, strength * band);
            }
        }

      if (node) {
        const breath = 0.5 + 0.5 * Math.sin(now / 1400);
        blob(hot, node.at, NODE_RADIUS + node.pulse * 1.5, 0.3 + 0.1 * breath + 0.55 * node.pulse);
      }

      for (const sn of snakes)
        for (let k = 0; k <= BODY * 2; k++) {
          const p = at(sn, sn.s - k * 0.5);
          if (p) light(sn.toNode ? hot : soft, p[0], p[1], sn.peak * (1 - k / (BODY * 2 + 1)) ** 1.6);
        }

      ctx!.clearRect(0, 0, w, h);
      paintField(now);
      for (const [buf, colour] of [
        [soft, colours.ink],
        [hot, colours.accent],
      ] as const) {
        ctx!.fillStyle = colour;
        for (const i of lit) {
          if (!buf[i]) continue;
          ctx!.globalAlpha = Math.min(1, buf[i]) * quiet[i];
          cell(ctx!, i % cols, Math.floor(i / cols));
        }
      }
      if (node && target) {
        // The holder's own name or address, as the answer card shows it.
        const text = target.label ?? `${target.holder.slice(0, 6)}…${target.holder.slice(-4)}`;
        ctx!.globalAlpha = 0.8;
        ctx!.fillStyle = colours.label;
        ctx!.font = `500 11px ${colours.font}`;
        ctx!.textAlign = "center";
        ctx!.textBaseline = "top";
        ctx!.fillText(text, (node.at[0] + 0.5) * PITCH, (node.at[1] + NODE_RADIUS + 2) * PITCH);
      }
      ctx!.globalAlpha = 1;
    }

    let raf = 0;
    let last = performance.now();
    let next = 0;
    function tick(now: number) {
      const dt = Math.min(64, now - last) / 1000;
      last = now;
      if (now > next && snakes.length < 2) {
        spawn();
        next = now + (node ? 2200 + Math.random() * 1000 : 3500 + Math.random() * 2000);
      }
      if (node) node.pulse = Math.max(0, node.pulse - dt * 1.4);
      for (let i = rings.length - 1; i >= 0; i--) {
        rings[i].r += dt * 30;
        rings[i].life -= dt * 1.6;
        if (rings[i].life <= 0) rings.splice(i, 1);
      }
      for (let i = snakes.length - 1; i >= 0; i--) {
        const sn = snakes[i];
        const end = sn.length[sn.length.length - 1];
        // Slow into the holder, as a request settles.
        const head = at(sn, sn.s);
        const near = sn.toNode && head && node ? 0.35 + 0.65 * smooth(0, 5, Math.hypot(head[0] - node.at[0], head[1] - node.at[1])) : 1;
        sn.s += SPEED * near * dt;
        if (sn.toNode && !sn.arrived && sn.s >= end && node) {
          sn.arrived = true;
          node.pulse = 1;
        }
        if (sn.s - BODY > end) snakes.splice(i, 1);
      }
      draw(now);
      raf = requestAnimationFrame(tick);
    }

    /** The reduced-motion picture: the board, the holder and one query on its way to it. */
    function still() {
      snakes.length = 0;
      if (node) {
        spawn();
        const sn = snakes[0];
        if (sn) sn.s = sn.length[sn.length.length - 1] * 0.7;
      }
      draw(performance.now());
    }

    const running = () => !motion.matches && document.visibilityState === "visible";
    function restart() {
      cancelAnimationFrame(raf);
      raf = 0;
      if (motion.matches) still();
      else if (running()) {
        last = performance.now();
        raf = requestAnimationFrame(tick);
      }
    }
    function relayout() {
      layout();
      restart();
    }

    const onSignal = (event: Event) => {
      const signal = (event as CustomEvent<BoardSignal>).detail;
      if (signal.kind === "pulse") {
        if (!motion.matches && rings.length < 4) rings.push({ r: 0.5, life: 1 });
        return;
      }
      target = signal.target;
      node = target ? { at: place(target.holder), pulse: 0 } : null;
      snakes.length = 0;
      next = 0;
      if (motion.matches) still();
    };
    const onPointer = (event: PointerEvent) => {
      pointer = motion.matches || event.pointerType === "touch" ? null : [event.clientX / PITCH - 0.5, event.clientY / PITCH - 0.5];
    };
    const onLeave = () => (pointer = null);
    const onVisibility = () => (document.visibilityState === "visible" ? restart() : cancelAnimationFrame(raf));

    layout();
    restart();
    const ro = new ResizeObserver(relayout);
    ro.observe(canvas);
    window.addEventListener(BOARD_EVENT, onSignal);
    window.addEventListener("pointermove", onPointer, { passive: true });
    document.documentElement.addEventListener("pointerleave", onLeave);
    document.addEventListener("visibilitychange", onVisibility);
    motion.addEventListener("change", restart);
    document.fonts?.ready.then(() => motion.matches && still());
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener(BOARD_EVENT, onSignal);
      window.removeEventListener("pointermove", onPointer);
      document.documentElement.removeEventListener("pointerleave", onLeave);
      document.removeEventListener("visibilitychange", onVisibility);
      motion.removeEventListener("change", restart);
    };
  }, []);

  return (
    <div className="board" aria-hidden="true">
      <canvas ref={ref} />
    </div>
  );
}
