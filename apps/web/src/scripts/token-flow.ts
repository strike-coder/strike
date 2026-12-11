/**
 * Token section: a daily batch of engine fees flows down the split, 80% into buy-and-burn (particles burn off as
 * embers) and 20% to stakers in USDC (a bar fills). The utilities list draws its timeline as you scroll, and the
 * staking-discount bars grow to their tier.
 */
import { clamp, ease, onEnter, onScroll, reduced, rng, visibleLoop } from "./motion";

const SVGNS = "http://www.w3.org/2000/svg";
type P = { el: SVGCircleElement; path: SVGPathElement; len: number; born: number; dur: number; kind: "burn" | "stake"; jitter: number };
type Ember = { el: SVGCircleElement; x: number; y: number; vx: number; vy: number; born: number };

export function mountTokenFlow(root: HTMLElement): void {
  // Utilities: a line draws down the list and each number lights as the reading line passes it.
  const utils = root.querySelector<HTMLElement>("[data-utils]");
  const uline = root.querySelector<HTMLElement>("[data-utils-line]");
  const items = [...root.querySelectorAll<HTMLElement>("[data-util]")];
  if (utils && uline) {
    // The track runs from the centre of the first number to the centre of the last, never past it.
    const track = uline.parentElement!;
    const fit = () => {
      const nums = utils.querySelectorAll<HTMLElement>(".util-n");
      if (!nums.length) return;
      const box = utils.getBoundingClientRect();
      const centre = (el: HTMLElement) => { const b = el.getBoundingClientRect(); return b.top + b.height / 2; };
      track.style.top = `${centre(nums[0]!) - box.top}px`;
      track.style.bottom = `${box.bottom - centre(nums[nums.length - 1]!)}px`;
    };
    fit();
    new ResizeObserver(fit).observe(utils);
    onScroll(() => {
      const u = utils.getBoundingClientRect();
      if (u.bottom < -100 || u.top > window.innerHeight + 100) return;
      const r = track.getBoundingClientRect();
      const lineY = window.innerHeight * 0.7;
      uline.style.transform = `scaleY(${clamp((lineY - r.top) / Math.max(1, r.height)).toFixed(3)})`;
      items.forEach((li) => li.classList.toggle("is-on", li.getBoundingClientRect().top + 18 < lineY));
    });
  }

  // Discount bars grow in turn.
  const tiers = root.querySelector<HTMLElement>("[data-tiers]");
  const bars = [...root.querySelectorAll<HTMLElement>("[data-tier-bar]")];
  if (tiers) {
    const grow = () => bars.forEach((b, i) => setTimeout(() => (b.style.width = `${(Number(b.dataset.pct) / 40) * 100}%`), reduced() ? 0 : 250 + i * 160));
    onEnter(tiers, grow);
  }

  // Fee split.
  const svg = root.querySelector<SVGSVGElement>("[data-flow-svg]");
  if (!svg) return;
  const burnPath = svg.querySelector<SVGPathElement>("#flow-burn")!;
  const stakePath = svg.querySelector<SVGPathElement>("#flow-stake")!;
  const layer = svg.querySelector<SVGGElement>("[data-flow-particles]")!;
  const hand = svg.querySelector<SVGLineElement>("[data-clock]")!;
  const burnCount = svg.querySelector<SVGTextElement>("[data-burn-count]")!;
  const burnNode = svg.querySelector<SVGRectElement>("[data-burn-node]")!;
  const stakeBar = svg.querySelector<SVGRectElement>("[data-stake-bar]")!;
  const lenB = burnPath.getTotalLength();
  const lenS = stakePath.getTotalLength();
  const rand = rng(11);
  const BATCH = 2800;
  const BURST = 750;
  const parts: P[] = [];
  const embers: Ember[] = [];
  let batches = 0;
  let lastBatch = -1;
  let stakeFill = 0;
  let debtB = 0;
  let debtS = 0;
  let flash = 0;

  if (reduced()) {
    burnCount.textContent = "burned daily";
    stakeBar.setAttribute("width", "120");
    return;
  }

  const spawn = (kind: "burn" | "stake", t: number) => {
    const el = document.createElementNS(SVGNS, "circle");
    el.setAttribute("r", kind === "burn" ? "2.6" : "2.1");
    el.setAttribute("fill", kind === "burn" ? "#f2f3f5" : "#3ddc97");
    layer.append(el);
    parts.push({ el, path: kind === "burn" ? burnPath : stakePath, len: kind === "burn" ? lenB : lenS, born: t, dur: 950 + rand() * 250, kind, jitter: (rand() - 0.5) * (kind === "burn" ? 7 : 2) });
  };

  visibleLoop(svg, (t, dt) => {
    const local = t % BATCH;
    const n = Math.floor(t / BATCH);
    if (n !== lastBatch) {
      lastBatch = n;
      if (n > 0) batches++;
      if (stakeFill >= 1) stakeFill = 0;
    }
    hand.setAttribute("transform", `rotate(${((local / BATCH) * 360).toFixed(1)})`);
    if (local < BURST) {
      debtB += (26 * dt) / 1000;
      debtS += (6.5 * dt) / 1000;
      while (debtB >= 1) {
        spawn("burn", t);
        debtB--;
      }
      while (debtS >= 1) {
        spawn("stake", t);
        debtS--;
      }
    }
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i]!;
      const u = (t - p.born) / p.dur;
      if (u >= 1) {
        const end = p.path.getPointAtLength(p.len);
        if (p.kind === "burn") {
          flash = 1;
          for (let k = 0; k < 2; k++) {
            const el = document.createElementNS(SVGNS, "circle");
            el.setAttribute("r", "1.4");
            el.setAttribute("fill", "#f2f3f5");
            layer.append(el);
            embers.push({ el, x: end.x + (rand() - 0.5) * 80, y: 165, vx: (rand() - 0.5) * 0.04, vy: -0.035 - rand() * 0.035, born: t });
          }
        } else {
          stakeFill = Math.min(1, stakeFill + 1 / 70);
        }
        p.el.remove();
        parts.splice(i, 1);
        continue;
      }
      const pt = p.path.getPointAtLength(p.len * ease.inOutSine(u));
      p.el.setAttribute("cx", (pt.x + p.jitter * Math.sin(u * Math.PI)).toFixed(1));
      p.el.setAttribute("cy", pt.y.toFixed(1));
      p.el.setAttribute("opacity", (0.95 * Math.min(1, u * 5)).toFixed(2));
    }
    // Burned value rises off the node and disappears.
    for (let i = embers.length - 1; i >= 0; i--) {
      const e = embers[i]!;
      const age = t - e.born;
      if (age > 650) {
        e.el.remove();
        embers.splice(i, 1);
        continue;
      }
      e.el.setAttribute("cx", (e.x + e.vx * age).toFixed(1));
      e.el.setAttribute("cy", (e.y + e.vy * age).toFixed(1));
      e.el.setAttribute("opacity", ((1 - age / 650) * 0.85).toFixed(2));
    }
    flash = Math.max(0, flash - dt / 400);
    burnNode.setAttribute("stroke", `rgba(255,255,255,${(0.3 + 0.4 * flash).toFixed(2)})`);
    stakeBar.setAttribute("width", (120 * stakeFill).toFixed(1));
    burnCount.textContent = `burned · ${batches} batch${batches === 1 ? "" : "es"}`;
  });
}
