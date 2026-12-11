/**
 * Reads the production token record (TOK-01) and switches every token surface from its pre-launch state.
 * Before the verified reveal nothing token-specific renders (TOK-02): no address, price or buy link.
 */
import { SITE } from "../lib/site";

interface TokenRecord {
  revealed: boolean;
  address: string | null;
  chainId: number;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  /** Where to trade STRIKE, set on the API (TOKEN_TRADE_URL); null until the token is revealed. */
  tradeUrl?: string | null;
}
interface ConfigResponse {
  env: string;
  token: TokenRecord;
  tokenFeatures: boolean;
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const explorer = (_chainId: number, a: string) => `${SITE.elysiumExplorer}/address/${a}`;

async function copy(text: string, el: HTMLElement) {
  try {
    await navigator.clipboard.writeText(text);
    const prev = el.getAttribute("aria-label") ?? "";
    el.setAttribute("aria-label", "Copied");
    el.dataset.copied = "1";
    setTimeout(() => {
      el.setAttribute("aria-label", prev);
      delete el.dataset.copied;
    }, 1400);
  } catch {
    /* clipboard blocked: the full address stays selectable */
  }
}

function applyRevealed(t: TokenRecord & { address: string }) {
  for (const badge of document.querySelectorAll<HTMLElement>("[data-ca-badge]")) {
    const text = badge.querySelector<HTMLElement>("[data-ca-text]");
    const btn = badge.querySelector<HTMLButtonElement>("[data-ca-copy]");
    if (text) {
      const a = document.createElement("a");
      a.href = explorer(t.chainId, t.address);
      a.target = "_blank";
      a.rel = "noreferrer";
      a.className = "text-text underline-offset-4 hover:underline";
      a.textContent = short(t.address);
      a.title = `${t.address} on the Elysium explorer`;
      text.replaceWith(a);
    }
    if (btn) {
      btn.hidden = false;
      btn.addEventListener("click", () => copy(t.address, btn));
    }
  }
  for (const el of document.querySelectorAll<HTMLElement>("[data-token-revealed]")) el.hidden = false;
  for (const el of document.querySelectorAll<HTMLElement>("[data-token-prelaunch]")) el.hidden = true;
  for (const el of document.querySelectorAll<HTMLElement>("[data-token-address]")) el.textContent = t.address;
  for (const el of document.querySelectorAll<HTMLElement>("[data-token-symbol]")) el.textContent = t.symbol ?? "STRIKE";
  for (const el of document.querySelectorAll<HTMLAnchorElement>("[data-token-explorer]")) el.href = explorer(t.chainId, t.address);
  // The trading link comes from the API, so the site never names or hard-codes a launch platform.
  for (const el of document.querySelectorAll<HTMLAnchorElement>("[data-token-trade]")) {
    if (t.tradeUrl) {
      el.href = t.tradeUrl;
      el.hidden = false;
    }
  }
  for (const el of document.querySelectorAll<HTMLButtonElement>("[data-token-copy]")) el.addEventListener("click", () => copy(t.address, el));
}

interface TokenMarket {
  priceUsd: number | null;
  priceHype: number | null;
  marketCapUsd: number | null;
  totalSupply: number | null;
  burned: number | null;
  staked: number | null;
  holders: number | null;
  source: string;
  asOf: number;
  stale: boolean;
}

const fmtNum = (n: number, d = 0) => n.toLocaleString("en-US", { maximumFractionDigits: d });
const fmtUsd = (n: number) => (n >= 1 ? `$${fmtNum(n, 2)}` : `$${n.toPrecision(3)}`);

/** Token page figures (MKT-12): only after a verified reveal, each with its source and time. */
async function loadMarket() {
  const cells = document.querySelectorAll<HTMLElement>("[data-token-stat]");
  if (!cells.length) return;
  try {
    const r = await fetch(`${SITE.apiBase}/token`);
    if (!r.ok) return;
    const t = (await r.json()) as { revealed: boolean; market: TokenMarket | null };
    const m = t.market;
    if (!t.revealed || !m) return;
    const values: Record<string, string | null> = {
      priceUsd: m.priceUsd !== null ? fmtUsd(m.priceUsd) : null,
      priceHype: m.priceHype !== null ? `${m.priceHype.toPrecision(4)} HYPE` : null,
      marketCapUsd: m.marketCapUsd !== null ? `$${fmtNum(m.marketCapUsd)}` : null,
      totalSupply: m.totalSupply !== null ? fmtNum(m.totalSupply) : null,
      burned: m.burned !== null ? fmtNum(m.burned) : null,
      staked: m.staked !== null ? fmtNum(m.staked) : null,
      holders: m.holders !== null ? fmtNum(m.holders) : null,
    };
    for (const c of cells) {
      const v = values[c.dataset.tokenStat ?? ""];
      if (v) {
        c.textContent = m.stale ? `${v} (stale)` : v;
        c.classList.remove("text-text-3");
        c.classList.add("text-text");
      }
    }
    for (const el of document.querySelectorAll<HTMLElement>("[data-token-source]")) el.textContent = `${m.source} · ${new Date(m.asOf * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  } catch {
    /* figures stay "Live after launch" */
  }
}

async function load() {
  try {
    const r = await fetch(`${SITE.apiBase}/config`, { headers: { accept: "application/json" } });
    if (!r.ok) return;
    const cfg = (await r.json()) as ConfigResponse;
    const t = cfg.token;
    // Only a revealed, checksummed, non-zero address is ever shown.
    if (t?.revealed && t.address && /^0x[0-9a-fA-F]{40}$/.test(t.address) && !/^0x0{40}$/.test(t.address)) {
      applyRevealed(t as TokenRecord & { address: string });
      void loadMarket();
    }
    document.documentElement.dataset.tokenFeatures = cfg.tokenFeatures ? "on" : "off";
  } catch {
    /* API unreachable: the static pre-launch state stays, which is the safe state */
  }
}

void load();
