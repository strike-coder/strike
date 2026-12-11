/**
 * Shared motion helpers for the landing page.
 * Every loop pauses off screen and in background tabs; callers check `reduced()` and render a still final state.
 */

export const reduced = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
export const finePointer = (): boolean => window.matchMedia("(pointer: fine)").matches;

export const clamp = (v: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, v));
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const mapRange = (v: number, a0: number, a1: number, b0: number, b1: number): number => b0 + ((v - a0) / (a1 - a0)) * (b1 - b0);

export const ease = {
  outCubic: (t: number): number => 1 - Math.pow(1 - t, 3),
  inOutCubic: (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
  outExpo: (t: number): number => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t)),
  outBack: (t: number): number => {
    const c1 = 1.4;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  },
  inOutSine: (t: number): number => -(Math.cos(Math.PI * t) - 1) / 2,
};

/** Seeded PRNG so every visitor sees the same illustrative paths. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal draws from a uniform source (Box–Muller). */
export function gauss(rand: () => number): () => number {
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const s = spare;
      spare = null;
      return s;
    }
    let u = 0;
    let v = 0;
    while (u === 0) u = rand();
    while (v === 0) v = rand();
    const m = Math.sqrt(-2 * Math.log(u));
    spare = m * Math.sin(2 * Math.PI * v);
    return m * Math.cos(2 * Math.PI * v);
  };
}

/** Calls `cb` once, the first time `el` enters the viewport. */
export function onEnter(el: Element, cb: () => void, rootMargin = "0px 0px -12% 0px"): () => void {
  const io = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io.disconnect();
        cb();
      }
    },
    { rootMargin },
  );
  io.observe(el);
  return () => io.disconnect();
}

export type Loop = { stop: () => void; readonly running: boolean };

/**
 * A requestAnimationFrame loop that runs only while `el` is near the viewport and the tab is visible.
 * `frame` receives the time since the loop started (ms, paused time excluded) and the frame delta (ms, capped).
 */
export function visibleLoop(el: Element, frame: (t: number, dt: number) => void, margin = "120px"): Loop {
  let visible = false;
  let raf = 0;
  let last = 0;
  let clock = 0;
  let stopped = false;
  const tick = (now: number): void => {
    const dt = last ? Math.min(50, now - last) : 16;
    last = now;
    clock += dt;
    frame(clock, dt);
    raf = requestAnimationFrame(tick);
  };
  const sync = (): void => {
    const run = visible && !document.hidden && !stopped;
    if (run && !raf) {
      last = 0;
      raf = requestAnimationFrame(tick);
    } else if (!run && raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  };
  const io = new IntersectionObserver(
    (entries) => {
      const e = entries[entries.length - 1];
      visible = e ? e.isIntersecting : false;
      sync();
    },
    { rootMargin: margin },
  );
  io.observe(el);
  document.addEventListener("visibilitychange", sync);
  return {
    stop() {
      stopped = true;
      io.disconnect();
      document.removeEventListener("visibilitychange", sync);
      sync();
    },
    get running() {
      return raf !== 0;
    },
  };
}

/** One-off tween; resolves when done. Not tied to visibility, so keep it short. */
export function tween(duration: number, update: (k: number) => void, easing: (t: number) => number = ease.outCubic): Promise<void> {
  return new Promise((resolve) => {
    if (duration <= 0 || reduced()) {
      update(1);
      resolve();
      return;
    }
    const start = performance.now();
    const step = (now: number): void => {
      const t = clamp((now - start) / duration);
      update(easing(t));
      if (t < 1) requestAnimationFrame(step);
      else resolve();
    };
    requestAnimationFrame(step);
  });
}

/** Counts a number up in an element's text. */
export function countTo(el: HTMLElement, to: number, format: (n: number) => string, duration = 900, from = 0): Promise<void> {
  return tween(duration, (k) => {
    el.textContent = format(lerp(from, to, k));
  });
}

export const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type ScrollHandler = () => void;
const scrollHandlers = new Set<ScrollHandler>();
let scrollQueued = false;
const flush = (): void => {
  scrollQueued = false;
  scrollHandlers.forEach((h) => h());
};
const queue = (): void => {
  if (!scrollQueued) {
    scrollQueued = true;
    requestAnimationFrame(flush);
  }
};

/** Batches scroll and resize work into one animation frame. */
export function onScroll(handler: ScrollHandler): () => void {
  if (scrollHandlers.size === 0) {
    window.addEventListener("scroll", queue, { passive: true });
    window.addEventListener("resize", queue);
  }
  scrollHandlers.add(handler);
  queue();
  return () => {
    scrollHandlers.delete(handler);
  };
}

/** Progress (0 → 1) of an element travelling through the viewport: 0 as its top meets the bottom edge, 1 as its bottom leaves the top. */
export function viewProgress(el: Element): number {
  const r = el.getBoundingClientRect();
  const vh = window.innerHeight;
  return clamp((vh - r.top) / (vh + r.height));
}

/** Sizes a canvas for the device pixel ratio and returns a 2D context in CSS pixels. */
export function fitCanvas(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

export const usd = (n: number, d = 2): string => `${n < 0 ? "−" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
export const signedUsd = (n: number, d = 2): string => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
