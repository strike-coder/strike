/**
 * Costs: the ticket prints line by line with each amount counting up, then the totals land with a sweep.
 * Below it, two small loops: the prepaid engine fee draining by the day until an early close refunds the rest,
 * and a signed quote's 90-second deadline running out and re-quoting.
 */
import { clamp, countTo, ease, onEnter, reduced, tween, usd, visibleLoop } from "./motion";

export function mountCosts(receipt: HTMLElement): void {
  const lines = [...receipt.querySelectorAll<HTMLElement>("[data-line]")];
  const scan = receipt.querySelector<HTMLElement>("[data-scan]");
  const totals = [...receipt.querySelectorAll<HTMLElement>("[data-totals] [data-val]")];
  const sweep = receipt.querySelector<HTMLElement>("[data-sweep]");

  if (!reduced()) {
    lines.forEach((l) => l.classList.add("pending"));
    lines.forEach((l) => {
      const v = l.querySelector<HTMLElement>("[data-val]");
      if (v) v.textContent = usd(0);
    });
    totals.forEach((v) => (v.textContent = usd(0)));
    onEnter(receipt, () => {
      const STEP = 150;
      const run = lines.length * STEP + 300;
      if (scan) {
        const h = receipt.querySelector<HTMLElement>(".frame")!.clientHeight;
        void tween(
          run,
          (k) => {
            scan.style.opacity = String(k < 0.9 ? 1 : (1 - k) * 10);
            scan.style.transform = `translateY(${(k * (h - 120)).toFixed(1)}px)`;
          },
          (t) => t,
        );
      }
      lines.forEach((l, i) => {
        setTimeout(() => {
          l.classList.remove("pending");
          const v = l.querySelector<HTMLElement>("[data-val]");
          const to = Number(v?.dataset.val);
          if (v && Number.isFinite(to)) void countTo(v, to, (n) => usd(n), 700);
        }, i * STEP);
      });
      setTimeout(() => {
        totals.forEach((v) => void countTo(v, Number(v.dataset.val), (n) => usd(n), 900));
        if (sweep) {
          sweep.style.opacity = "1";
          void tween(1100, (k) => (sweep.style.transform = `translateX(${(k * 400).toFixed(0)}%)`), ease.inOutCubic).then(() => (sweep.style.opacity = "0"));
        }
      }, run);
    });
  }

  // Unused engine fee: days drain hourly; closing on day 2 sends the rest back.
  const feeCard = document.querySelector<HTMLElement>("[data-refund]");
  if (feeCard) {
    const days = [...feeCard.querySelectorAll<HTMLElement>("[data-day] > i")];
    const state = feeCard.querySelector<HTMLElement>("[data-fee-state]")!;
    const refund = feeCard.querySelector<HTMLElement>("[data-fee-refund]")!;
    const setDay = (i: number, fill: number, color: string) => {
      days[i]!.style.transform = `scaleX(${fill.toFixed(3)})`;
      days[i]!.style.background = color;
    };
    const DRAIN = 1150;
    const PERIOD = 6200;
    const frame = (t: number) => {
      const local = t % PERIOD;
      const closeAt = 2 * DRAIN;
      for (let i = 0; i < 7; i++) {
        if (i < 2) setDay(i, 1 - clamp((local - i * DRAIN) / DRAIN), "rgba(242,243,245,.8)");
        else if (local < closeAt) setDay(i, 1, "rgba(242,243,245,.8)");
        else {
          const k = clamp((local - closeAt - (i - 2) * 90) / 380);
          setDay(i, 1, k > 0 ? `rgba(61,220,151,${(0.85 * ease.outCubic(k)).toFixed(2)})` : "rgba(242,243,245,.8)");
        }
      }
      const out = local > PERIOD - 500 ? 1 - clamp((PERIOD - local) / 500) : 0;
      if (out > 0) days.forEach((d) => (d.style.opacity = String(1 - out * 0.6)));
      else days.forEach((d) => (d.style.opacity = "1"));
      state.textContent = local < closeAt ? `accruing hourly · day ${Math.min(2, Math.floor(local / DRAIN) + 1)}` : "closed on day 2";
      refund.style.opacity = String(local < closeAt ? 0 : clamp((local - closeAt - 300) / 400));
    };
    if (reduced()) frame(2 * 1150 + 1500);
    else visibleLoop(feeCard, frame);
  }

  // Quote deadline: 90 seconds compressed into a few, then a fresh quote at current prices.
  const ttlCard = document.querySelector<HTMLElement>("[data-ttl]");
  if (ttlCard) {
    const ttl = Number(ttlCard.dataset.ttl) || 90;
    const ring = ttlCard.querySelector<SVGCircleElement>("[data-ring]")!;
    const text = ttlCard.querySelector<HTMLElement>("[data-ttl-text]")!;
    const px = ttlCard.querySelector<HTMLElement>("[data-quote-px]")!;
    const prices = [4.4175, 4.3902, 4.4711, 4.4428];
    const C = 169.6;
    const RUN = 5200;
    const GAP = 1500;
    const frame = (t: number) => {
      const n = Math.floor(t / (RUN + GAP));
      const local = t % (RUN + GAP);
      const price = prices[n % prices.length]!;
      if (local < RUN) {
        const left = ttl * (1 - local / RUN);
        ring.setAttribute("stroke-dashoffset", (C * (1 - left / ttl)).toFixed(1));
        ring.setAttribute("stroke", left < 15 ? "#f5b84b" : "#f2f3f5");
        text.textContent = `${Math.ceil(left)} s`;
        text.style.color = "";
        px.textContent = `q ${(100 / price).toFixed(2)} · $${price.toFixed(2)}/unit`;
      } else if (local < RUN + 700) {
        ring.setAttribute("stroke-dashoffset", String(C));
        text.textContent = "expired";
        text.style.color = "var(--color-text-3)";
        px.textContent = "re-quoting at current prices…";
      } else {
        const k = ease.outCubic(clamp((local - RUN - 700) / 600));
        ring.setAttribute("stroke-dashoffset", (C * (1 - k)).toFixed(1));
        ring.setAttribute("stroke", "#f2f3f5");
        text.textContent = `${ttl} s`;
        text.style.color = "";
        const next = prices[(n + 1) % prices.length]!;
        px.textContent = `q ${(100 / next).toFixed(2)} · $${next.toFixed(2)}/unit`;
      }
    };
    if (!reduced()) visibleLoop(ttlCard, frame);
  }
}
