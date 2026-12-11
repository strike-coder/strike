/**
 * "How it works" network map. Scrolling picks the step; each step then loops its own flow on the map:
 * a signed quote travels to the wallet, USDC funds the account and escrow, the engine trades the hedge on HyperCore,
 * and settlement sends equity home while the fee batch goes to Elysium.
 */
import { clamp, ease, onScroll, reduced, visibleLoop } from "./motion";

const NAMES = ["Quote", "Fund", "Hedge", "Settle"];
const SVGNS = "http://www.w3.org/2000/svg";

type Flow = { edge: string; dir: 1 | -1; from: number; to: number; rate: number; color: string; dur: number };
type Step = { nodes: string[]; edges: string[]; period: number; flows: Flow[] };

const W = "#f2f3f5";
const G = "#3ddc97";
const STEPS: Step[] = [
  { nodes: ["api", "wallet"], edges: ["api-wallet"], period: 3800, flows: [] },
  {
    nodes: ["wallet", "acct", "escrow"],
    edges: ["wallet-acct", "wallet-escrow"],
    period: 4000,
    flows: [
      { edge: "wallet-acct", dir: 1, from: 0, to: 2300, rate: 9, color: W, dur: 650 },
      { edge: "wallet-escrow", dir: 1, from: 250, to: 2100, rate: 3.2, color: W, dur: 1100 },
    ],
  },
  {
    nodes: ["acct", "core"],
    edges: ["acct-core"],
    period: 3200,
    flows: [
      { edge: "acct-core", dir: 1, from: 0, to: 1300, rate: 6, color: W, dur: 600 },
      { edge: "acct-core", dir: -1, from: 1500, to: 2800, rate: 6, color: G, dur: 600 },
    ],
  },
  {
    nodes: ["wallet", "acct", "core", "escrow", "ely"],
    edges: ["wallet-acct", "acct-core", "escrow-acct", "escrow-ely"],
    period: 4400,
    flows: [
      { edge: "acct-core", dir: -1, from: 0, to: 900, rate: 8, color: W, dur: 600 },
      { edge: "wallet-acct", dir: -1, from: 900, to: 2900, rate: 10, color: G, dur: 650 },
      { edge: "escrow-acct", dir: 1, from: 1200, to: 2400, rate: 3, color: W, dur: 600 },
      { edge: "escrow-ely", dir: 1, from: 1900, to: 3600, rate: 4.5, color: W, dur: 650 },
    ],
  },
];

type Particle = { el: SVGCircleElement; path: SVGPathElement; len: number; dir: 1 | -1; born: number; dur: number };

export function mountHowItWorks(root: HTMLElement): void {
  const stage = root.querySelector<HTMLElement>("[data-stage]")!;
  const map = root.querySelector<SVGSVGElement>("[data-map]")!;
  const label = root.querySelector<HTMLElement>("[data-step-label]")!;
  const segs = [...root.querySelectorAll<HTMLElement>("[data-seg] > i")];
  const stepsEls = [...root.querySelectorAll<HTMLElement>("[data-step]")];
  const rail = root.querySelector<HTMLElement>("[data-rail]");
  const nodes = new Map([...map.querySelectorAll<SVGGElement>("[data-node]")].map((g) => [g.dataset.node!, g]));
  const edges = new Map([...map.querySelectorAll<SVGPathElement>("[data-edge]")].map((p) => [p.dataset.edge!, p]));
  const lens = new Map([...edges].map(([k, p]) => [k, p.getTotalLength()]));
  const val = (k: string) => map.querySelector<SVGTextElement>(`[data-v="${k}"]`)!;
  const ticket = map.querySelector<SVGGElement>("[data-ticket]")!;
  const ticketTtl = map.querySelector<SVGTextElement>("[data-ticket-ttl]")!;
  const ticketRing = map.querySelector<SVGCircleElement>("[data-ticket-ring]")!;
  const sig = map.querySelector<SVGGElement>("[data-sig]")!;
  const sigPath = map.querySelector<SVGPathElement>("[data-sig-path]")!;
  const radar = map.querySelector<SVGCircleElement>("[data-radar]")!;
  const bars = [...map.querySelectorAll<SVGRectElement>("[data-core-bars] rect")];
  const pLayer = map.querySelector<SVGGElement>("[data-particles]")!;
  const units = Number((val("api").textContent ?? "").split("q ")[1]) || 22.64;

  let active = -1;
  let stepStart = 0;
  let clock = 0;
  const particles: Particle[] = [];
  const spawnDebt = new Map<Flow, number>();

  function setStep(i: number): void {
    if (i === active) return;
    active = i;
    stepStart = clock;
    const s = STEPS[i]!;
    label.textContent = `0${i + 1} / 04 · ${NAMES[i]}`;
    nodes.forEach((g, k) => g.classList.toggle("on", s.nodes.includes(k)));
    edges.forEach((p, k) => p.classList.toggle("on", s.edges.includes(k)));
    stepsEls.forEach((el, j) => el.classList.toggle("is-active", j === i));
    segs.forEach((seg, j) => (seg.style.transform = `scaleX(${j < i ? 1 : 0})`));
    particles.splice(0).forEach((p) => p.el.remove());
    spawnDebt.clear();
    ticket.setAttribute("opacity", "0");
    sig.setAttribute("opacity", "0");
    radar.setAttribute("opacity", "0");
    val("acct").textContent = ["empty", "funding…", "hedging", "settling"][i]!;
    val("escrow").textContent = i === 0 ? "$0.00" : "$3.17";
    val("wallet").textContent = "";
    val("ely").textContent = i === 3 ? "80% · 20%" : "";
    if (reduced()) still(i);
  }

  /** The final frame of each step, for reduced motion. */
  function still(i: number): void {
    if (i === 0) {
      const p = edges.get("api-wallet")!.getPointAtLength(lens.get("api-wallet")!);
      ticket.setAttribute("transform", `translate(${p.x} ${p.y - 26})`);
      ticket.setAttribute("opacity", "1");
      sig.setAttribute("opacity", "1");
      sigPath.style.strokeDashoffset = "0";
    }
    if (i === 1) val("acct").textContent = "quote authorized ✓";
    if (i === 2) val("acct").textContent = `+${units.toFixed(2)} · floor ok`;
    if (i === 3) {
      val("acct").textContent = "settled";
      val("wallet").textContent = "+ USDC equity";
    }
    segs.forEach((seg, j) => (seg.style.transform = `scaleX(${j <= i ? 1 : 0})`));
  }

  function spawn(f: Flow): void {
    const path = edges.get(f.edge)!;
    const el = document.createElementNS(SVGNS, "circle");
    el.setAttribute("r", "2.6");
    el.setAttribute("fill", f.color);
    pLayer.append(el);
    particles.push({ el, path, len: lens.get(f.edge)!, dir: f.dir, born: clock, dur: f.dur });
  }

  function frame(t: number, dt: number): void {
    clock = t;
    if (active < 0) return;
    const s = STEPS[active]!;
    const local = (t - stepStart) % s.period;
    const k = local / s.period;
    segs[active]?.style.setProperty("transform", `scaleX(${k.toFixed(3)})`);

    // Particle flows.
    for (const f of s.flows) {
      if (local < f.from || local > f.to) continue;
      const debt = (spawnDebt.get(f) ?? 0) + (f.rate * dt) / 1000;
      const n = Math.floor(debt);
      for (let j = 0; j < n; j++) spawn(f);
      spawnDebt.set(f, debt - n);
    }
    for (let j = particles.length - 1; j >= 0; j--) {
      const p = particles[j]!;
      const u = (t - p.born) / p.dur;
      if (u >= 1) {
        p.el.remove();
        particles.splice(j, 1);
        continue;
      }
      const e = ease.inOutSine(u);
      const pt = p.path.getPointAtLength(p.len * (p.dir === 1 ? e : 1 - e));
      p.el.setAttribute("cx", pt.x.toFixed(1));
      p.el.setAttribute("cy", pt.y.toFixed(1));
      p.el.setAttribute("opacity", (Math.sin(u * Math.PI) * 0.95).toFixed(2));
    }

    if (active === 0) {
      // The quote travels from the API to the wallet, then its 90-second deadline runs down.
      const travel = clamp((local - 150) / 1100);
      const path = edges.get("api-wallet")!;
      const pt = path.getPointAtLength(lens.get("api-wallet")! * ease.inOutCubic(travel));
      const lift = travel >= 1 ? -26 : 0;
      ticket.setAttribute("transform", `translate(${pt.x.toFixed(1)} ${(pt.y + lift * ease.outCubic(clamp((local - 1250) / 300))).toFixed(1)})`);
      ticket.setAttribute("opacity", String(clamp(local / 200) * (1 - clamp((local - 3500) / 250))));
      const ttl = clamp((local - 1300) / 2200);
      ticketTtl.textContent = `${Math.round(90 * (1 - ttl))} s`;
      ticketRing.setAttribute("stroke-dashoffset", (50.3 * ttl).toFixed(1));
      sig.setAttribute("opacity", String(clamp((local - 1350) / 200) * (1 - clamp((local - 3500) / 250))));
      sigPath.style.strokeDashoffset = String(1 - ease.outCubic(clamp((local - 1350) / 600)));
      val("api").textContent = local < 1200 ? "pricing…" : `σ 80% · q ${units.toFixed(2)}`;
    } else if (active === 1) {
      const fund = ease.outCubic(clamp(local / 2500));
      val("acct").textContent = local < 2700 ? `funded $${(219.32 * fund).toFixed(2)}` : "quote authorized ✓";
      val("escrow").textContent = `$${(3.17 * ease.outCubic(clamp((local - 250) / 2100))).toFixed(2)} escrowed`;
      val("wallet").textContent = `−$${(222.49 * fund).toFixed(2)}`;
    } else if (active === 2) {
      // Hedge size follows a wandering price; the floor check pulses on the account.
      const wave = Math.sin(t / 520) * 0.5 + Math.sin(t / 1270) * 0.5;
      bars.forEach((b, j) => {
        const h = 6 + (0.5 + 0.5 * Math.sin(t / 300 + j * 0.9 + wave)) * 12;
        b.setAttribute("height", h.toFixed(1));
        b.setAttribute("y", (194 - h).toFixed(1));
      });
      const hedge = units * (0.52 + 0.08 * wave);
      val("acct").textContent = `+${hedge.toFixed(2)} · floor ok`;
      const r = (t % 1100) / 1100;
      radar.setAttribute("r", (34 + r * 40).toFixed(1));
      radar.setAttribute("opacity", ((1 - r) * 0.45).toFixed(2));
    } else if (active === 3) {
      bars.forEach((b, j) => {
        const h = Math.max(2, (1 - clamp(local / 900)) * (6 + j));
        b.setAttribute("height", h.toFixed(1));
        b.setAttribute("y", (194 - h).toFixed(1));
      });
      val("acct").textContent = local < 900 ? "closing reduce-only" : "settled · equity out";
      val("wallet").textContent = local > 900 ? "+ USDC equity" : "";
      val("escrow").textContent = local > 1200 ? "unused fee → back" : "$3.17";
      val("ely").textContent = local > 1900 ? "80% burn · 20%" : "";
    }
  }

  // Scroll picks the step: the card nearest the reading line wins.
  const desktop = window.matchMedia("(min-width: 1024px)");
  onScroll(() => {
    const r = root.getBoundingClientRect();
    if (r.bottom < -200 || r.top > window.innerHeight + 200) return;
    const stageBottom = stage.getBoundingClientRect().bottom;
    const line = desktop.matches ? window.innerHeight * 0.5 : stageBottom + (window.innerHeight - stageBottom) * 0.3;
    let best = 0;
    let bestD = Number.POSITIVE_INFINITY;
    const centers = stepsEls.map((el) => {
      const b = el.getBoundingClientRect();
      return b.top + b.height / 2;
    });
    centers.forEach((c, i) => {
      const d = Math.abs(c - line);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    setStep(best);
    if (rail) {
      const p = clamp((line - centers[0]!) / (centers[centers.length - 1]! - centers[0]!));
      rail.style.transform = `scaleY(${p.toFixed(3)})`;
    }
  });

  if (reduced()) return;
  visibleLoop(stage, frame);
}
