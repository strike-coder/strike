/**
 * Hero "outcome machine": simulated 7-day price paths run left to right; each one lands on the payoff curve at its
 * final price, so the viewer watches losses stop at the budget while gains stay open. Values come from the shared
 * pricing package (Black–Scholes, σ 80%, budget $100, floor close at 97% of the budget lost). No fees or funding.
 */
import { blackScholes } from "@strike/core";
import { clamp, ease, finePointer, fitCanvas, gauss, lerp, reduced, rng, signedUsd, visibleLoop } from "./motion";

const S0 = 100;
const K = 100;
const B = 100;
const SIGMA = 0.8;
const STEPS = 168; // hourly steps over 7 days
const HOURS_PER_YEAR = 8760;
const FLOOR_CLOSE = 0.97;
const PATH_MS = 2700;
const SPAWN_MS = 760;
const PER_SIDE = 14;
const SWITCH_MS = 1200;
const P_LO = 66;
const P_HI = 124;

const C = {
  text: "#f2f3f5",
  text2: "#9ba1ab",
  text3: "#767c88",
  up: "#3ddc97",
  down: "#ff6b6b",
  warn: "#f5b84b",
};
const MONO = '"Geist Mono Variable", ui-monospace, monospace';

type Side = "call" | "put";
type Kind = "floor" | "loss" | "gain";
type Path = {
  s: Float32Array;
  hedge: Float32Array;
  n: number;
  closed: boolean;
  pnl: number;
  kind: Kind;
  born: number;
  done: boolean;
};
type Outcome = { price: number; endIdx: number; pnl: number; kind: Kind; born: number };

const bs = (side: Side, spot: number, hoursLeft: number) =>
  blackScholes({ spot, strike: K, tau: hoursLeft / HOURS_PER_YEAR, sigma: SIGMA, isCall: side === "call" });
const Q: Record<Side, number> = { call: B / bs("call", S0, STEPS).value, put: B / bs("put", S0, STEPS).value };
const payoff = (side: Side, p: number) => Q[side] * (side === "call" ? Math.max(p - K, 0) : Math.max(K - p, 0)) - B;
const kindOf = (pnl: number): Kind => (pnl <= -FLOOR_CLOSE * B + 1e-9 ? "floor" : pnl < 0 ? "loss" : "gain");
const kindColor = (k: Kind) => (k === "gain" ? C.up : k === "loss" ? C.down : C.warn);

function simulate(side: Side, normal: () => number): Path {
  const s = new Float32Array(STEPS + 1);
  const hedge = new Float32Array(STEPS + 1);
  const q = Q[side];
  const dt = 1 / HOURS_PER_YEAR;
  const vol = SIGMA * Math.sqrt(dt);
  const drift = -0.5 * SIGMA * SIGMA * dt;
  s[0] = S0;
  hedge[0] = q * bs(side, S0, STEPS).delta;
  let n = STEPS;
  let closed = false;
  let pnl = 0;
  for (let i = 1; i <= STEPS; i++) {
    s[i] = s[i - 1]! * Math.exp(drift + vol * normal());
    const v = bs(side, s[i]!, STEPS - i);
    hedge[i] = q * v.delta;
    // The engine closes once the loss reaches 97% of the budget (model equity = q × option value).
    if (i < STEPS && q * v.value <= (1 - FLOOR_CLOSE) * B) {
      n = i;
      closed = true;
      pnl = q * v.value - B;
      break;
    }
  }
  if (!closed) pnl = payoff(side, s[STEPS]!);
  return { s, hedge, n, closed, pnl, kind: kindOf(pnl), born: 0, done: false };
}

/** Draws a path that stays on the chart (illustration only: extreme paths are redrawn, not clipped). */
function inView(side: Side, normal: () => number): Path {
  let p = simulate(side, normal);
  for (let k = 0; k < 30; k++) {
    let ok = true;
    for (let i = 0; i <= p.n; i++) if (p.s[i]! < P_LO + 6 || p.s[i]! > P_HI - 2) ok = false;
    if (ok) break;
    p = simulate(side, normal);
  }
  return p;
}

/** A cycle of paths with a readable mix of outcomes (seeded, so everyone sees the same replay). */
function cycle(side: Side, seed: number): Path[] {
  for (let attempt = 0; attempt < 40; attempt++) {
    const normal = gauss(rng(seed * 97 + attempt * 7919));
    const list = Array.from({ length: PER_SIDE }, () => inView(side, normal));
    const gains = list.filter((p) => p.kind === "gain").length;
    const floors = list.filter((p) => p.kind === "floor").length;
    const losses = list.filter((p) => p.kind === "loss").length;
    if (gains >= 4 && floors >= 4 && losses >= 1) {
      // Open each cycle on a gain so the first landing shows the open upside.
      const gi = list.findIndex((p) => p.kind === "gain");
      if (gi > 0) [list[0], list[gi]] = [list[gi]!, list[0]!];
      return list;
    }
  }
  const normal = gauss(rng(seed));
  return Array.from({ length: PER_SIDE }, () => inView(side, normal));
}

export function mountHero(root: HTMLElement): void {
  const canvas = root.querySelector<HTMLCanvasElement>("[data-canvas]");
  if (!canvas) return;
  const $ = <T extends Element>(sel: string) => root.querySelector<T>(sel);
  const dirChip = $<HTMLElement>("[data-dir]");
  const statN = $<HTMLElement>('[data-stat="n"]');
  const statWorst = $<HTMLElement>('[data-stat="worst"]');
  const statBest = $<HTMLElement>('[data-stat="best"]');
  const hedgeVal = $<HTMLElement>("[data-hedge-val]");
  const hedgeNote = $<HTMLElement>("[data-hedge-note]");
  const hedgeSpark = $<SVGPolylineElement>("[data-hedge-spark]");
  const tilt = $<HTMLElement>("[data-tilt]");
  const floats = [...root.querySelectorAll<HTMLElement>("[data-depth]")];

  let side: Side = "call";
  let seed = 1;
  let queue = cycle(side, seed);
  let paths: Path[] = [];
  let outcomes: Outcome[] = [];
  let nextSpawn = 0;
  let switchAt = -1;
  let floorGlow = 0;
  let calloutAt = -1;
  let pointer: { x: number; y: number } | null = null;
  let worst = Number.POSITIVE_INFINITY;
  let best = Number.NEGATIVE_INFINITY;
  let shownHedge = Number.NaN;

  // Layout in CSS pixels, recomputed on resize.
  let W = 0;
  let H = 0;
  let ctx: CanvasRenderingContext2D;
  let tx0 = 0;
  let tx1 = 0;
  let px0 = 0;
  let px1 = 0;
  let top = 0;
  let bot = 0;
  const VMIN = -1.32 * B;
  const VMAX = Math.max(Q.call, Q.put) * (P_HI - K) - B;
  let staticLayer: HTMLCanvasElement | null = null;

  const xt = (i: number) => tx0 + (i / STEPS) * (tx1 - tx0);
  const yp = (p: number) => top + ((P_HI - clamp(p, P_LO, P_HI)) / (P_HI - P_LO)) * (bot - top);
  const xv = (v: number) => px0 + ((clamp(v, VMIN, VMAX) - VMIN) / (VMAX - VMIN)) * (px1 - px0);
  const priceAt = (y: number) => P_HI - ((y - top) / (bot - top)) * (P_HI - P_LO);

  function layout(): void {
    const fit = fitCanvas(canvas!);
    ctx = fit.ctx;
    W = fit.w;
    H = fit.h;
    const narrow = W < 420;
    tx0 = narrow ? 30 : 38;
    tx1 = Math.round(W * (narrow ? 0.6 : 0.63));
    px0 = tx1 + (narrow ? 12 : 18);
    px1 = W - (narrow ? 10 : 14);
    top = 30;
    bot = H - 28;
    drawStatic();
  }

  function drawStatic(): void {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    staticLayer = staticLayer ?? document.createElement("canvas");
    staticLayer.width = Math.round(W * dpr);
    staticLayer.height = Math.round(H * dpr);
    const g = staticLayer.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    // Dot grid in both panels.
    g.fillStyle = "rgba(255,255,255,0.07)";
    for (let x = tx0; x <= tx1; x += 16) for (let y = top; y <= bot; y += 16) g.fillRect(Math.round(x), Math.round(y), 1, 1);
    for (let x = px0; x <= px1; x += 16) for (let y = top; y <= bot; y += 16) g.fillRect(Math.round(x), Math.round(y), 1, 1);
    // Panel divider and the expiry edge of the time panel.
    g.strokeStyle = "rgba(255,255,255,0.08)";
    g.setLineDash([]);
    g.beginPath();
    g.moveTo(tx1 + 0.5, top - 10);
    g.lineTo(tx1 + 0.5, bot + 6);
    g.stroke();
    // Zero-P&L line in the payoff panel.
    g.strokeStyle = "rgba(255,255,255,0.12)";
    g.beginPath();
    g.moveTo(Math.round(xv(0)) + 0.5, top - 4);
    g.lineTo(Math.round(xv(0)) + 0.5, bot);
    g.stroke();
    // Axis labels.
    g.font = `500 10px ${MONO}`;
    g.fillStyle = C.text3;
    g.textBaseline = "middle";
    g.textAlign = "right";
    for (const p of [90, 110, 120]) g.fillText(String(p), tx0 - 7, yp(p));
    g.textBaseline = "alphabetic";
    g.textAlign = "right";
    g.fillText("7d", tx1 - 2, H - 9);
    g.textAlign = "left";
    g.fillText("0", xv(0) + 4, H - 9);
    g.fillStyle = C.text2;
    g.textAlign = "right";
    g.fillText(W < 420 ? "paths · σ 80%" : "price paths · σ 80% · 7 days", tx1 - 2, 16);
    g.fillText(W < 420 ? "P&L" : "P&L at expiry", px1, 16);
  }

  function frameCurve(sideFrom: Side, sideTo: Side, m: number, alpha: number): void {
    ctx.beginPath();
    for (let i = 0; i <= 92; i++) {
      const p = P_LO + ((P_HI - P_LO) * i) / 92;
      const x = lerp(xv(payoff(sideFrom, p)), xv(payoff(sideTo, p)), m);
      const y = yp(p);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = `rgba(242,243,245,${0.95 * alpha})`;
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.stroke();
  }

  function drawPath(p: Path, upto: number, alpha: number, width: number): void {
    const last = Math.min(p.n, Math.floor(upto));
    ctx.beginPath();
    ctx.moveTo(xt(0), yp(p.s[0]!));
    for (let i = 1; i <= last; i++) ctx.lineTo(xt(i), yp(p.s[i]!));
    const frac = upto - last;
    if (frac > 0 && last < p.n) ctx.lineTo(xt(last + frac), yp(lerp(p.s[last]!, p.s[last + 1]!, frac)));
    ctx.strokeStyle = `rgba(242,243,245,${alpha})`;
    ctx.lineWidth = width;
    ctx.stroke();
  }

  function glowDot(x: number, y: number, color: string, r: number, a: number): void {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r * 4);
    g.addColorStop(0, color);
    g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.globalAlpha = 0.35 * a;
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r * 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = a;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  function cross(x: number, y: number, a: number): void {
    ctx.strokeStyle = `rgba(245,184,75,${a})`;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x - 3.5, y - 3.5);
    ctx.lineTo(x + 3.5, y + 3.5);
    ctx.moveTo(x + 3.5, y - 3.5);
    ctx.lineTo(x - 3.5, y + 3.5);
    ctx.stroke();
  }

  function setSide(next: Side): void {
    side = next;
    if (dirChip) {
      dirChip.textContent = side === "call" ? "↑ Up · call" : "↓ Down · put";
      dirChip.className = `chip ${side === "call" ? "chip-up" : "chip-down"}`;
    }
    worst = Number.POSITIVE_INFINITY;
    best = Number.NEGATIVE_INFINITY;
    if (statN) statN.textContent = "0";
    if (statWorst) statWorst.textContent = "—";
    if (statBest) statBest.textContent = "—";
  }

  function land(o: Outcome): void {
    worst = Math.min(worst, o.pnl);
    best = Math.max(best, o.pnl);
    if (statN) statN.textContent = String(outcomes.length);
    if (statWorst) statWorst.textContent = signedUsd(worst);
    if (statBest) statBest.textContent = signedUsd(best);
    if (o.kind === "floor") {
      floorGlow = 1;
      if (calloutAt < 0) calloutAt = o.born + 520;
    }
  }

  function updateHedge(p: Path | undefined, upto: number): void {
    if (!p || !hedgeVal) return;
    const i = Math.min(p.n, upto);
    const lo = Math.floor(i);
    const v = lerp(p.hedge[lo]!, p.hedge[Math.min(p.n, lo + 1)]!, i - lo);
    if (Number.isNaN(shownHedge) || Math.abs(v - shownHedge) >= 0.01) {
      shownHedge = v;
      hedgeVal.textContent = `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}`;
      hedgeVal.style.color = v >= 0 ? C.up : C.down;
    }
    if (hedgeNote) hedgeNote.textContent = side === "call" ? "engine · long perp" : "engine · short perp";
    if (hedgeSpark) {
      const n = Math.max(1, Math.floor(i));
      const pts: string[] = [];
      const max = Q[side];
      for (let k = 0; k <= n; k += 2) pts.push(`${((k / STEPS) * 160).toFixed(1)},${(30 - (Math.abs(p.hedge[k]!) / max) * 28).toFixed(1)}`);
      hedgeSpark.setAttribute("points", pts.join(" "));
      hedgeSpark.setAttribute("stroke", side === "call" ? C.up : C.down);
    }
  }

  function render(t: number): void {
    ctx.clearRect(0, 0, W, H);
    if (staticLayer) ctx.drawImage(staticLayer, 0, 0, W, H);

    // Switching direction: fade the old cycle out while the curve morphs to the new shape.
    let m = 0;
    let fade = 1;
    let from: Side = side;
    let to: Side = side;
    if (switchAt >= 0) {
      const k = clamp((t - switchAt) / SWITCH_MS);
      from = side;
      to = side === "call" ? "put" : "call";
      m = ease.inOutCubic(clamp((k - 0.25) / 0.75));
      fade = 1 - clamp(k / 0.35);
    }

    // Strike line across both panels.
    const ky = Math.round(yp(K)) + 0.5;
    ctx.setLineDash([2, 4]);
    ctx.strokeStyle = "rgba(242,243,245,0.32)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(tx0, ky);
    ctx.lineTo(px1, ky);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.font = `500 10px ${MONO}`;
    ctx.fillStyle = "rgba(242,243,245,0.7)";
    ctx.textAlign = "right";
    ctx.fillText("K", tx0 - 7, ky + 3.5);

    // Budget floor: the left wall of the payoff panel, brighter when an outcome lands on it.
    const fx = Math.round(xv(-B)) + 0.5;
    floorGlow = Math.max(0, floorGlow - 0.018);
    ctx.setLineDash([3, 4]);
    ctx.strokeStyle = `rgba(245,184,75,${0.45 + 0.5 * floorGlow})`;
    ctx.lineWidth = 1 + floorGlow;
    ctx.beginPath();
    ctx.moveTo(fx, top - 4);
    ctx.lineTo(fx, bot);
    ctx.stroke();
    ctx.setLineDash([]);
    if (floorGlow > 0.02) {
      const g = ctx.createLinearGradient(fx - 14, 0, fx + 14, 0);
      g.addColorStop(0, "rgba(245,184,75,0)");
      g.addColorStop(0.5, `rgba(245,184,75,${0.16 * floorGlow})`);
      g.addColorStop(1, "rgba(245,184,75,0)");
      ctx.fillStyle = g;
      ctx.fillRect(fx - 14, top - 4, 28, bot - top + 4);
    }
    ctx.fillStyle = C.warn;
    ctx.textAlign = "left";
    ctx.fillText(`floor −$${B}`, fx + 5, bot - 6);

    frameCurve(from, to, m, 1);

    // Callout in the payoff panel's empty quadrant once the first outcome hits the floor.
    if (calloutAt >= 0 && t >= calloutAt) {
      const a = clamp((t - calloutAt) / 500) * fade;
      const below = side === "call";
      const cy = below ? ky + 26 : ky - 34;
      ctx.globalAlpha = a;
      ctx.font = `500 10px ${MONO}`;
      ctx.fillStyle = C.warn;
      ctx.textAlign = "left";
      const narrow = px1 - fx < 150;
      ctx.fillText(narrow ? "← loss stops" : "← loss stops at", fx + 8, cy);
      ctx.fillStyle = "rgba(245,184,75,0.75)";
      ctx.fillText(narrow ? "   at $100" : "   your $100 budget", fx + 8, cy + 13);
      ctx.globalAlpha = 1;
    }

    // "Now": every path starts at spot 100.
    const pulse = 0.5 + 0.5 * Math.sin(t / 380);
    glowDot(xt(0), yp(S0), C.text, 2.6 + pulse * 0.6, 0.9);

    // Finished paths stay as a faint fan for the rest of the cycle.
    for (const p of paths) {
      if (!p.done) continue;
      drawPath(p, p.n, 0.13 * fade, 1);
      if (p.closed) cross(xt(p.n), yp(p.s[p.n]!), 0.75 * fade);
    }
    // Paths in flight, with a glowing head.
    let newest: Path | undefined;
    let newestUpto = 0;
    for (const p of paths) {
      if (p.done) continue;
      const k = clamp((t - p.born) / PATH_MS);
      const upto = ease.inOutSine(k) * STEPS;
      if (upto >= p.n) {
        p.done = true;
        const o: Outcome = { price: p.s[p.n]!, endIdx: p.n, pnl: p.pnl, kind: p.kind, born: t };
        outcomes.push(o);
        land(o);
        drawPath(p, p.n, 0.13 * fade, 1);
        continue;
      }
      drawPath(p, upto, 0.92 * fade, 1.5);
      const lo = Math.floor(upto);
      const hx = xt(upto);
      const hy = yp(lerp(p.s[lo]!, p.s[Math.min(p.n, lo + 1)]!, upto - lo));
      glowDot(hx, hy, C.text, 2.2, fade);
      newest = p;
      newestUpto = upto;
    }
    updateHedge(newest, newestUpto);

    // Outcomes travel from the path's end to the payoff curve, then stay as coloured dots on it.
    for (const o of outcomes) {
      const k = clamp((t - o.born) / 520);
      const y = yp(o.price);
      const x0 = xt(o.endIdx);
      const x1 = xv(o.pnl);
      const color = kindColor(o.kind);
      if (k < 1) {
        const x = lerp(x0, x1, ease.outCubic(k));
        ctx.strokeStyle = color;
        ctx.globalAlpha = 0.5 * (1 - k) * fade;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.max(x0, x - 40), y);
        ctx.lineTo(x, y);
        ctx.stroke();
        ctx.globalAlpha = 1;
        glowDot(x, y, color, 2.4, fade);
      } else {
        const age = t - o.born - 520;
        if (age < 700) {
          const r = 3 + (age / 700) * 12;
          ctx.strokeStyle = color;
          ctx.globalAlpha = 0.5 * (1 - age / 700) * fade;
          ctx.beginPath();
          ctx.arc(x1, y, r, 0, Math.PI * 2);
          ctx.stroke();
          ctx.globalAlpha = 1;
        }
        glowDot(x1, y, color, 2.4, (age < 1400 ? 1 : 0.6) * fade);
      }
    }

    // Pointer guide: read the expiry P&L at any price.
    if (pointer && pointer.y >= top && pointer.y <= bot && pointer.x >= tx0 - 30 && switchAt < 0) {
      const p = priceAt(pointer.y);
      const v = payoff(side, p);
      const y = Math.round(pointer.y) + 0.5;
      ctx.strokeStyle = "rgba(255,255,255,0.28)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(tx0, y);
      ctx.lineTo(px1, y);
      ctx.stroke();
      const cx = xv(v);
      glowDot(cx, y, kindColor(kindOf(v)), 3.2, 1);
      const label = `S ${p.toFixed(1)} → ${v <= -B + 0.005 ? `−$${B} (floor)` : signedUsd(v, 0)}`;
      ctx.font = `500 10.5px ${MONO}`;
      const tw = ctx.measureText(label).width + 14;
      const lx = clamp(tx0 + 6, 0, W - tw - 4);
      const ly = y - 22 < top ? y + 8 : y - 22;
      ctx.fillStyle = "rgba(14,16,19,0.92)";
      ctx.strokeStyle = "rgba(255,255,255,0.16)";
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(lx, ly, tw, 18, 5);
      else ctx.rect(lx, ly, tw, 18);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = C.text;
      ctx.textAlign = "left";
      ctx.fillText(label, lx + 7, ly + 12.5);
    }
  }

  function step(t: number): void {
    if (switchAt >= 0) {
      if (t - switchAt >= SWITCH_MS) {
        switchAt = -1;
        setSide(side === "call" ? "put" : "call");
        seed += 1;
        queue = cycle(side, seed);
        paths = [];
        outcomes = [];
        calloutAt = -1;
        nextSpawn = t + 200;
      }
    } else if (queue.length && t >= nextSpawn) {
      const p = queue.shift()!;
      p.born = t;
      paths.push(p);
      nextSpawn = t + SPAWN_MS;
    } else if (!queue.length && paths.every((p) => p.done) && outcomes.length >= PER_SIDE) {
      const lastLanding = outcomes[outcomes.length - 1]!.born;
      if (t - lastLanding > 2600) switchAt = t;
    }
    render(t);
  }

  // Depth: the frame tilts toward the pointer and the floating cards drift at their own depths.
  let rx = 0;
  let ry = 0;
  let trx = 0;
  let try_ = 0;
  function applyTilt(): void {
    rx = lerp(rx, trx, 0.08);
    ry = lerp(ry, try_, 0.08);
    if (tilt) tilt.style.transform = `perspective(1400px) rotateX(${rx.toFixed(3)}deg) rotateY(${ry.toFixed(3)}deg)`;
    for (const f of floats) {
      const d = Number(f.dataset.depth) || 1;
      f.style.transform = `translate3d(${(ry * d * 3).toFixed(2)}px, ${(-rx * d * 3).toFixed(2)}px, 0)`;
    }
  }

  layout();
  new ResizeObserver(() => {
    layout();
    if (reduced()) renderStill();
  }).observe(canvas);
  document.fonts?.ready.then(() => {
    drawStatic();
    if (reduced()) renderStill();
  });

  function renderStill(): void {
    paths = queue.map((p) => ({ ...p, done: true }));
    outcomes = paths.map((p) => ({ price: p.s[p.n]!, endIdx: p.n, pnl: p.pnl, kind: p.kind, born: -1e6 }));
    worst = Math.min(...outcomes.map((o) => o.pnl));
    best = Math.max(...outcomes.map((o) => o.pnl));
    if (statN) statN.textContent = String(outcomes.length);
    if (statWorst) statWorst.textContent = signedUsd(worst);
    if (statBest) statBest.textContent = signedUsd(best);
    render(0);
  }

  setSide("call");
  if (reduced()) {
    renderStill();
    return;
  }

  canvas.addEventListener("pointermove", (e) => {
    const r = canvas.getBoundingClientRect();
    pointer = { x: e.clientX - r.left, y: e.clientY - r.top };
  });
  canvas.addEventListener("pointerleave", () => (pointer = null));

  const tiltOn = finePointer() && !!tilt;
  if (tiltOn) {
    root.addEventListener("pointermove", (e) => {
      const r = root.getBoundingClientRect();
      const nx = clamp((e.clientX - r.left) / r.width) * 2 - 1;
      const ny = clamp((e.clientY - r.top) / r.height) * 2 - 1;
      try_ = nx * 4.5;
      trx = -ny * 3.5;
    });
    root.addEventListener("pointerleave", () => {
      trx = 0;
      try_ = 0;
    });
  }

  visibleLoop(root, (t) => {
    step(t);
    if (tiltOn) applyTilt();
  });
}

