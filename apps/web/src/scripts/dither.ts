import { finePointer, reduced, rng, visibleLoop } from "./motion";

/**
 * Round-dot dither layer. A density field is thresholded against an 8×8 Bayer matrix, one canvas pixel per grid cell,
 * and a CSS mask turns every cell into a round dot. Density above 1 marks a bright "core" (the white seams of light).
 * Light travels along each shape, single dots sparkle, and on desktop the dots under the pointer light up.
 * Decorative only: never interactive, still under reduced motion, and redrawn only while on screen.
 */

/**
 * x, y in 0–1 of the layer, t in seconds, a = width / height, k = the layer's live input (`data-k`, eased).
 * Returns density; above 1 means a bright core.
 */
type Field = (x: number, y: number, t: number, a: number, k: number) => number;

const BAYER = (() => {
  const b = [0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21];
  return b.map((v) => (v + 0.5) / 64);
})();

/** Five-step ramps from just above the page background to a near-white core. None uses purple, green, red or amber. */
export const PALETTES: Record<string, string[]> = {
  graphite: ["#1b1e23", "#2b2f36", "#434851", "#737a86", "#e4e7eb"],
  ice: ["#171c22", "#232c37", "#36465a", "#62799a", "#dde8f4"],
  steel: ["#121a25", "#1a2a40", "#27466e", "#3f74b8", "#d3e5fb"],
};

const sat = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (e0: number, e1: number, v: number) => {
  const k = sat((v - e0) / (e1 - e0));
  return k * k * (3 - 2 * k);
};
const sideFade = (x: number, edge = 0.08) => smooth(0, edge, x) * smooth(0, edge, 1 - x);
const gauss = (d: number, w: number) => Math.exp(-((d / w) ** 2));
const drift = (x: number, y: number, t: number) => 0.5 + 0.25 * Math.sin(x * 7.1 + t * 0.5) * Math.sin(y * 5.3 - t * 0.37) + 0.25 * Math.sin((x + y) * 3.7 + t * 0.29);
/** A pulse of light travelling along 0–1 and looping, with a pause between passes. */
const travel = (s: number, t: number, speed: number, offset = 0, width = 0.07) => gauss(s - (((t * speed + offset) % 1.6) - 0.3), width);

/** A seeded price path for the closing chart: upward drift with real-looking chop, from (0, 0.9) to (1, 0.1). */
const CHART = (() => {
  const n = 160;
  const r = rng(7);
  const walk: number[] = [0];
  for (let i = 1; i < n; i++) walk.push(walk[i - 1]! + (r() - 0.5) * 2.2 + (r() < 0.06 ? (r() - 0.62) * 9 : 0));
  // Detrend, then add a clean climb so the path always runs corner to corner.
  const slope = walk[n - 1]! / (n - 1);
  const flat = walk.map((v, i) => v - slope * i);
  const amp = Math.max(...flat.map(Math.abs)) || 1;
  return flat.map((v, i) => 0.9 - 0.8 * (i / (n - 1)) + (v / amp) * 0.11);
})();
function chartY(x: number): number {
  const p = Math.min(CHART.length - 1.0001, Math.max(0, x * (CHART.length - 1)));
  const i = Math.floor(p);
  return CHART[i]! + (CHART[i + 1]! - CHART[i]!) * (p - i);
}

const FIELDS: Record<string, Field> = {
  /** Hero: a bowl-shaped horizon along the bottom with a white seam that light travels along. */
  hero: (x, y, t) => {
    const horizonY = 0.97 - 0.22 * Math.cos((x - 0.5) * Math.PI * 0.95);
    const off = y - horizonY;
    const pulse = travel(x, t, 0.11) + travel(1 - x, t, 0.11, 0.8);
    const seam = gauss(off, 0.012) * (0.7 + 0.8 * pulse);
    const glow = gauss(off, 0.06) * (0.62 + 0.5 * pulse) + smooth(horizonY, 1.06, y) * 0.32;
    return (sat(glow * (0.8 + 0.35 * drift(x, y, t))) + seam * 1.15) * sideFade(x, 0.04) * smooth(1, 0.9, y);
  },
  /** Section seam: a stippled glow on the divider (60% down the layer) with a bright line that light runs along. */
  band: (x, y, t) => {
    const wave = 0.06 * Math.sin(x * 9 + t * 0.6) + 0.035 * Math.sin(x * 23 - t * 0.9);
    const d = y - 0.6 - wave;
    const pulse = travel(x, t, 0.16) + 0.6 * travel(1 - x, t, 0.1, 0.7, 0.12);
    const fall = gauss(d, d < 0 ? 0.28 : 0.18) * (0.72 + 0.3 * drift(x, y, t) + 0.35 * pulse);
    const seam = gauss(d, 0.035) * (0.25 + 0.95 * pulse);
    return (sat(fall) + seam) * sideFade(x, 0.18);
  },
  /**
   * Closing background: a thin price line climbing from the bottom-left corner to the top-right, drawn in dots, with
   * a faint area fill under it. Light runs up the line and its tip glows like a live price.
   */
  chart: (x, y, t) => {
    // Vertical band the line covers within this column (handles steep, jagged segments).
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = -2; i <= 2; i++) {
      const v = chartY(x + i * 0.0022);
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const d = y < lo ? lo - y : y > hi ? y - hi : 0;
    const pulse = travel(x, t, 0.12, 0, 0.06) + travel(x, t, 0.12, 0.8, 0.06);
    const line = gauss(d, 0.0065) * (0.82 + 0.9 * pulse);
    const halo = gauss(d, 0.03) * (0.32 + 0.45 * pulse);
    const yc = (lo + hi) / 2;
    const area = y > yc ? 0.3 * Math.max(0, 1 - (y - yc) / 0.45) * (0.75 + 0.35 * drift(x, y, t)) : 0;
    const tip = gauss(Math.hypot((x - 0.965) * 1.6, y - chartY(0.965)), 0.03) * (0.8 + 0.4 * Math.sin(t * 2.4));
    const fade = smooth(0, 0.04, x) * smooth(0, 0.025, 1 - x) * smooth(0, 0.04, y) * smooth(1, 0.9, y);
    return (sat(halo + area) + line * 1.1 + tip) * fade;
  },
};

/** Cheap per-cell hash for the sparkle; stable for a given cell and frame. */
const hash = (a: number, b: number, c: number) => {
  let h = (a * 374761393 + b * 668265263 + c * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

function paletteName(canvas: HTMLCanvasElement): string {
  try {
    const q = new URLSearchParams(location.search).get("dither");
    if (q && PALETTES[q]) return q;
  } catch {
    /* no location */
  }
  return canvas.dataset.palette && PALETTES[canvas.dataset.palette] ? canvas.dataset.palette : "graphite";
}

export function mountDither(canvas: HTMLCanvasElement): void {
  const field = FIELDS[canvas.dataset.dither ?? ""];
  const box = canvas.parentElement;
  if (!field || !box) return;
  const strength = Number(canvas.dataset.strength ?? 1);
  const ramp = PALETTES[paletteName(canvas)]!.map((h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)] as const);
  const ctx = canvas.getContext("2d")!;
  const scope = canvas.closest("section") ?? box;
  const clearEls = [...scope.querySelectorAll<HTMLElement>("[data-dither-clear]")];
  const still = reduced();
  const pointerOn = !still && finePointer() && canvas.dataset.pointer !== "off";
  let cols = 0;
  let rows = 0;
  let cell = 7;
  let img: ImageData | null = null;
  let blocked = new Uint8Array(0);
  let dim = new Float32Array(0);
  const dimEls = [...scope.querySelectorAll<HTMLElement>("[data-dither-dim]")];
  // Pointer light, in cells, eased towards the pointer so it trails a little.
  const ptr = { x: -1e4, y: -1e4, tx: -1e4, ty: -1e4, on: 0, target: 0 };
  // The layer's live input, eased towards data-k so shape changes morph instead of jumping.
  const kTarget = () => Number(canvas.dataset.k ?? 1);
  let kNow = kTarget();

  const layout = () => {
    const w = box.clientWidth;
    const h = box.clientHeight;
    cell = w < 640 ? 6 : 7;
    cols = Math.max(1, Math.ceil(w / cell));
    rows = Math.max(1, Math.ceil(h / cell));
    canvas.width = cols;
    canvas.height = rows;
    canvas.style.width = `${cols * cell}px`;
    canvas.style.height = `${rows * cell}px`;
    canvas.style.setProperty("--cell", `${cell}px`);
    img = ctx.createImageData(cols, rows);
    blocked = new Uint8Array(cols * rows);
    const b = box.getBoundingClientRect();
    for (const el of clearEls) {
      const r = el.getBoundingClientRect();
      const c0 = Math.max(0, Math.floor((r.left - b.left - 10) / cell));
      const c1 = Math.min(cols - 1, Math.ceil((r.right - b.left + 10) / cell));
      const r0 = Math.max(0, Math.floor((r.top - b.top - 10) / cell));
      const r1 = Math.min(rows - 1, Math.ceil((r.bottom - b.top + 10) / cell));
      for (let y = r0; y <= r1; y++) for (let x = c0; x <= c1; x++) blocked[y * cols + x] = 1;
    }
    // Behind marked text the dots stay but drop to a quarter, easing back over ~40 px around it.
    dim = new Float32Array(cols * rows).fill(1);
    const feather = 40;
    for (const el of dimEls) {
      const r = el.getBoundingClientRect();
      const L = r.left - b.left, T = r.top - b.top, R = r.right - b.left, B = r.bottom - b.top;
      for (let y = 0; y < rows; y++) {
        const py = y * cell + cell / 2;
        const dy = py < T ? T - py : py > B ? py - B : 0;
        if (dy > feather) continue;
        for (let x = 0; x < cols; x++) {
          const px = x * cell + cell / 2;
          const dx = px < L ? L - px : px > R ? px - R : 0;
          const dd = Math.hypot(dx, dy);
          if (dd > feather) continue;
          const k = 0.25 + 0.75 * (dd / feather);
          const i = y * cols + x;
          if (k < dim[i]!) dim[i] = k;
        }
      }
    }
  };

  const draw = (t: number) => {
    if (!img || !cols || !rows) return;
    const d = img.data;
    const w = cols * cell;
    const h = rows * cell;
    const aspect = w / h;
    const frame = Math.floor(t * 10);
    const pr = 13; // pointer light radius in cells
    const usePtr = ptr.on > 0.01;
    for (let r = 0; r < rows; r++) {
      const y = (r * cell + cell / 2) / h;
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const o = i * 4;
        if (blocked[i]) {
          d[o + 3] = 0;
          continue;
        }
        let v = field((c * cell + cell / 2) / w, y, t, aspect, kNow) * strength * dim[i]!;
        if (usePtr) {
          const pd = ((c - ptr.x) ** 2 + (r - ptr.y) ** 2) / (pr * pr);
          if (pd < 4) v += 0.7 * ptr.on * Math.exp(-pd * 1.6);
        }
        if (!still && v > 0.04) {
          // Shimmer: every dot wobbles a little each frame, and now and then one flashes white.
          const s = hash(c, r, frame);
          v += (s - 0.5) * 0.2;
          if (s > 0.9984 && v > 0.35) v = 1.2;
        }
        if (v <= BAYER[(r & 7) * 8 + (c & 7)]!) {
          d[o + 3] = 0;
          continue;
        }
        const tone = ramp[v < 0.32 ? 0 : v < 0.55 ? 1 : v < 0.8 ? 2 : v < 1.02 ? 3 : 4]!;
        d[o] = tone[0];
        d[o + 1] = tone[1];
        d[o + 2] = tone[2];
        d[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  };

  let last = 0;
  new ResizeObserver(() => {
    layout();
    draw(last / 1000);
  }).observe(box);
  layout();
  draw(0);
  if (still) {
    new MutationObserver(() => {
      kNow = kTarget();
      draw(0);
    }).observe(canvas, { attributes: true, attributeFilter: ["data-k"] });
    return;
  }

  if (pointerOn) {
    const target = scope as HTMLElement;
    target.addEventListener("pointermove", (e) => {
      const b = box.getBoundingClientRect();
      ptr.tx = (e.clientX - b.left) / cell;
      ptr.ty = (e.clientY - b.top) / cell;
      if (ptr.x < -1e3) {
        ptr.x = ptr.tx;
        ptr.y = ptr.ty;
      }
      ptr.target = 1;
    });
    target.addEventListener("pointerleave", () => (ptr.target = 0));
  }

  // Desktops redraw at ~24 fps; phones and touch screens at ~15 fps to save battery.
  const step = finePointer() && window.innerWidth >= 900 ? 41 : 66;
  let prev = -1e9;
  visibleLoop(box, (t, dt) => {
    const k = Math.min(1, dt / 90);
    ptr.x += (ptr.tx - ptr.x) * k;
    ptr.y += (ptr.ty - ptr.y) * k;
    ptr.on += (ptr.target - ptr.on) * Math.min(1, dt / 220);
    kNow += (kTarget() - kNow) * Math.min(1, dt / 160);
    if (t - prev < step) return;
    prev = t;
    last = t;
    draw(t / 1000);
  });
}

export function mountAllDither(root: ParentNode = document): void {
  root.querySelectorAll<HTMLCanvasElement>("canvas[data-dither]").forEach(mountDither);
}
