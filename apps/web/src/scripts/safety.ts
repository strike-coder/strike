/**
 * "Your account. Your record of it.": four small loops. Receipts append and finalize, the prepaid engine fee accrues
 * and its unused part is refunded, a withdrawal succeeds for the owner and reverts for anyone else, and partial fills show real
 * exposure while opening and closing.
 */
import { clamp, reduced, visibleLoop } from "./motion";

const typed = (text: string, t: number, at: number, cps = 60) => text.slice(0, Math.max(0, Math.floor(((t - at) / 1000) * cps)));

export function mountSafety(root: HTMLElement): void {
  const card = (k: string) => root.querySelector<HTMLElement>(`[data-sf="${k}"]`)!;
  const still = reduced();

  // Receipts.
  {
    const c = card("receipts");
    const rows = [...c.querySelectorAll<HTMLElement>("[data-ev]")];
    const dl = c.querySelector<HTMLElement>("[data-r-dl]")!;
    const P = 7600;
    const frame = (time: number) => {
      const t = still ? 6000 : time % P;
      const out = t > P - 500 ? 1 - clamp((P - t) / 500) : 0;
      rows.forEach((r, i) => {
        const at = 300 + i * 520;
        const on = t >= at;
        r.style.opacity = String(on ? 1 - out : 0);
        r.style.transform = on ? "none" : "translateY(4px)";
        const h = r.querySelector<HTMLElement>("[data-hash]")!;
        h.textContent = on ? typed(h.dataset.full ?? "", t, at, 70) : "";
        const chip = r.querySelector<HTMLElement>("[data-chip]")!;
        const fin = i <= 2 ? at + 1100 : i === 3 ? 5000 : Number.POSITIVE_INFINITY;
        const isFinal = t >= fin;
        if (chip.dataset.state !== String(isFinal)) {
          chip.dataset.state = String(isFinal);
          chip.textContent = isFinal ? "finalized ✓" : "provisional";
          chip.className = `chip ml-auto !h-5 ${isFinal ? "" : "chip-warn"}`;
        }
      });
      dl.style.opacity = String(t > 4200 ? 1 - out : 0);
    };
    if (still) frame(0);
    else visibleLoop(c, frame);
  }

  // Engine fee: escrowed, accrued by the hour, the rest refunded.
  {
    const c = card("fee");
    const chips = [...c.querySelectorAll<HTMLElement>("[data-cv]")];
    const line = c.querySelector<HTMLElement>("[data-cv-line]")!;
    const detail = c.querySelector<HTMLElement>("[data-cv-detail]")!;
    const pay = c.querySelector<HTMLElement>("[data-cv-pay]")!;
    const text = c.dataset.detail ?? "";
    const cls = ["chip-accent", "chip-warn", "chip-up"];
    const P = 6400;
    const frame = (time: number) => {
      const t = still ? 5000 : time % P;
      const stage = t < 1300 ? 0 : t < 3000 ? 1 : 2;
      chips.forEach((ch, i) => {
        const want = `chip relative z-10 bg-bg-inset transition-colors duration-300 ${i === stage ? cls[i] : i < stage ? "text-text" : ""}`;
        if (ch.className !== want) ch.className = want;
      });
      const span = line.parentElement!.clientWidth - 48;
      const prog = t < 1300 ? 0 : t < 3000 ? clamp((t - 1300) / 500) * 0.5 : 0.5 + clamp((t - 3000) / 500) * 0.5;
      line.style.width = `${(span * prog).toFixed(0)}px`;
      detail.textContent = t >= 1400 ? typed(text, t, 1400, 55) : "";
      pay.style.opacity = t >= 3300 && t < P - 300 ? "1" : "0";
      if (t > P - 300) detail.textContent = "";
    };
    if (still) frame(0);
    else visibleLoop(c, frame);
  }

  // Owner-only withdraw.
  {
    const c = card("owner");
    const calls = [...c.querySelectorAll<HTMLElement>("[data-call]")];
    const P = 5600;
    let shook = false;
    const frame = (time: number) => {
      const t = still ? 4000 : time % P;
      const out = t > P - 600;
      const [a, b] = calls;
      a!.style.opacity = t >= 300 && !out ? "1" : "0";
      b!.style.opacity = t >= 1900 && !out ? "1" : "0";
      a!.querySelector<HTMLElement>("[data-res]")!.textContent = t >= 800 ? typed("✓ USDC to owner", t, 800) : "";
      b!.querySelector<HTMLElement>("[data-res]")!.textContent = t >= 2400 ? typed("✕ reverts: NotOwner", t, 2400) : "";
      if (t >= 2400 && t < 2500 && !shook && !still) {
        shook = true;
        b!.classList.remove("shake");
        void b!.offsetWidth;
        b!.classList.add("shake");
      }
      if (t < 2400) shook = false;
    };
    if (still) frame(0);
    else visibleLoop(c, frame);
  }

  // Real exposure while opening and closing.
  {
    const c = card("exposure");
    const openBar = c.querySelector<HTMLElement>("[data-open-bar]")!;
    const openText = c.querySelector<HTMLElement>("[data-open-text]")!;
    const closeBar = c.querySelector<HTMLElement>("[data-close-bar]")!;
    const closeText = c.querySelector<HTMLElement>("[data-close-text]")!;
    const settled = c.querySelector<HTMLElement>("[data-settled]")!;
    const fills: [number, number][] = [
      [300, 0.18],
      [900, 0.41],
      [1500, 0.62],
      [2600, 1],
    ];
    const P = 7200;
    const frame = (time: number) => {
      const t = still ? 6000 : time % P;
      let f = 0;
      for (const [at, v] of fills) if (t >= at) f = v;
      openBar.style.width = `${f * 100}%`;
      openText.textContent = f >= 1 ? "filled 1.00 · open" : `filled ${f.toFixed(2)} of 1.00 · exposure live`;
      const closing = clamp((t - 3300) / 1500);
      closeBar.style.width = `${closing * 100}%`;
      closeText.textContent = t < 3300 ? "reason: — · waiting" : closing < 1 ? `reason: floor · remaining ${(0.0041 * (1 - closing)).toFixed(4)} BTC` : "reason: floor · closed";
      closeText.className = `truncate ${t < 3300 ? "text-text-3" : "text-text-2"}`;
      settled.textContent = t >= 5000 ? "final equity in USDC ✓" : "—";
      settled.className = t >= 5000 ? "text-text" : "text-text-3";
      if (t > P - 400) {
        openBar.style.width = "0%";
        closeBar.style.width = "0%";
      }
    };
    if (still) frame(0);
    else visibleLoop(c, frame);
  }
}
