import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useAccount, useBalance, useReadContract, useReadContracts } from "wagmi";
import { erc20Abi, type Abi, type Address } from "viem";
import { ArrowDown, ArrowUp, Check, ChevronDown, Loader2, RefreshCw, ShieldCheck, Sparkles, X } from "lucide-react";
import { accountFactoryAbi, simAccountAbi } from "@strike/chains/abis";
import { CHAINS } from "@strike/chains";
import { fmtDuration, fmtPct, fmtPrice, fmtSigned, fmtUnits, fmtUsd, idealPayoff, type GridCell } from "@strike/core";
import type { ChainId } from "../lib/wagmi";
import { api, ApiFailure, post, type MarketRow, type PositionView, type QuoteResponse, type Venue } from "../lib/api";
import { useAppConfig, useLocalFlag, useMarkets, useNow, useTxRunner, useWalletModal } from "../lib/hooks";
import { CandleChart } from "../components/charts";
import { MarketSelect } from "../components/MarketSelect";
import { CATEGORY_LABEL, isListed, tokenName, TOKENS } from "../lib/tokens";
import { useRouterState } from "@tanstack/react-router";
import { Badge, Callout, cx, Dialog, ErrorNote, Fresh, MarketGlyph, RiskMeter, Row, Segmented, SimBadge, Skeleton, Switch, TokenIcon } from "../components/ui";
import { SITE } from "../components/Shell";
import { FundsLink } from "../components/funds";
import { IS_TESTNET } from "../lib/network";

const DISCLOSURE_VERSION = "risk-2026-12-v1";
type Side = "call" | "put";
type Quote = NonNullable<QuoteResponse["quote"]>;

/* ------------------------------------------------------------------------------------------------------------------ */
/* Market bar                                                                                                          */
/* ------------------------------------------------------------------------------------------------------------------ */

function MarketBar({ symbol, onSymbol }: { symbol: string; onSymbol: (s: string) => void }) {
  const { data } = useMarkets(true);
  const m = data?.markets.find((x) => x.symbol === symbol);
  return (
    <div className="card flex flex-wrap items-center gap-x-6 gap-y-3 px-3 py-3 sm:px-4">
      <MarketSelect value={symbol} markets={data?.markets ?? []} onChange={onSymbol} />
      {m ? (
        <>
          <div className="flex items-baseline gap-3">
            <span className="num text-[22px] font-medium tracking-tight text-text">{fmtPrice(m.markPx, m.tick)}</span>
            {m.change24hPct !== null && <span className={cx("num text-sm", m.change24hPct < 0 ? "text-down" : "text-up")}>{fmtSigned(m.change24hPct, (v) => `${v.toFixed(2)}%`)} <span className="text-text-3">24h</span></span>}
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[12px] text-text-3 max-sm:hidden">
            <span title="Hyperliquid's oracle price, used for quotes and settlement">
              Oracle <span className="num text-text-2">{fmtPrice(m.oraclePx, m.tick)}</span>
            </span>
            <span title="How much the market moves in a year, estimated from hourly prices. Higher volatility makes the same budget buy less exposure.">
              Volatility <span className="num text-text-2">{m.sigma ? fmtPct(m.sigma * 100, 0) : "—"}</span>
            </span>
            <span title="Hourly funding rate on the Hyperliquid perp the engine hedges with">
              Funding <span className="num text-text-2">{m.fundingHourly === null ? "—" : `${(m.fundingHourly * 100).toFixed(4)}%/h`}</span>
            </span>
          </div>
          <span className="ml-auto">
            <Fresh asOf={data!.asOf} source={data!.source} />
          </span>
        </>
      ) : (
        <Skeleton className="w-48" />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* First-visit guide                                                                                                   */
/* ------------------------------------------------------------------------------------------------------------------ */

function IntroStrip() {
  const [dismissed, setDismissed] = useLocalFlag("strike:intro:trade:v1");
  if (dismissed) return null;
  const steps = [
    ["Pick a direction", "Up if you think the price will rise, Down if you think it will fall."],
    ["Set your loss budget", "The most you are willing to lose. Your upside stays open."],
    ["Review and open", "Fund a position account that only you can withdraw from. The engine hedges it."],
  ];
  return (
    <div className="relative overflow-hidden rounded-[var(--radius-card)] border border-line bg-[radial-gradient(120%_140%_at_0%_0%,rgb(255_255_255/0.06),transparent_60%)] p-4 sm:p-5">
      <button aria-label="Hide the guide" className="absolute right-3 top-3 text-text-3 hover:text-text" onClick={() => setDismissed(true)}>
        <X size={16} />
      </button>
      <div className="mb-3 flex items-center gap-2 text-sm text-text">
        <Sparkles size={15} className="text-text-2" /> A call or put in three steps
      </div>
      <ol className="grid gap-3 sm:grid-cols-3">
        {steps.map(([t, b], i) => (
          <li key={t} className="flex gap-3">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-white/20 font-mono text-[11px] text-text">{i + 1}</span>
            <div>
              <div className="text-sm text-text">{t}</div>
              <p className="mt-0.5 text-[13px] leading-5 text-text-2">{b}</p>
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Outcome panel: payoff at expiry, scenarios, strike map                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

function readPrefill(): { market: string; side: Side; budget: string; term: number; strike: number | null; position: string | null } {
  const q = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
  const market = (q.get("market") ?? "").toUpperCase();
  const listed = isListed(market);
  const side = q.get("side");
  const budget = Number(q.get("budget"));
  const term = Number(q.get("term"));
  const strike = Number(q.get("strike"));
  const position = q.get("position");
  return {
    market: listed ? market : "BTC",
    side: side === "put" ? "put" : "call",
    budget: Number.isFinite(budget) && budget >= 1 && budget <= 1000 ? String(budget) : "100",
    term: [1, 7, 30].includes(term) ? term : 7,
    strike: Number.isFinite(strike) && strike > 0 ? strike : null,
    // Finishing an account created earlier (from the position page): reuse its position id.
    position: position && /^0x[0-9a-fA-F]{64}$/.test(position) ? position : null,
  };
}

/** Model P&L at expiry for a price; never below the budget floor in the model. */
const pnlAt = (q: Quote, price: number) => idealPayoff(q.units, q.strike, price, q.isCall) - q.budget;

function PayoffPlot({ q, spot, tick, symbol, compact }: { q: Quote; spot: number; tick: number; symbol: string; compact?: boolean }) {
  // Drawn at its real width so labels stay at their true size.
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(300);
  useEffect(() => {
    if (!box.current) return;
    const ro = new ResizeObserver(([e]) => e && setW(Math.max(280, Math.round(e.contentRect.width))));
    ro.observe(box.current);
    return () => ro.disconnect();
  }, []);
  const H = compact ? 124 : W < 480 ? 180 : W < 700 ? 220 : 280;
  const pad = compact ? { l: 4, r: 4, t: 14, b: 20 } : { l: 10, r: 10, t: 18, b: 26 };
  const [hover, setHover] = useState<number | null>(null);
  const lo = Math.min(q.strike, spot) * 0.86;
  const hi = Math.max(q.strike, spot) * 1.14;
  const pts = useMemo(() => Array.from({ length: 161 }, (_, i) => lo + ((hi - lo) * i) / 160).map((x) => ({ x, y: pnlAt(q, x) })), [q, lo, hi]);
  const yMin = -q.budget * 1.25;
  const yMax = Math.max(q.budget * 1.6, ...pts.map((p) => p.y)) * 1.05;
  const X = (x: number) => pad.l + ((x - lo) / (hi - lo)) * (W - pad.l - pad.r);
  const Y = (y: number) => pad.t + ((yMax - Math.min(y, yMax)) / (yMax - yMin)) * (H - pad.t - pad.b);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`).join("");
  const gainArea = `${line}L${X(hi)},${Y(0)}L${X(lo)},${Y(0)}Z`;
  const color = q.isCall ? "#3ddc97" : "#ff6b6b";
  const hx = hover ?? spot;
  const hy = pnlAt(q, hx);
  const move = (hx / spot - 1) * 100;
  return (
    <figure className="relative" ref={box}>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-2">
        <div className={cx("text-text-2", compact ? "text-[12px]" : "text-sm")}>
          If {symbol} ends at <span className="num text-text">{fmtPrice(hx, tick)}</span> <span className="num text-text-3">({fmtSigned(move, (v) => `${v.toFixed(1)}%`)})</span>
        </div>
        <div className={cx("num font-medium", compact ? "text-[16px]" : "text-[20px]", hy > 0 ? "text-up" : hy < 0 ? "text-down" : "text-text")}>
          {hy >= 0 ? "+" : "−"}
          {fmtUsd(Math.abs(hy))}
          {hy <= -q.budget + 0.005 && <span className="ml-2 text-[12px] font-normal text-warn">{compact ? "max loss" : "loss stops at your budget"}</span>}
        </div>
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        width={W}
        height={H}
        className="block h-auto max-w-full touch-none select-none"
        role="img"
        aria-label={`Model payoff at expiry. Most you can lose: ${fmtUsd(q.budget)}.`}
        onPointerMove={(e) => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const x = ((e.clientX - r.left) / r.width) * W;
          setHover(Math.min(hi, Math.max(lo, lo + ((x - pad.l) / (W - pad.l - pad.r)) * (hi - lo))));
        }}
        onPointerLeave={() => setHover(null)}
      >
        <defs>
          <linearGradient id="gain" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor={color} stopOpacity="0.22" />
            <stop offset="1" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={gainArea} fill="url(#gain)" clipPath="url(#above)" />
        <clipPath id="above">
          <rect x="0" y="0" width={W} height={Y(0)} />
        </clipPath>
        <line x1={pad.l} x2={W - pad.r} y1={Y(0)} y2={Y(0)} stroke="rgba(255,255,255,0.12)" />
        <line x1={pad.l} x2={W - pad.r} y1={Y(-q.budget)} y2={Y(-q.budget)} stroke="#f5b84b" strokeDasharray="3 4" strokeOpacity="0.75" />
        {!compact && (
          <text x={q.isCall ? pad.l + 2 : W - pad.r - 2} textAnchor={q.isCall ? "start" : "end"} y={Y(-q.budget) + (compact ? 12 : 14)} fontSize={compact ? 10 : 11} fill="#f5b84b" fontFamily="Geist Mono Variable, monospace">
            most you can lose −{fmtUsd(q.budget)}
          </text>
        )}
        <line x1={X(spot)} x2={X(spot)} y1={pad.t} y2={H - pad.b} stroke="rgba(255,255,255,0.18)" />
        <text x={X(spot) + 4} y={pad.t + 2} fontSize="10" fill="#9ba1ab" fontFamily="Geist Mono Variable, monospace">
          today
        </text>
        <path d={line} fill="none" stroke={color} strokeWidth="2" />
        <line x1={X(hx)} x2={X(hx)} y1={pad.t} y2={H - pad.b} stroke="rgba(255,255,255,0.35)" strokeDasharray="2 3" />
        <circle cx={X(hx)} cy={Y(hy)} r="4.5" fill="#fff" stroke={color} strokeWidth="2" />
        <text x={pad.l} y={H - 7} fontSize="10" fill="#767c88" fontFamily="Geist Mono Variable, monospace">
          {fmtPrice(lo, tick)}
        </text>
        <text x={W - pad.r} y={H - 7} textAnchor="end" fontSize="10" fill="#767c88" fontFamily="Geist Mono Variable, monospace">
          {fmtPrice(hi, tick)}
        </text>
      </svg>
    </figure>
  );
}

/** Strike picker inside the ticket: one bar per strike for the chosen term, taller = more exposure for the budget. */
function StrikePicker({ symbol, side, budget, termDays, tick, strike, spot, onPick }: { symbol: string; side: Side; budget: number; termDays: number; tick: number; strike: number | null; spot: number | null; onPick: (k: number) => void }) {
  const b = budget >= 20 ? Math.round(budget) : 100;
  const { data } = useQuery({ queryKey: ["grid", symbol, side, b], queryFn: () => api<{ cells: GridCell[]; spot: number; reason?: string }>(`/markets/${symbol}/grid?side=${side}&budget=${b}`), refetchInterval: 15_000 });
  const [hover, setHover] = useState<number | null>(null);
  const cells = (data?.cells ?? []).filter((c) => c.termDays === termDays);
  if (!data) return <Skeleton className="mt-3 h-[92px]" />;
  if (!cells.length) return <p className="mt-3 text-[12px] text-text-3">Strike choices are unavailable right now{data.reason ? ` (${data.reason.replace(/-/g, " ")})` : ""}. You can still type a strike.</p>;
  const maxMult = Math.max(...cells.filter((c) => c.allowed).map((c) => c.notionalMultiple), 1);
  const ref = spot ?? data.spot;
  const nearest = (k: number) => cells.reduce((best, c, i) => (Math.abs(c.strike - k) < Math.abs(cells[best]!.strike - k) ? i : best), 0);
  const sel = strike ? nearest(strike) : -1;
  const today = nearest(ref);
  const shown = cells[hover ?? (sel >= 0 ? sel : today)]!;
  const pctOf = (k: number) => (k / ref - 1) * 100;
  const step = (d: number) => {
    let i = (sel >= 0 ? sel : today) + d;
    while (cells[i] && !cells[i]!.allowed) i += d;
    if (cells[i]) onPick(cells[i]!.strike);
  };
  return (
    <div className="mt-3">
      <div className="mb-2 flex items-baseline justify-between gap-3 text-[12px]">
        <span className="shrink-0 text-text-3">{hover !== null ? "This strike" : "Exposure"}</span>
        <span className="num truncate text-right text-text-2">
          {fmtPrice(shown.strike, tick)} <span className="text-text-3">({Math.abs(pctOf(shown.strike)) < 0.05 ? "today" : fmtSigned(pctOf(shown.strike), (v) => `${v.toFixed(1)}%`)})</span> ·{" "}
          {shown.allowed ? <span className="text-text">{shown.notionalMultiple.toFixed(1)}× budget</span> : <span className="text-text-3">over the cap</span>}
        </span>
      </div>
      <div
        role="slider"
        tabIndex={0}
        aria-label="Strike"
        aria-valuemin={0}
        aria-valuemax={cells.length - 1}
        aria-valuenow={Math.max(0, sel)}
        aria-valuetext={`${fmtPrice(shown.strike, tick)}, ${shown.notionalMultiple.toFixed(1)} times your budget`}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowDown") (e.preventDefault(), step(-1));
          if (e.key === "ArrowRight" || e.key === "ArrowUp") (e.preventDefault(), step(1));
        }}
        onPointerLeave={() => setHover(null)}
        className="flex h-16 items-end gap-[3px] rounded-md outline-none focus-visible:ring-2 focus-visible:ring-white/40"
      >
        {cells.map((c, i) => (
          <button
            key={c.strike}
            type="button"
            tabIndex={-1}
            disabled={!c.allowed}
            onPointerEnter={() => setHover(i)}
            onClick={() => onPick(c.strike)}
            aria-label={`Strike ${fmtPrice(c.strike, tick)}`}
            className="group flex h-full flex-1 items-end disabled:cursor-not-allowed"
          >
            <span
              className={cx(
                "w-full rounded-[3px] transition-[background-color,height] duration-200",
                i === sel ? "bg-white" : !c.allowed ? "bg-white/[0.05]" : i === hover ? "bg-white/55" : i === today ? "bg-white/35" : "bg-white/20",
              )}
              style={{ height: c.allowed ? `${14 + 86 * (c.notionalMultiple / maxMult)}%` : "8%" }}
            />
          </button>
        ))}
      </div>
      <div className="relative mt-1.5 h-4 font-mono text-[10px] text-text-3">
        <span className="absolute left-0">{fmtSigned(pctOf(cells[0]!.strike), (v) => `${v.toFixed(0)}%`)}</span>
        <span className="absolute -translate-x-1/2" style={{ left: `${((today + 0.5) / cells.length) * 100}%` }}>
          today
        </span>
        <span className="absolute right-0">{fmtSigned(pctOf(cells[cells.length - 1]!.strike), (v) => `${v.toFixed(0)}%`)}</span>
      </div>
      {cells.some((c) => !c.allowed) && <p className="mt-1 text-[11px] text-text-3">Flat bars are past the exposure cap for this budget.</p>}
    </div>
  );
}

const compactUsd = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 }).format(v));

/** Under the chart: your open positions and facts about the market. The payoff lives in the ticket, next to the controls. */
function ChartPanel(props: { symbol: string; market: MarketRow | undefined; address?: Address }) {
  const { symbol } = props;
  const [chosen, setTab] = useState<"positions" | "market" | null>(null);
  const { data: pos } = useQuery({
    queryKey: ["positions", props.address, "open"],
    queryFn: () => api<{ positions: PositionView[] }>(`/positions?owner=${props.address}&state=open`),
    enabled: Boolean(props.address),
    refetchInterval: 5_000,
  });
  const open = pos?.positions ?? [];
  // Show what you hold when you hold something; otherwise what the market is.
  const tab = chosen ?? (open.length ? "positions" : "market");
  return (
    <section className="card flex flex-col">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3">
        <Segmented
          label="Panel"
          value={tab}
          onChange={setTab}
          options={[
            { value: "positions", label: open.length ? `Your positions · ${open.length}` : "Your positions" },
            { value: "market", label: `About ${symbol}` },
          ]}
        />
        {tab === "positions" && open.length > 0 && (
          <Link to="/positions" className="text-[12px] text-text-2 hover:text-text">
            View all →
          </Link>
        )}
      </header>
      <div className="flex flex-col gap-5 p-5">
        {tab === "positions" ? <OpenPositions address={props.address} list={open} loaded={Boolean(pos)} /> : <MarketFacts symbol={symbol} m={props.market} />}
      </div>
    </section>
  );
}

function OpenPositions({ address, list, loaded }: { address?: Address; list: PositionView[]; loaded: boolean }) {
  const openWallet = useWalletModal((s) => s.setOpen);
  if (!address)
    return (
      <PanelEmpty title="Connect a wallet to watch your positions here" body="Open positions show up next to the chart with their result and how much of the budget they have used.">
        <button className="btn btn-primary" onClick={() => openWallet(true)}>
          Connect wallet
        </button>
      </PanelEmpty>
    );
  if (!loaded) return <Skeleton className="h-40" />;
  if (!list.length) return <PanelEmpty title="No open positions yet" body="When you open one, it appears here so you can follow it next to the chart. Closed ones are on the Positions page." />;
  return (
    <ul className="-mx-5 -mt-5">
      {list.slice(0, 6).map((p) => (
        <li key={p.positionId} className="border-b border-line last:border-0">
          <Link to="/positions/$id" params={{ id: p.positionId }} className="grid grid-cols-[minmax(0,1.6fr)_minmax(0,1.2fr)_auto] items-center gap-4 px-5 py-3.5 transition-colors hover:bg-white/[0.025]">
            <span className="flex min-w-0 items-center gap-3">
              <MarketGlyph market={p.market} side={p.side} size={30} />
              <span className="min-w-0">
                <span className="block truncate text-[13px] text-text">
                  {p.market} {p.side === "call" ? "Up" : "Down"} · {fmtPrice(p.strike)}
                </span>
                <span className="block text-[11px] text-text-3">{p.timeLeftSec ? `${fmtDuration(p.timeLeftSec)} left` : STATE_WORD[p.state] ?? p.state}</span>
              </span>
            </span>
            <span className="flex items-center gap-2">
              <span className="flex-1">
                <RiskMeter pct={p.riskUsedPct} compact />
              </span>
              <span className={cx("num w-10 text-right text-[11px]", p.riskUsedPct >= 70 ? "text-warn" : "text-text-3")}>{fmtPct(p.riskUsedPct, 0)}</span>
            </span>
            <span className={cx("num text-right text-[14px]", (p.pnl ?? 0) > 0.005 ? "text-up" : (p.pnl ?? 0) < -0.005 ? "text-down" : "text-text")}>{p.pnl === null ? "—" : fmtSigned(p.pnl, fmtUsd)}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
const STATE_WORD: Record<string, string> = { created: "Waiting for deposit", opening: "Opening", active: "Open", closing: "Closing" };

function PanelEmpty({ title, body, children }: { title: string; body: string; children?: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 py-10 text-center">
      <div className="text-[15px] text-text">{title}</div>
      <p className="max-w-sm text-[13px] leading-5 text-text-2">{body}</p>
      {children && <div className="mt-2">{children}</div>}
    </div>
  );
}

function MarketFacts({ symbol, m }: { symbol: string; m: MarketRow | undefined }) {
  const { data: cfg } = useAppConfig();
  if (!m) return <Skeleton className="h-40" />;
  const oiUsd = m.openInterest !== null && m.markPx !== null ? m.openInterest * m.markPx : null;
  const fundingYear = m.fundingHourly !== null ? m.fundingHourly * 24 * 365 * 100 : null;
  const facts: Array<[string, ReactNode, ReactNode?]> = [
    ["24h change", <span className={cx((m.change24hPct ?? 0) > 0 ? "text-up" : (m.change24hPct ?? 0) < 0 ? "text-down" : "")}>{m.change24hPct === null ? "—" : fmtSigned(m.change24hPct, (v) => `${v.toFixed(2)}%`)}</span>, "Mark price against 24 hours ago"],
    ["24h volume", compactUsd(m.dayNtlVlm), "Traded on Hyperliquid"],
    ["Open interest", compactUsd(oiUsd), "Size of all open perp positions"],
    ["Funding", m.fundingHourly === null ? "—" : `${(m.fundingHourly * 100).toFixed(4)}%/h`, fundingYear === null ? undefined : `about ${fundingYear.toFixed(1)}% a year; paid from or to the deposit`],
    ["Volatility", m.sigma ? fmtPct(m.sigma * 100, 0) : "—", m.sigma ? `annualised, from ${m.volObservations} hourly prices` : "not enough price history yet"],
    ["Loss budget", `${fmtUsd(Number(cfg?.params.minBudgetUsd ?? 20))} – ${fmtUsd(m.maxBudgetUsd)}`, "per position on this market"],
  ];
  return (
    <>
      <div className="flex items-center gap-3">
        <TokenIcon symbol={symbol} size={40} />
        <div>
          <div className="text-[15px] text-text">
            {tokenName(symbol)} <span className="text-text-3">· {symbol}-USD</span>
          </div>
          <div className="text-[12px] text-text-3">{CATEGORY_LABEL[TOKENS[symbol]?.category ?? "all"]} · hedged with the {symbol} perp on Hyperliquid</div>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {facts.map(([label, value, sub]) => (
          <div key={label} className="inset px-3.5 py-3">
            <div className="text-[12px] text-text-3">{label}</div>
            <div className="num mt-1 text-[17px] text-text">{value}</div>
            {sub && <div className="mt-0.5 text-[11px] leading-4 text-text-3">{sub}</div>}
          </div>
        ))}
      </div>
      <p className="text-[12px] leading-5 text-text-3">
        Prices, volume, open interest and funding are live Hyperliquid mainnet data. Higher volatility makes the same budget buy less exposure; volume and open interest show how deep the venue is for the engine's hedge.
      </p>
    </>
  );
}

function KeyFigure({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: "up" | "down" | "warn" }) {
  return (
    <div className="inset px-2.5 py-2.5 sm:px-3 sm:py-3">
      <div className="text-[11px] text-text-3 sm:text-[12px]">{label}</div>
      <div className={cx("num mt-1 text-[15px] font-medium sm:text-[17px]", tone === "up" && "text-up", tone === "down" && "text-down", tone === "warn" && "text-warn", !tone && "text-text")}>{value}</div>
      {sub && <div className="num mt-0.5 text-[10px] leading-4 text-text-3 sm:text-[11px]">{sub}</div>}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Ticket                                                                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

function DirectionTiles({ side, onSide, symbol }: { side: Side; onSide: (s: Side) => void; symbol: string }) {
  const tile = (s: Side, icon: ReactNode, title: string, sub: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={side === s}
      onClick={() => onSide(s)}
      className={cx(
        "flex flex-col items-start rounded-[var(--radius-control)] border px-4 py-3 text-left transition-[border-color,background]",
        side === s ? (s === "call" ? "border-up/50 bg-up/[0.08]" : "border-down/50 bg-down/[0.08]") : "border-line bg-bg-inset hover:border-line-strong",
      )}
    >
      <span className={cx("flex items-center gap-1.5 text-[16px] font-medium", side === s ? (s === "call" ? "text-up" : "text-down") : "text-text")}>
        {icon} {title}
      </span>
      <span className="mt-0.5 text-[12px] text-text-3">{sub}</span>
    </button>
  );
  return (
    <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Direction">
      {tile("call", <ArrowUp size={16} />, "Up", `Call · gains if ${symbol} rises`)}
      {tile("put", <ArrowDown size={16} />, "Down", `Put · gains if ${symbol} falls`)}
    </div>
  );
}

function Field({ label, hint, right, children }: { label: string; hint?: ReactNode; right?: ReactNode; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-3">
        <span className="text-[13px] text-text-2">{label}</span>
        {right && <span className="text-[12px] text-text-3">{right}</span>}
      </div>
      {children}
      {hint && <div className="mt-1.5 text-[12px] leading-5 text-text-3">{hint}</div>}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Page                                                                                                                */
/* ------------------------------------------------------------------------------------------------------------------ */

export function TradePage() {
  const { data: cfg } = useAppConfig();
  const { data: mk } = useMarkets(true);
  const { address, isConnected } = useAccount();
  const openWallet = useWalletModal((s) => s.setOpen);
  const navigate = useNavigate();
  const [prefill] = useState(() => readPrefill());
  const [symbol, setSymbolState] = useState(prefill.market);
  const search = useRouterState({ select: (s) => s.location.searchStr });
  const setSymbol = (s: string) => {
    if (s === symbol) return;
    setStrike(null);
    setQuote(null);
    setSymbolState(s);
    const u = new URL(location.href);
    u.searchParams.set("market", s);
    history.replaceState(history.state, "", u);
  };
  // A ticker link (/trade?market=SOL) while already on this page switches the market.
  useEffect(() => {
    const m = (new URLSearchParams(search).get("market") ?? "").toUpperCase();
    if (isListed(m) && m !== symbol) setSymbol(m);
  }, [search]); // eslint-disable-line react-hooks/exhaustive-deps
  const [interval, setInterval_] = useState("1h");
  const [side, setSide] = useState<Side>(prefill.side);
  const [termDays, setTermDays] = useState(prefill.term);
  const [strike, setStrike] = useState<number | null>(prefill.strike);
  const [budgetText, setBudgetText] = useState(prefill.budget);
  const ex = cfg?.execution ?? null;
  const hasSim = Boolean(cfg?.manifest.contracts.accountFactory);
  const pilotOk = Boolean(ex && !ex.paused && (ex.access.public || (address && ex.access.allow.some((a) => a.toLowerCase() === address.toLowerCase()))));
  const [venuePick, setVenuePick] = useState<Venue | null>(null);
  // Real execution where it is the only venue (mainnet) or the wallet picked it; otherwise the simulated engine.
  const venue: Venue = !hasSim ? "hl" : venuePick === "hl" && pilotOk ? "hl" : "sim";
  const [quote, setQuote] = useState<QuoteResponse | null>(null);
  const [quoteErr, setQuoteErr] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [positionId, setPositionId] = useState<string | null>(prefill.position);
  const [review, setReview] = useState(false);
  const [acked, setAcked] = useLocalFlag(`strike:ack:${DISCLOSURE_VERSION}:${address ?? "anon"}`);
  const now = useNow();
  const tx = useTxRunner();
  const market = mk?.markets.find((m) => m.symbol === symbol);
  const budget = Number(budgetText);
  const spot = market?.oraclePx ?? null;
  const tick = market?.tick ?? 1;
  const decimals = tick < 1 ? Math.round(-Math.log10(tick)) : 0;
  const roundK = (k: number) => Number((Math.round(k / tick) * tick).toFixed(decimals));

  // Default strike: today's price, re-centred when the market changes.
  useEffect(() => {
    if (spot && (strike === null || Math.abs(strike / spot - 1) > 0.11)) setStrike(roundK(spot));
  }, [spot, symbol]); // eslint-disable-line react-hooks/exhaustive-deps
  // A position account belongs to one wallet and one market: forget it when either really changes (not when the
  // page first loads or the wallet connects, so "Finish opening" links keep their account).
  const ownerKey = useRef<{ address?: string; symbol: string }>({ address, symbol });
  useEffect(() => {
    const prev = ownerKey.current;
    const walletSwitched = Boolean(prev.address && address && prev.address !== address);
    if (walletSwitched || prev.symbol !== symbol) setPositionId(null);
    ownerKey.current = { address: address ?? prev.address, symbol };
  }, [address, symbol]);

  // Real execution has a lower budget cap: bring an over-cap budget down when it is picked.
  useEffect(() => {
    if (venue === "hl" && ex && Number(budgetText) > ex.limits.maxBudgetUsd) setBudgetText(String(ex.limits.maxBudgetUsd));
  }, [venue]); // eslint-disable-line react-hooks/exhaustive-deps

  const reqKey = JSON.stringify({ symbol, side, termDays, strike, budget, address, positionId, venue });
  const reqSeq = useRef(0);
  const requestQuote = async () => {
    if (!strike || !(budget > 0)) return;
    const seq = ++reqSeq.current;
    setLoading(true);
    try {
      const body = { market: symbol, side, strike, termDays, budget, owner: address, positionId: positionId ?? undefined, venue };
      let q: QuoteResponse;
      try {
        q = await post<QuoteResponse>("/quotes", body);
      } catch (e) {
        // A server-side hiccup (for example Hyperliquid briefly rate-limiting) usually clears in a second: retry once quietly.
        if (!(e instanceof ApiFailure && e.status >= 500) && e instanceof ApiFailure) throw e;
        await new Promise((r) => setTimeout(r, 1500));
        if (seq !== reqSeq.current) return;
        q = await post<QuoteResponse>("/quotes", body);
      }
      if (seq !== reqSeq.current) return;
      setQuote(q);
      setQuoteErr(null);
    } catch (e) {
      if (seq === reqSeq.current) {
        setQuoteErr(e);
        setQuote(null);
      }
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  };
  useEffect(() => {
    const t = setTimeout(requestQuote, 300);
    return () => clearTimeout(t);
  }, [reqKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const q = quote?.quote;
  const secondsLeft = quote?.expiresAt ? Math.max(0, Math.round(quote.expiresAt - now)) : null;
  const stale = secondsLeft !== null && secondsLeft <= 0;
  const breakeven = q && q.units > 0 ? (q.isCall ? q.strike + q.budget / q.units : q.strike - q.budget / q.units) : null;

  // Opening checklist, read from chain.
  // The quote names the factory and USDC of its venue; before a quote, fall back to the manifest.
  const factory = quote?.onchain
    ? { chainId: quote.onchain.chainId, address: quote.onchain.factory }
    : venue === "hl"
      ? cfg?.manifest.contracts.hlAccountFactory
      : cfg?.manifest.contracts.accountFactory;
  const tradeChain = factory?.chainId;
  const usdc = (quote?.onchain?.usdc ?? (venue === "hl" ? cfg?.manifest.contracts.usdcCircle?.address : cfg?.manifest.tokens.usdc.hyperEvm)) as Address | undefined;
  const real = venue === "hl";
  const usdcName = real ? (ex?.network === "testnet" ? "Circle test USDC" : "USDC") : "test USDC";
  const acct = quote?.account;
  const fundAmount = BigInt(quote?.actions.find((a) => a.key === "fund")?.amount ?? "0");
  const reads = useReadContracts({
    allowFailure: true,
    contracts:
      quote?.positionId && factory && acct && usdc
        ? [
            { chainId: factory.chainId as ChainId, address: factory.address, abi: accountFactoryAbi, functionName: "accountOf", args: [quote.positionId as `0x${string}`] },
            { chainId: factory.chainId as ChainId, address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [acct] },
            { chainId: factory.chainId as ChainId, address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [address!] },
          ]
        : [],
    query: { enabled: Boolean(quote?.positionId && address), refetchInterval: 4_000 },
  });
  const created = Boolean(reads.data?.[0]?.result && reads.data[0].result !== "0x0000000000000000000000000000000000000000");
  const acctBal = (reads.data?.[1]?.result as bigint | undefined) ?? 0n;
  const walletUsdc = (reads.data?.[2]?.result as bigint | undefined) ?? 0n;
  // Once the open transaction lands the engine moves the deposit out of the account, so its balance no longer
  // says anything about funding: never offer a top-up for a position that is already open.
  const [openedId, setOpenedId] = useState<string | null>(null);
  const opened = Boolean(quote?.positionId && openedId === quote.positionId);
  const funded = opened || (acctBal >= fundAmount && fundAmount > 0n);
  const shortfall = fundAmount > acctBal ? fundAmount - acctBal : 0n;
  const ready = Boolean(q?.ok && quote?.onchain);
  const gas = useBalance({ chainId: tradeChain as ChainId | undefined, address, query: { enabled: Boolean(address && tradeChain && review), refetchInterval: 8_000 } });
  const noGas = gas.data !== undefined && gas.data.value === 0n;

  const doCreate = async () => {
    if (!factory || !quote?.positionId || !quote.onchain) return;
    await tx.run({ chainId: factory.chainId as ChainId, address: factory.address, abi: accountFactoryAbi as Abi, functionName: "createAccount", args: [quote.positionId, Number(quote.onchain.quote.market)], label: "Create account" });
    setPositionId(quote.positionId);
    await reads.refetch();
  };
  const doFund = async () => {
    if (!usdc || !acct || !tradeChain) return;
    setPositionId(quote!.positionId!);
    await tx.run({ chainId: tradeChain, address: usdc, abi: erc20Abi as Abi, functionName: "transfer", args: [acct, shortfall], label: "Fund account" });
    await reads.refetch();
  };
  const doAuthorize = async () => {
    if (!quote?.onchain || !acct) return;
    const oq = quote.onchain.quote;
    const big = (k: string) => BigInt(oq[k] as string);
    const struct = {
      positionId: oq.positionId,
      owner: oq.owner,
      account: oq.account,
      market: Number(oq.market),
      isCall: Boolean(oq.isCall),
      strike: big("strike"),
      expiry: big("expiry"),
      budget: big("budget"),
      deposit: big("deposit"),
      engineFee: big("engineFee"),
      reservationNonce: oq.reservationNonce,
      deadline: big("deadline"),
      quoteDigest: oq.quoteDigest,
    };
    await tx.run({ chainId: quote.onchain.chainId as ChainId, address: acct, abi: simAccountAbi as Abi, functionName: "authorizeQuote", args: [struct, quote.onchain.signature], label: "Open position" });
    setOpenedId(quote.positionId!);
    void post("/sync").catch(() => undefined);
    setReview(false);
    void navigate({ to: "/positions/$id", params: { id: quote.positionId! } });
  };

  const chainName = (id?: number) => (id ? (CHAINS[id]?.name ?? `chain ${id}`) : "");
  const steps = [
    { key: "create", label: "Create your position account", sub: "A contract only your wallet can withdraw from.", chain: tradeChain, done: created, action: doCreate, enabled: ready && !created },
    {
      key: "fund",
      label: shortfall > 0n && acctBal > 0n ? `Top up the account (+${fmtUsd(Number(shortfall) / 1e6)})` : `Deposit ${fmtUsd(Number(fundAmount) / 1e6)} ${usdcName}`,
      sub: "The account holds it. Whatever the position does not use comes back to you.",
      chain: tradeChain,
      done: funded,
      action: doFund,
      enabled: ready && created && !funded,
    },
    { key: "authorize", label: "Open the position", sub: real ? "Signs this quote; the engine moves the deposit to Hyperliquid and places the first hedge order, usually within a minute." : "Signs this quote; the engine starts hedging within seconds.", chain: tradeChain, done: opened, action: doAuthorize, enabled: ready && created && funded && !opened && !stale && acked },
  ];
  const next = steps.find((s) => !s.done);
  const expiryDate = new Date(Date.now() + termDays * 86_400_000);
  const maxBudget = Math.min(market?.maxBudgetUsd ?? 1000, real && ex ? ex.limits.maxBudgetUsd : Infinity);
  const minBudget = Number(cfg?.params.minBudgetUsd ?? 20);
  const budgetBad = !(budget >= minBudget && budget <= maxBudget);
  const blocks = q?.blocks ?? [];
  const strikePct = strike && spot ? (strike / spot - 1) * 100 : null;
  const canReview = Boolean(q?.ok) && !budgetBad;

  if (cfg?.engineMode === "off") return <Callout>Trading is not open on this environment yet.</Callout>;

  const primary = !isConnected ? (
    <button className="btn btn-primary h-12 w-full text-[15px]" onClick={() => openWallet(true)}>
      Connect wallet to trade
    </button>
  ) : (
    <button className="btn btn-primary h-12 w-full text-[15px]" disabled={!canReview} onClick={() => setReview(true)}>
      {loading && !q ? <Loader2 size={16} className="animate-spin" /> : null}
      Review and open
    </button>
  );

  return (
    <div className="flex flex-col gap-4 pb-24 xl:pb-0">
      <IntroStrip />
      <MarketBar symbol={symbol} onSymbol={setSymbol} />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_400px] xl:grid-rows-[auto_1fr]">
        <div className="flex min-w-0 flex-col gap-4 xl:col-start-1 xl:row-start-1">
          <section className="card p-4 sm:p-5">
            <CandleChart symbol={symbol} strike={strike} sigma={market?.sigma ?? null} termDays={termDays} spot={spot} tick={tick} interval={interval} onInterval={setInterval_} onStrike={setStrike} breakeven={breakeven} payoffAt={q && q.units > 0 ? (p) => pnlAt(q, p) : null} />
          </section>
        </div>
        <aside className="flex min-w-0 flex-col xl:sticky xl:top-[116px] xl:col-start-2 xl:row-span-2 xl:row-start-1 xl:self-start">
          <section className="card overflow-hidden">
            <header className="flex items-center justify-between border-b border-line px-5 py-4">
              <h2 className="text-[15px] font-medium">New position</h2>
              {real ? <Badge tone="warn" title="Hedged with real orders on Hyperliquid">{ex?.network === "testnet" ? "Hyperliquid testnet" : "Hyperliquid"}</Badge> : <SimBadge />}
            </header>
            <div className="flex flex-col gap-5 p-5">
              {hasSim && pilotOk && ex && (
                <Field label="Execution" hint={real ? `Real orders on Hyperliquid ${ex.network}, funded with ${usdcName}. Pilot limits: budget up to ${fmtUsd(ex.limits.maxBudgetUsd)}, ${ex.markets.join(", ")} only.` : "Simulated fills at Hyperliquid prices, funded with test USDC from the faucet."}>
                  <div className="grid grid-cols-2 gap-1 rounded-[var(--radius-control)] border border-line bg-bg-inset p-1" role="radiogroup" aria-label="Execution">
                    {(["sim", "hl"] as const).map((v) => (
                      <button key={v} role="radio" aria-checked={venue === v} onClick={() => setVenuePick(v)} className={cx("h-8 rounded-md text-sm transition-colors", venue === v ? "bg-white/10 text-text" : "text-text-2 hover:text-text")}>
                        {v === "sim" ? "Simulated" : "Hyperliquid (pilot)"}
                      </button>
                    ))}
                  </div>
                </Field>
              )}
              {real && ex && !ex.markets.includes(symbol) && <Callout tone="warn">Real execution is available on {ex.markets.join(", ")} for now. Pick one of those markets above.</Callout>}
              <DirectionTiles side={side} onSide={setSide} symbol={symbol} />

              <Field label="Most you are willing to lose" right={`${fmtUsd(minBudget)} – ${fmtUsd(maxBudget)}`} hint={budgetBad ? <span className="text-warn">Pick a budget between {fmtUsd(minBudget)} and {fmtUsd(maxBudget)}.</span> : "This is your loss budget. Your gains are not capped."}>
                <div className="flex gap-2">
                  <label className="relative flex-1">
                    <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 font-mono text-text-3">$</span>
                    <input className="field !pl-7 text-[15px]" inputMode="decimal" value={budgetText} onChange={(e) => setBudgetText(e.target.value.replace(/[^0-9.]/g, ""))} aria-label="Loss budget in USDC" />
                  </label>
                  {(real ? [...new Set([minBudget, Math.round((minBudget + maxBudget) / 2), maxBudget])].filter((b) => b >= minBudget && b <= maxBudget) : [50, 100, 250]).map((b) => (
                    <button key={b} type="button" onClick={() => setBudgetText(String(b))} className={cx("rounded-[var(--radius-control)] border px-2.5 font-mono text-[13px] transition-colors", budget === b ? "border-white/40 bg-white/10 text-text" : "border-line bg-bg-inset text-text-2 hover:text-text")}>
                      ${b}
                    </button>
                  ))}
                </div>
              </Field>

              <Field label="How long" hint={`Closes ${expiryDate.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })} if you have not closed it earlier. You can close any time.`}>
                <div className="grid grid-cols-3 gap-1 rounded-[var(--radius-control)] border border-line bg-bg-inset p-1" role="radiogroup" aria-label="Term">
                  {(cfg?.terms ?? [1, 7, 30]).map((t) => (
                    <button key={t} role="radio" aria-checked={termDays === t} onClick={() => setTermDays(t)} className={cx("h-8 rounded-md text-sm transition-colors", termDays === t ? "bg-white/10 text-text" : "text-text-2 hover:text-text")}>
                      {t} day{t > 1 ? "s" : ""}
                    </button>
                  ))}
                </div>
              </Field>

              <Field
                label="Strike price"
                right={strikePct === null ? "" : Math.abs(strikePct) < 0.05 ? "today's price" : `${fmtSigned(strikePct, (v) => `${v.toFixed(1)}%`)} from today`}
                hint={`Taller bars buy more exposure, but ${symbol} must move further ${side === "call" ? "up" : "down"} before you gain.`}
              >
                <div className="flex gap-2">
                  <input className="field text-[15px]" inputMode="decimal" value={strike ?? ""} onChange={(e) => setStrike(Number(e.target.value) || null)} aria-label="Strike price" />
                  <button type="button" disabled={!spot} onClick={() => spot && setStrike(roundK(spot))} className="shrink-0 rounded-[var(--radius-control)] border border-line bg-bg-inset px-3 text-[13px] text-text-2 hover:text-text disabled:opacity-40">
                    Today
                  </button>
                </div>
                <StrikePicker symbol={symbol} side={side} budget={budget} termDays={termDays} tick={tick} strike={strike} spot={spot} onPick={setStrike} />
              </Field>

              {/* Live payoff next to the controls that change it; the full breakdown is in the review dialog. */}
              <div className="rounded-[var(--radius-control)] bg-bg-inset p-3.5">
                {quoteErr ? (
                  <ErrorNote error={quoteErr} retry={requestQuote} />
                ) : q && spot && q.units > 0 ? (
                  <>
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="text-[13px] text-text">Payoff at expiry</span>
                      <span className={cx("inline-flex items-center gap-1.5 text-[11px] text-text-3", loading && "opacity-60")}>
                        <span className={cx("inline-block h-1.5 w-1.5 rounded-full", stale ? "bg-warn" : "bg-up")} /> {stale ? "Quote expired" : "Live quote"}
                      </span>
                    </div>
                    <PayoffPlot q={q} spot={spot} tick={tick} symbol={symbol} compact />
                    <div className="mt-3 grid grid-cols-3 gap-2 border-t border-line pt-3 text-center">
                      <Mini label="You deposit" value={fmtUsd(q.totalUsdc)} />
                      <Mini label="Breakeven" value={breakeven ? fmtPrice(breakeven, tick) : "—"} />
                      <Mini label="Most you can lose" value={fmtUsd(q.budget)} tone="warn" />
                    </div>
                    <p className="mt-2 text-center text-[11px] leading-4 text-text-3">
                      {fmtUnits(q.units)} {symbol} exposure · drag the chart to try a price · model view, before fees
                    </p>
                  </>
                ) : (
                  <Skeleton className="h-[200px]" />
                )}
              </div>

              {blocks.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {blocks.map((b) => (
                    <Callout key={b.code} tone="warn">
                      {b.message}
                    </Callout>
                  ))}
                </div>
              )}

              <div className="max-xl:hidden">{primary}</div>
              <WalletUsdc chainId={tradeChain} usdc={usdc} address={address} name={usdcName} circle={real && ex?.network === "testnet"} />
              {isConnected && created && !funded && <p className="-mt-2 text-center text-[12px] text-text-3">You have an account waiting to be funded. Review to continue.</p>}
            </div>
          </section>
        </aside>
        <div className="flex min-w-0 flex-col xl:col-start-1 xl:row-start-2 xl:self-start">
          <ChartPanel symbol={symbol} market={market} address={address} />
        </div>

      </div>

      {/* Phones and tablets: the main action stays in reach. */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-bg/90 px-4 py-3 backdrop-blur xl:hidden">
        <div className="mx-auto flex max-w-3xl items-center gap-3">
          {q && (
            <div className="shrink-0 text-[12px] leading-4">
              <div className="text-text-3">Most you can lose</div>
              <div className="num text-[15px] text-warn">{fmtUsd(q.budget)}</div>
            </div>
          )}
          <div className="flex-1">{primary}</div>
        </div>
      </div>

      <Dialog
        open={review && Boolean(q)}
        onClose={() => setReview(false)}
        wide
        title="Review and open"
        subtitle={q ? <span>{side === "call" ? "Up" : "Down"} on {symbol} · strike {fmtPrice(q.strike, tick)} · {termDays} day{termDays > 1 ? "s" : ""}</span> : null}
        right={
          secondsLeft !== null && (
            <span className="flex items-center gap-2">
              {loading && <Loader2 size={14} className="animate-spin text-text-3" />}
              <Badge tone={stale || secondsLeft < 20 ? "warn" : "accent"}>{stale ? "expired" : `${secondsLeft}s`}</Badge>
            </span>
          )
        }
        footer={
          <div className="flex flex-col gap-3">
            {noGas && (
              <Callout tone="warn">
                Your wallet has no HYPE for gas on {chainName(tradeChain)}. Each step needs a tiny amount.{" "}
                <FundsLink what="gas" className="text-text underline decoration-white/30 underline-offset-2" />
              </Callout>
            )}
            {stale ? (
              <button className="btn btn-primary h-12 w-full" onClick={requestQuote}>
                <RefreshCw size={15} /> Get a fresh quote
              </button>
            ) : next ? (
              <button className="btn btn-primary h-12 w-full text-[15px]" disabled={!next.enabled || Boolean(tx.busy)} onClick={() => void next.action().catch(() => undefined)}>
                {tx.busy ? (
                  <>
                    <Loader2 size={16} className="animate-spin" /> Confirm in your wallet…
                  </>
                ) : (
                  <>
                    {steps.length > 1 && <span className="font-mono text-[12px] opacity-60">{steps.indexOf(next) + 1}/{steps.length}</span>} {next.label}
                  </>
                )}
              </button>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-text-3">
              <span>
                Wallet: <span className="num text-text-2">{fmtUsd(Number(walletUsdc) / 1e6)}</span> {usdcName} on {chainName(tradeChain)}
              </span>
              {q && walletUsdc < fundAmount - acctBal && !funded && (real ? (
                ex?.network === "testnet" && (
                  <a href="https://faucet.circle.com" target="_blank" rel="noreferrer" className="text-text underline decoration-white/30 underline-offset-2">
                    Get Circle test USDC
                  </a>
                )
              ) : (
                <FundsLink what="usdc" className="text-text underline decoration-white/30 underline-offset-2" />
              ))}
            </div>
          </div>
        }
      >
        {q && (
          <div className="flex flex-col gap-5">
            <div className="grid grid-cols-3 gap-2">
              <KeyFigure label="You deposit" value={fmtUsd(q.totalUsdc)} sub="unused part returned" />
              <KeyFigure label="Most you can lose" value={fmtUsd(q.budget)} tone="warn" sub="your budget" />
              <KeyFigure label="Upside" value="Open" tone="up" sub={`${fmtUnits(q.units)} ${symbol} exposure`} />
            </div>

            <div>
              <div className="eyebrow mb-1.5">Where the deposit goes</div>
              {q.costLines.map((l) => (
                <Row
                  key={l.key}
                  label={
                    <a href={`${SITE}${l.docs}`} target="_blank" rel="noreferrer" className="hover:text-text">
                      {l.label}
                      {l.refundable && <span className="ml-1.5 rounded bg-up/10 px-1.5 py-px text-[10px] text-up">refundable</span>}
                    </a>
                  }
                  value={l.variable ? <span className="text-text-3">variable</span> : fmtUsd(l.usd)}
                />
              ))}
              <div className="mt-1 border-t border-line pt-1">
                <Row label={<span className="text-text">Total to deposit</span>} value={<span className="font-medium text-text">{fmtUsd(q.totalUsdc)}</span>} />
              </div>
              <p className="mt-1 text-[12px] text-text-3">Plus a little gas on {chainName(tradeChain)}. Venue fees, slippage and funding are paid from the deposit as they happen.</p>
            </div>

            <details className="inset p-3 text-sm">
              <summary className="cursor-pointer text-text-2">Model detail</summary>
              <div className="mt-2">
                <Row label="Oracle price" value={`${fmtPrice(q.spot, tick)} · ${new Date(q.oracleTs * 1000).toISOString().slice(11, 19)} UTC`} />
                <Row label="Volatility" value={q.sigma ? `${(q.sigma * 100).toFixed(1)}% · ${quote?.vol.observations} obs` : "—"} hint={quote?.vol.version} />
                <Row label="Model value per unit" value={fmtUsd(q.modelValue)} />
                <Row label="Option units" value={fmtUnits(q.units)} />
                <Row label="Delta" value={q.delta.toFixed(4)} />
                <Row label="Opening hedge" value={`${fmtSigned(q.hedgeUnits, fmtUnits)} ${symbol} · ${fmtUsd(q.hedgeUsd)}`} />
                <Row label="Face notional" value={`${fmtUsd(q.notional)} · ${q.notionalMultiple.toFixed(1)}× budget`} />
                {quote?.tier ? <Row label="Staking tier" value={`Tier ${quote.tier} · −${q.tierDiscountPct}%`} /> : null}
              </div>
            </details>

            {!acked && (
              <label className="flex items-start gap-3 rounded-[var(--radius-control)] border border-warn/30 bg-warn/5 p-3 text-[13px] leading-5 text-text-2">
                <input type="checkbox" className="mt-1" checked={acked} onChange={(e) => setAcked(e.target.checked)} />
                <span>
                  <span className="text-text">I understand the budget is a target, not a guarantee.</span> The engine closes the position as losses near the budget, but a sudden gap or a thin market can take a loss past it. {IS_TESTNET ? "This is the testnet: test tokens with no value." : "This uses real USDC: you can lose your whole budget."}{" "}
                  <a className="text-text underline decoration-white/30 underline-offset-2" href={`${SITE}/legal/risk`} target="_blank" rel="noreferrer">
                    Risk disclosure
                  </a>
                </span>
              </label>
            )}
            {acked && (
              <p className="flex items-center gap-2 text-[12px] text-text-3">
                <ShieldCheck size={14} /> Only your wallet can withdraw from the position account.
              </p>
            )}
            <div>
              <div className="eyebrow mb-2">Steps · each one asks your wallet to confirm</div>
              <ol className="flex flex-col gap-2">
                {steps.map((s, i) => (
                  <li key={s.key} className={cx("flex items-start gap-3 rounded-[var(--radius-control)] border px-3 py-2.5", s === next ? "border-white/25 bg-white/[0.03]" : "border-line", s.done && "opacity-60")}>
                    <span className={cx("mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border font-mono text-[11px]", s.done ? "border-up text-up" : s === next ? "border-white/40 text-text" : "border-line text-text-3")}>{s.done ? <Check size={13} /> : i + 1}</span>
                    <div className="min-w-0 flex-1">
                      <div className="text-sm text-text">{s.label}</div>
                      <div className="text-[12px] text-text-3">
                        {s.sub} <span className="font-mono">· {chainName(s.chain)}</span>
                      </div>
                    </div>
                  </li>
                ))}
              </ol>
            </div>

            {quoteErr ? <ErrorNote error={quoteErr} retry={requestQuote} /> : null}
          </div>
        )}
      </Dialog>
    </div>
  );
}

/** The wallet's USDC under the ticket, with a pointer to how to get more. */
function WalletUsdc({ chainId, usdc, address, name = "test USDC", circle = false }: { chainId?: number; usdc?: Address; address?: Address; name?: string; circle?: boolean }) {
  const bal = useReadContract({ chainId: chainId as ChainId | undefined, address: usdc, abi: erc20Abi, functionName: "balanceOf", args: address ? [address] : undefined, query: { enabled: Boolean(usdc && address), refetchInterval: 15_000 } });
  if (!address) return null;
  return (
    <div className="-mt-2 flex items-center justify-between text-[12px]">
      <span className="text-text-3">
        Your {name} <span className="num ml-1 text-text-2">{bal.data === undefined ? "…" : fmtUsd(Number(bal.data) / 1e6)}</span>
      </span>
      {circle ? (
        <a href="https://faucet.circle.com" target="_blank" rel="noreferrer" className="text-text-2 underline decoration-white/30 underline-offset-2 hover:text-text">
          Get more
        </a>
      ) : (
        <FundsLink what="usdc" className="text-text-2 underline decoration-white/30 underline-offset-2 hover:text-text" />
      )}
    </div>
  );
}

function Mini({ label, value, tone }: { label: string; value: ReactNode; tone?: "warn" }) {
  return (
    <div>
      <div className="text-[11px] text-text-3">{label}</div>
      <div className={cx("num mt-0.5 text-[15px]", tone === "warn" ? "text-warn" : "text-text")}>{value}</div>
    </div>
  );
}

