/**
 * "Live demo" engine console: each scenario replays as a timeline. The price draws in, the hedge and P&L follow the
 * model point by point, the risk bar crosses its bands and the engine log types each action as it happens.
 */
import { clamp, ease, lerp, reduced, signedUsd, visibleLoop } from "./motion";

type Point = { S: number; d: number; pnl: number; hedge: number; delta: number; risk: number };
type Scenario = { key: string; label: string; caption: string; pts: Point[]; range: [number, number]; gapAt: number; duration: number; log: { f: number; t: string }[] };

const VW = 600;
const VH = 180;
const HOLD = 1800;
let P_LO = 85;
let P_HI = 111;
const X = (i: number, n: number) => 10 + (i / (n - 1)) * (VW - 20);
const Y = (S: number) => 16 + ((P_HI - S) / (P_HI - P_LO)) * (VH - 32);

export function mountDemo(root: HTMLElement): void {
  const list = JSON.parse(root.dataset.scenarios ?? "[]") as Scenario[];
  if (!list.length) return;
  const one = <T extends Element>(sel: string) => root.querySelector<T>(sel)!;
  const tabs = [...root.querySelectorAll<HTMLButtonElement>("[data-tab]")];
  const progs = tabs.map((t) => t.querySelector<HTMLElement>("[data-tab-prog]"));
  const caption = one<HTMLElement>("[data-caption]");
  const pnlChip = one<HTMLElement>("[data-pnl]");
  const line = one<SVGPolylineElement>("[data-line]");
  const fill = one<SVGPathElement>("[data-fill]");
  const head = one<SVGCircleElement>("[data-head]");
  const headCore = one<SVGCircleElement>("[data-head-core]");
  const gapG = one<SVGGElement>("[data-gap]");
  const gapLine = one<SVGLineElement>("[data-gap-line]");
  const gapLabel = one<SVGTextElement>("[data-gap-label]");
  const dayEl = one<HTMLElement>("[data-day]");
  const hedgeEl = one<HTMLElement>("[data-hedge]");
  const hedgeNote = one<HTMLElement>("[data-hedge-note]");
  const riskEl = one<HTMLElement>("[data-risk]");
  const riskBar = one<HTMLElement>("[data-risk-bar]");
  const overrun = one<HTMLElement>("[data-overrun]");
  const bandTicks = [...root.querySelectorAll<HTMLElement>("[data-band-tick]")];
  const bandLabels = [...root.querySelectorAll<HTMLElement>("[data-band]")];
  const log = one<HTMLOListElement>("[data-log]");
  const live = one<HTMLElement>("[data-live]");
  const state = one<HTMLElement>("[data-state]");
  const stateDot = one<HTMLElement>("[data-state-dot]");

  const k = one<SVGLineElement>("[data-k]");
  const kLabel = one<SVGTextElement>("[data-k-label]");
  const checks = one<HTMLElement>("[data-checks]");
  const checkDot = one<HTMLElement>("[data-check-dot]");

  let idx = 0;
  let start = 0;
  let clock = 0;
  let paused = false;
  let shown = 0;
  const typing: { el: HTMLElement; text: string; at: number }[] = [];

  const stamp = (days: number) => {
    const d = Math.floor(days);
    const h = Math.floor((days - d) * 24);
    return `d${d} ${String(h).padStart(2, "0")}:00`;
  };

  function select(i: number, announce = false): void {
    idx = i;
    start = clock;
    shown = 0;
    typing.length = 0;
    log.replaceChildren();
    const s = list[i]!;
    [P_LO, P_HI] = s.range;
    const ky = Y(100);
    k.setAttribute("y1", String(ky));
    k.setAttribute("y2", String(ky));
    kLabel.setAttribute("y", String(ky - 6));
    caption.textContent = s.caption;
    if (announce) live.textContent = `${s.label}: ${s.caption}`;
    tabs.forEach((t, j) => t.setAttribute("aria-selected", String(j === i)));
    progs.forEach((p) => p?.style.setProperty("transform", "scaleX(0)"));
    gapG.setAttribute("opacity", "0");
    if (s.gapAt > 0) {
      const n = s.pts.length;
      const gx = (X(s.gapAt - 1, n) + X(s.gapAt, n)) / 2;
      gapLine.setAttribute("x1", String(gx));
      gapLine.setAttribute("x2", String(gx));
      gapLine.setAttribute("y1", String(Y(s.pts[s.gapAt - 1]!.S) - 8));
      gapLine.setAttribute("y2", String(Y(s.pts[s.gapAt]!.S) + 8));
      gapLabel.setAttribute("x", String(gx + 6));
      gapLabel.setAttribute("y", String((Y(s.pts[s.gapAt - 1]!.S) + Y(s.pts[s.gapAt]!.S)) / 2));
    }
  }

  function render(f: number): void {
    const s = list[idx]!;
    const n = s.pts.length;
    const pos = f * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(n - 1, lo + 1);
    const fr = pos - lo;
    const a = s.pts[lo]!;
    const b = s.pts[hi]!;
    const pts: string[] = [];
    for (let i = 0; i <= lo; i++) pts.push(`${X(i, n).toFixed(1)},${Y(s.pts[i]!.S).toFixed(1)}`);
    const hx = lerp(X(lo, n), X(hi, n), fr);
    const hy = Y(lerp(a.S, b.S, fr));
    if (fr > 0) pts.push(`${hx.toFixed(1)},${hy.toFixed(1)}`);
    line.setAttribute("points", pts.join(" "));
    fill.setAttribute("d", pts.length > 1 ? `M${pts.join(" L")} L${hx.toFixed(1)},${VH} L${X(0, n)},${VH} Z` : "");
    head.setAttribute("cx", hx.toFixed(1));
    head.setAttribute("cy", hy.toFixed(1));
    headCore.setAttribute("cx", hx.toFixed(1));
    headCore.setAttribute("cy", hy.toFixed(1));

    const closed = s.gapAt > 0 && pos >= s.gapAt;
    if (s.gapAt > 0) gapG.setAttribute("opacity", String(clamp((pos - (s.gapAt - 1)) * 2)));

    // Values follow the model point by point (a step after the gap: the close fills past the budget).
    const pnl = s.gapAt > 0 && hi === s.gapAt ? (fr > 0.5 ? b.pnl : a.pnl) : lerp(a.pnl, b.pnl, fr);
    const hedge = closed ? 0 : lerp(a.hedge, b.hedge, fr);
    const delta = lerp(a.delta, b.delta, fr);
    const risk = s.gapAt > 0 && hi === s.gapAt ? (fr > 0.5 ? b.risk : lerp(a.risk, 0.97, fr * 2)) : lerp(a.risk, b.risk, fr);

    pnlChip.textContent = `${signedUsd(pnl)} model`;
    pnlChip.className = `chip tabular-nums ${pnl >= 0 ? "chip-up" : risk >= 0.9 ? "chip-down" : "chip-warn"}`;
    hedgeEl.textContent = closed ? "0.00" : `${hedge >= 0 ? "+" : "−"}${Math.abs(hedge).toFixed(2)}`;
    hedgeNote.textContent = closed ? "closed reduce-only" : `Δ ${delta.toFixed(2)}`;
    riskEl.textContent = `${(risk * 100).toFixed(0)}%`;
    riskEl.style.color = risk >= 1 ? "var(--color-down)" : risk >= 0.7 ? "var(--color-warn)" : "";
    riskBar.style.width = `${Math.min(risk, 1) * 100}%`;
    riskBar.style.background = risk >= 0.9 ? "var(--color-down)" : risk >= 0.7 ? "var(--color-warn)" : "#ffffff";
    overrun.style.width = `${Math.max(0, risk - 1) * 100}%`;
    const days = lerp(a.d, b.d, fr);
    const nChecks = Math.floor((closed ? s.pts[s.gapAt]!.d : days) * 28_800);
    checks.textContent = closed ? `${nChecks.toLocaleString("en-US")} · closed` : nChecks.toLocaleString("en-US");
    checkDot.style.background = closed ? "var(--color-warn)" : risk >= 0.7 ? "var(--color-warn)" : "";
    [0.7, 0.9, 0.97].forEach((band, j) => {
      const on = risk >= band;
      const col = j === 2 ? "var(--color-down)" : "var(--color-warn)";
      bandTicks[j]?.style.setProperty("background", on ? col : "");
      bandLabels[j]?.style.setProperty("color", on ? col : "");
    });
    dayEl.textContent = `day ${days.toFixed(1)}`;
    state.textContent = closed ? "closed · floor" : "active";
    stateDot.style.background = closed ? "var(--color-warn)" : "";

    // Log lines arrive on cue and type themselves in.
    while (shown < s.log.length && s.log[shown]!.f <= f) {
      const entry = s.log[shown]!;
      const li = document.createElement("li");
      li.className = "flex gap-3";
      const ts = document.createElement("span");
      ts.className = "shrink-0 text-text-3";
      ts.textContent = stamp(entry.f * s.pts[n - 1]!.d);
      const msg = document.createElement("span");
      msg.className = entry.t.startsWith("settled") ? "text-up" : entry.t.startsWith("gap") || entry.t.startsWith("97%") ? "text-down" : "";
      li.append(ts, msg);
      log.append(li);
      typing.push({ el: msg, text: `› ${entry.t}`, at: clock });
      shown++;
    }
    for (let i = typing.length - 1; i >= 0; i--) {
      const ty = typing[i]!;
      const chars = Math.floor((clock - ty.at) / 14);
      ty.el.textContent = ty.text.slice(0, chars);
      if (chars >= ty.text.length) typing.splice(i, 1);
    }
  }

  function still(i: number): void {
    select(i);
    render(1);
    for (const ty of typing) ty.el.textContent = ty.text;
    typing.length = 0;
    progs[i]?.style.setProperty("transform", "scaleX(1)");
  }

  tabs.forEach((t, i) =>
    t.addEventListener("click", () => {
      if (reduced()) still(i);
      else select(i, true);
    }),
  );
  root.addEventListener("pointerenter", () => (paused = true));
  root.addEventListener("pointerleave", () => (paused = false));
  root.addEventListener("focusin", () => (paused = true));
  root.addEventListener("focusout", () => (paused = false));

  if (reduced()) {
    still(0);
    return;
  }
  select(0);
  render(0);
  visibleLoop(
    root,
    (t, dt) => {
      clock = t;
      if (paused) start += dt;
      const s = list[idx]!;
      const elapsed = clock - start;
      const f = clamp(elapsed / s.duration);
      render(ease.inOutSine(f));
      progs[idx]?.style.setProperty("transform", `scaleX(${clamp(elapsed / (s.duration + HOLD)).toFixed(3)})`);
      if (elapsed >= s.duration + HOLD) select((idx + 1) % list.length);
    },
    "-10%",
  );
}
