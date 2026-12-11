import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CandlestickSeries, ColorType, CrosshairMode, createChart, HistogramSeries, LineSeries, LineStyle, PriceScaleMode, type IChartApi, type ISeriesApi, type IPriceLine, type UTCTimestamp } from "lightweight-charts";
import { BarChart3, Camera, CandlestickChart, GripHorizontal, LineChart, Maximize2, Minimize2 } from "lucide-react";
import { fmtPrice, fmtUsd, idealPayoff } from "@strike/core";
import { api } from "../lib/api";
import { cx, Segmented, Skeleton } from "./ui";

interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
}
interface CandleResp {
  candles: Candle[];
  asOf: number;
  source: string;
}

export const CANDLE_INTERVALS = ["1m", "5m", "15m", "1h", "4h", "1d"] as const;
const UP = "#3ddc97";
const DOWN = "#ff6b6b";

const pref = <T,>(k: string, d: T): T => {
  try {
    const v = localStorage.getItem(`strike.chart.${k}`);
    return v === null ? d : (JSON.parse(v) as T);
  } catch {
    return d;
  }
};
const savePref = (k: string, v: unknown) => {
  try {
    localStorage.setItem(`strike.chart.${k}`, JSON.stringify(v));
  } catch {
    /* storage unavailable: keep the choice for this visit only */
  }
};
const compact = (v: number) => new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v);
const barDate = (t: number, intraday: boolean) =>
  new Date(t * 1000).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", ...(intraday ? { hour: "2-digit", minute: "2-digit", hour12: false } : {}), timeZone: "UTC" }) + (intraday ? " UTC" : "");

type ScaleMode = "normal" | "percent" | "log";

/**
 * Price chart for the trade page (TRD-02): candles or line, volume, a legend that follows the cursor,
 * the strike (drag it to move the strike), breakeven, the ±1σ range at expiry, and what the position
 * would pay at expiry if the price ended where the cursor is.
 */
export function CandleChart({
  symbol,
  strike,
  sigma,
  termDays,
  spot,
  tick,
  interval,
  onInterval,
  onStrike,
  breakeven,
  payoffAt,
}: {
  symbol: string;
  strike: number | null;
  sigma: number | null;
  termDays: number;
  spot: number | null;
  tick: number;
  interval: string;
  onInterval: (i: string) => void;
  onStrike?: (k: number) => void;
  breakeven?: number | null;
  payoffAt?: ((price: number) => number) | null;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const candles = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const line = useRef<ISeriesApi<"Line"> | null>(null);
  const vol = useRef<ISeriesApi<"Histogram"> | null>(null);
  const lines = useRef<IPriceLine[]>([]);
  const byTime = useRef(new Map<number, Candle>());
  const last = useRef<Candle | null>(null);
  const [kind, setKind] = useState<"candles" | "line">(() => pref("kind", "candles"));
  const kindRef = useRef(kind);
  kindRef.current = kind;
  /** The series on screen: price lines and pixel/price conversions use it. */
  const active = () => (kindRef.current === "line" ? line.current : candles.current);
  const [showVol, setShowVol] = useState<boolean>(() => pref("volume", true));
  const [scale, setScale] = useState<ScaleMode>("normal");
  const [auto, setAuto] = useState(true);
  const [full, setFull] = useState(false);
  const [hover, setHover] = useState<{ bar: Candle | null; price: number | null }>({ bar: null, price: null });
  const [strikeY, setStrikeY] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const precision = Math.max(0, Math.min(10, Math.round(-Math.log10(tick))));
  const { data, isLoading, isError } = useQuery({ queryKey: ["candles", symbol, interval], queryFn: () => api<CandleResp>(`/markets/${symbol}/candles?interval=${interval}`), refetchInterval: interval === "1m" ? 15_000 : 30_000 });

  /** Where the strike line sits, in pixels from the top of the chart; null when it is off screen. */
  const placeStrike = useCallback(() => {
    const s = active();
    const box = el.current;
    if (!s || !box || !strike) return setStrikeY(null);
    const y = s.priceToCoordinate(strike);
    const paneH = box.clientHeight - (chart.current?.timeScale().height() ?? 0);
    setStrikeY(y === null || y < 4 || y > paneH - 4 ? null : y);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [strike]);
  const placeRef = useRef(placeStrike);
  placeRef.current = placeStrike;

  useEffect(() => {
    if (!el.current) return;
    const ro = new ResizeObserver(() => requestAnimationFrame(() => placeRef.current()));
    ro.observe(el.current);
    const c = createChart(el.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: "#767c88", fontFamily: "Geist Mono Variable, ui-monospace", fontSize: 11 },
      grid: { vertLines: { color: "rgba(255,255,255,0.04)" }, horzLines: { color: "rgba(255,255,255,0.04)" } },
      rightPriceScale: { borderColor: "rgba(255,255,255,0.08)", scaleMargins: { top: 0.14, bottom: 0.16 } },
      timeScale: { borderColor: "rgba(255,255,255,0.08)", timeVisible: true, secondsVisible: false, rightOffset: 4 },
      crosshair: { mode: CrosshairMode.Normal, vertLine: { color: "rgba(255,255,255,0.28)", labelBackgroundColor: "#22252b" }, horzLine: { color: "rgba(255,255,255,0.28)", labelBackgroundColor: "#22252b" } },
      localization: { timeFormatter: (t: number) => barDate(t, true) },
    });
    const priceFormat = { type: "price" as const, precision, minMove: tick };
    vol.current = c.addSeries(HistogramSeries, { priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
    c.priceScale("vol").applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
    candles.current = c.addSeries(CandlestickSeries, { upColor: UP, downColor: DOWN, borderVisible: false, wickUpColor: UP, wickDownColor: DOWN, priceFormat });
    line.current = c.addSeries(LineSeries, { color: "#e6e8eb", lineWidth: 2, priceFormat, visible: false, crosshairMarkerRadius: 4 });
    c.subscribeCrosshairMove((p) => {
      if (!p.point || p.time === undefined) return setHover({ bar: null, price: null });
      const bar = byTime.current.get(Number(p.time)) ?? null;
      setHover({ bar, price: active()?.coordinateToPrice(p.point.y) ?? null });
    });
    c.timeScale().subscribeVisibleLogicalRangeChange(() => requestAnimationFrame(() => placeRef.current()));
    chart.current = c;
    return () => {
      ro.disconnect();
      c.remove();
      chart.current = null;
      candles.current = line.current = vol.current = null;
    };
    // Rebuilt when the market's tick arrives so prices show at the right precision.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);

  useEffect(() => {
    if (!candles.current || !line.current || !vol.current || !data) return;
    byTime.current = new Map(data.candles.map((k) => [k.t, k]));
    last.current = data.candles.at(-1) ?? null;
    candles.current.setData(data.candles.map((k) => ({ time: k.t as UTCTimestamp, open: k.o, high: k.h, low: k.l, close: k.c })));
    line.current.setData(data.candles.map((k) => ({ time: k.t as UTCTimestamp, value: k.c })));
    vol.current.setData(data.candles.map((k) => ({ time: k.t as UTCTimestamp, value: (k.v ?? 0) * k.c, color: k.c >= k.o ? "rgba(61,220,151,0.28)" : "rgba(255,107,107,0.28)" })));
    requestAnimationFrame(placeStrike);
  }, [data, tick, placeStrike]);

  // The latest bar follows the live price between candle refreshes.
  useEffect(() => {
    const b = last.current;
    if (!spot || !b || !candles.current || !line.current) return;
    const nb = { ...b, c: spot, h: Math.max(b.h, spot), l: Math.min(b.l, spot) };
    last.current = nb;
    byTime.current.set(nb.t, nb);
    candles.current.update({ time: nb.t as UTCTimestamp, open: nb.o, high: nb.h, low: nb.l, close: nb.c });
    line.current.update({ time: nb.t as UTCTimestamp, value: nb.c });
  }, [spot, data]);

  useEffect(() => {
    candles.current?.applyOptions({ visible: kind === "candles" });
    line.current?.applyOptions({ visible: kind === "line" });
    vol.current?.applyOptions({ visible: showVol });
    savePref("kind", kind);
    savePref("volume", showVol);
    requestAnimationFrame(placeStrike);
  }, [kind, showVol, tick, full, placeStrike]);

  useEffect(() => {
    chart.current?.priceScale("right").applyOptions({ mode: scale === "percent" ? PriceScaleMode.Percentage : scale === "log" ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal, autoScale: auto });
    requestAnimationFrame(placeStrike);
  }, [scale, auto, tick, placeStrike]);

  const owner = useRef<ISeriesApi<"Candlestick"> | ISeriesApi<"Line"> | null>(null);
  useEffect(() => {
    const s = active();
    if (!s) return;
    try {
      lines.current.forEach((l) => owner.current?.removePriceLine(l));
    } catch {
      /* the old series went with a rebuilt chart */
    }
    lines.current = [];
    owner.current = s;
    if (strike) lines.current.push(s.createPriceLine({ price: strike, color: "#f2f3f5", lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: "" }));
    if (breakeven && Number.isFinite(breakeven)) lines.current.push(s.createPriceLine({ price: breakeven, color: "rgba(61,220,151,0.7)", lineWidth: 1, lineStyle: LineStyle.SparseDotted, axisLabelVisible: true, axisLabelColor: "#1d3b2f", axisLabelTextColor: UP, title: "breakeven" }));
    if (spot && sigma) {
      const sd = sigma * Math.sqrt((termDays * 86_400) / 31_536_000);
      for (const [p, t] of [[spot * Math.exp(sd), "+1σ at expiry"], [spot * Math.exp(-sd), "−1σ at expiry"]] as const)
        lines.current.push(s.createPriceLine({ price: p, color: "rgba(245,184,75,0.55)", lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: t }));
    }
    requestAnimationFrame(placeStrike);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [strike, breakeven, sigma, spot, termDays, tick, data, kind, placeStrike]);

  useEffect(() => {
    if (!full) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setFull(false);
    window.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [full]);

  // Drag the strike handle: the chart stops panning while the handle is held.
  const drag = (e: React.PointerEvent<HTMLDivElement>) => {
    const s = active();
    const box = el.current;
    if (!s || !box || !onStrike || !spot) return;
    const k = s.coordinateToPrice(e.clientY - box.getBoundingClientRect().top);
    if (k === null) return;
    const next = Number(Math.min(spot * 1.25, Math.max(spot * 0.75, Math.round(Number(k) / tick) * tick)).toFixed(precision));
    if (next !== strike) onStrike(next);
  };

  const save = () => {
    const c = chart.current;
    if (!c) return;
    const shot = c.takeScreenshot();
    const r = shot.width / (el.current?.clientWidth || shot.width);
    const head = Math.round(34 * r);
    const out = document.createElement("canvas");
    out.width = shot.width;
    out.height = shot.height + head;
    const g = out.getContext("2d");
    if (!g) return;
    g.fillStyle = "#0b0c0e";
    g.fillRect(0, 0, out.width, out.height);
    g.font = `${Math.round(12 * r)}px ui-monospace, monospace`;
    g.fillStyle = "#c9ccd1";
    g.textBaseline = "middle";
    g.fillText(`STRIKE · ${symbol}-USD · ${interval}${strike ? ` · strike ${fmtPrice(strike, tick)}` : ""} · ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`, Math.round(12 * r), head / 2);
    g.drawImage(shot, 0, head);
    out.toBlob((b) => {
      if (!b) return;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(b);
      a.download = `STRIKE-${symbol}-${interval}-${new Date().toISOString().slice(0, 10)}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2_000);
    }, "image/png");
  };

  const shown = hover.bar ?? last.current;
  const prev = shown ? (data?.candles[data.candles.findIndex((k) => k.t === shown.t) - 1] ?? null) : null;
  const chg = shown ? shown.c - (prev?.c ?? shown.o) : 0;
  const chgPct = shown ? (chg / (prev?.c ?? shown.o)) * 100 : 0;
  const tone = chg >= 0 ? "text-up" : "text-down";
  const intraday = interval !== "1d";
  const atPrice = hover.price !== null && hover.price > 0 ? hover.price : null;
  const pay = atPrice !== null && payoffAt ? payoffAt(atPrice) : null;
  const toolBtn = "flex h-8 w-8 items-center justify-center rounded-md text-text-2 transition-colors hover:bg-white/[0.06] hover:text-text";

  return (
    <div ref={wrap} className={cx(full && "fixed inset-0 z-[70] flex flex-col bg-bg p-4 sm:p-6")} role={full ? "dialog" : undefined} aria-label={full ? `${symbol} chart, full screen` : undefined}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <Segmented label="Candle interval" value={interval} onChange={onInterval} options={CANDLE_INTERVALS.map((v) => ({ value: v, label: v }))} />
        <div className="flex items-center gap-0.5 rounded-[var(--radius-control)] border border-line bg-bg-inset p-0.5" role="toolbar" aria-label="Chart tools">
          <button className={toolBtn} onClick={() => setKind(kind === "candles" ? "line" : "candles")} aria-label={kind === "candles" ? "Show a line" : "Show candles"} title={kind === "candles" ? "Show a line" : "Show candles"}>
            {kind === "candles" ? <LineChart size={15} /> : <CandlestickChart size={15} />}
          </button>
          <button className={cx(toolBtn, showVol && "text-text")} onClick={() => setShowVol(!showVol)} aria-pressed={showVol} aria-label="Volume" title={showVol ? "Hide volume" : "Show volume"}>
            <BarChart3 size={15} />
          </button>
          <span className="mx-0.5 h-4 w-px bg-line" />
          <button className={toolBtn} onClick={() => setFull(!full)} aria-label={full ? "Exit full screen" : "Full screen"} title={full ? "Exit full screen (Esc)" : "Full screen"}>
            {full ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </button>
          <button className={toolBtn} onClick={save} aria-label="Save the chart as an image" title="Save as image">
            <Camera size={15} />
          </button>
        </div>
      </div>
      <div className={cx("relative", full ? "min-h-0 flex-1" : "h-[340px] xl:h-[500px]")}>
        {isLoading && <Skeleton className="absolute inset-0 h-full" />}
        {isError && !data && <p className="absolute inset-0 flex items-center justify-center text-[13px] text-text-3">Prices for this interval are unavailable right now. Try another interval.</p>}
        <div ref={el} className="h-full w-full" onPointerMove={() => !dragging && placeStrike()} onWheel={() => requestAnimationFrame(placeStrike)} />

        {/* Legend: follows the cursor, otherwise shows the latest bar. */}
        {shown && (
          <div className="pointer-events-none absolute left-1 top-0 z-[3] flex max-w-[calc(100%-90px)] flex-col gap-1 font-mono text-[11px] leading-4">
            <div className="text-[12px] text-text">
              {symbol}-USD · {interval} <span className="text-text-3 max-sm:hidden">· Hyperliquid mainnet</span>
            </div>
            <div className="flex flex-wrap gap-x-2.5 text-text-3">
              {kind === "candles" && (
                <>
                  <span className="max-sm:hidden">
                    O <span className={tone}>{fmtPrice(shown.o, tick)}</span>
                  </span>
                  <span className="max-sm:hidden">
                    H <span className={tone}>{fmtPrice(shown.h, tick)}</span>
                  </span>
                  <span className="max-sm:hidden">
                    L <span className={tone}>{fmtPrice(shown.l, tick)}</span>
                  </span>
                </>
              )}
              <span>
                C <span className={tone}>{fmtPrice(shown.c, tick)}</span>
              </span>
              <span className={tone}>
                {chg >= 0 ? "+" : "−"}
                {fmtPrice(Math.abs(chg), tick)} ({chgPct >= 0 ? "+" : "−"}
                {Math.abs(chgPct).toFixed(2)}%)
              </span>
            </div>
            <div className="flex flex-wrap gap-x-2.5 text-text-3">
              <span>{barDate(shown.t, intraday)}</span>
              {showVol && shown.v !== undefined && <span className="max-sm:hidden">Vol ${compact(shown.v * shown.c)}</span>}
            </div>
            {pay !== null && atPrice !== null && !dragging && (
              <div className="mt-0.5 w-fit rounded-md border border-line bg-bg/85 px-2 py-1 text-text-2 backdrop-blur">
                Ends at {fmtPrice(atPrice, tick)} → your position{" "}
                <span className={pay > 0.005 ? "text-up" : pay < -0.005 ? "text-down" : "text-text"}>
                  {pay >= 0 ? "+" : "−"}
                  {fmtUsd(Math.abs(pay))}
                </span>
              </div>
            )}
          </div>
        )}

        {/* The strike handle: drag it up or down to set the strike. */}
        {strike && strikeY !== null && onStrike && (
          <div
            className="absolute left-0 z-[4] flex h-3 -translate-y-1/2 cursor-ns-resize touch-none items-center"
            style={{ top: strikeY, right: (chart.current?.priceScale("right").width() ?? 60) + 2 }}
            onPointerDown={(e) => {
              e.preventDefault();
              e.currentTarget.setPointerCapture(e.pointerId);
              chart.current?.applyOptions({ handleScroll: false, handleScale: false });
              setDragging(true);
            }}
            onPointerMove={(e) => {
              if (!dragging) return;
              drag(e);
              placeStrike();
            }}
            onPointerUp={() => {
              chart.current?.applyOptions({ handleScroll: true, handleScale: true });
              setDragging(false);
            }}
            onPointerCancel={() => {
              chart.current?.applyOptions({ handleScroll: true, handleScale: true });
              setDragging(false);
            }}
            role="slider"
            aria-label="Strike price"
            aria-valuenow={strike}
            aria-valuetext={fmtPrice(strike, tick)}
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
              e.preventDefault();
              const step = tick * Math.max(1, Math.round((strike * 0.0025) / tick));
              onStrike(Number((strike + (e.key === "ArrowUp" ? step : -step)).toFixed(precision)));
            }}
            title="Drag to move the strike"
          >
            <span className={cx("ml-1 flex select-none items-center gap-1 whitespace-nowrap rounded-md border px-1.5 py-0.5 font-mono text-[11px] leading-4 shadow-lg transition-colors", dragging ? "border-white bg-white text-black" : "border-white/30 bg-[#1a1c20] text-text hover:border-white/60")}>
              <GripHorizontal size={12} className="opacity-70" /> Strike {fmtPrice(strike, tick)}
            </span>
          </div>
        )}

        {/* Scale controls, bottom right of the plot. */}
        <div className="absolute bottom-8 z-[3] flex items-center gap-0.5 rounded-md border border-line bg-bg/85 p-0.5 font-mono text-[11px] backdrop-blur" style={{ right: (chart.current?.priceScale("right").width() ?? 60) + 8 }}>
          {(
            [
              ["percent", "%", "Show the price scale as % change"],
              ["log", "log", "Logarithmic price scale"],
            ] as const
          ).map(([m, label, t]) => (
            <button key={m} title={t} aria-pressed={scale === m} onClick={() => setScale(scale === m ? "normal" : m)} className={cx("rounded px-1.5 py-0.5 transition-colors", scale === m ? "bg-white/10 text-text" : "text-text-3 hover:text-text")}>
              {label}
            </button>
          ))}
          <button title="Fit the price scale to the visible bars" aria-pressed={auto} onClick={() => setAuto(true)} className={cx("rounded px-1.5 py-0.5 transition-colors", auto ? "bg-white/10 text-text" : "text-text-3 hover:text-text")}>
            auto
          </button>
          <button
            title="Back to the latest bars"
            onClick={() => {
              setScale("normal");
              setAuto(true);
              chart.current?.timeScale().resetTimeScale();
              chart.current?.priceScale("right").applyOptions({ autoScale: true });
            }}
            className="rounded px-1.5 py-0.5 text-text-3 transition-colors hover:text-text"
          >
            reset
          </button>
        </div>
      </div>
      {!full && onStrike && <p className="mt-2 text-[11px] text-text-3 max-sm:hidden">Drag the strike tag on the chart to move it. Hover a price to see what the position would pay if it ended there.</p>}
    </div>
  );
}

/** Idealised expiry payoff net of the budget, labelled as a model (TRD-08). Never adds intrinsic payout to hedge P&L. */
export function PayoffChart({ units, strike, budget, isCall, spot, height = 180 }: { units: number; strike: number; budget: number; isCall: boolean; spot: number; height?: number }) {
  const W = 520;
  const H = height;
  const pad = { l: 8, r: 8, t: 14, b: 22 };
  const pts = useMemo(() => {
    const lo = Math.min(strike, spot) * 0.85;
    const hi = Math.max(strike, spot) * 1.15;
    const xs = Array.from({ length: 121 }, (_, i) => lo + ((hi - lo) * i) / 120);
    return xs.map((x) => ({ x, y: idealPayoff(units, strike, x, isCall) - budget }));
  }, [units, strike, budget, isCall, spot]);
  const xMin = pts[0]!.x;
  const xMax = pts[pts.length - 1]!.x;
  const yMin = -budget * 1.15;
  const yMax = Math.max(budget * 1.5, ...pts.map((p) => p.y)) * 1.05;
  const X = (x: number) => pad.l + ((x - xMin) / (xMax - xMin)) * (W - pad.l - pad.r);
  const Y = (y: number) => pad.t + ((yMax - y) / (yMax - yMin)) * (H - pad.t - pad.b);
  const path = pts.map((p, i) => `${i ? "L" : "M"}${X(p.x).toFixed(1)},${Y(Math.min(p.y, yMax)).toFixed(1)}`).join("");
  const breakeven = isCall ? strike + budget / units : strike - budget / units;
  return (
    <figure>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={`Model payoff at expiry: loss limited to the ${fmtUsd(budget)} budget in the model; breakeven near ${fmtPrice(breakeven)}`}>
        <line x1={pad.l} x2={W - pad.r} y1={Y(0)} y2={Y(0)} stroke="rgba(255,255,255,0.12)" />
        <line x1={pad.l} x2={W - pad.r} y1={Y(-budget)} y2={Y(-budget)} stroke="#f5b84b" strokeDasharray="3 4" strokeOpacity="0.7" />
        <text x={W - pad.r} y={Y(-budget) - 5} textAnchor="end" fontSize="10" fill="#f5b84b" fontFamily="monospace">
          budget floor −{fmtUsd(budget)}
        </text>
        <line x1={X(strike)} x2={X(strike)} y1={pad.t} y2={H - pad.b} stroke="#f2f3f5" strokeDasharray="4 4" strokeOpacity="0.6" />
        <text x={X(strike) + 4} y={pad.t + 8} fontSize="10" fill="#f2f3f5" fontFamily="monospace">
          K
        </text>
        <line x1={X(spot)} x2={X(spot)} y1={pad.t} y2={H - pad.b} stroke="rgba(255,255,255,0.25)" />
        <text x={X(spot) + 4} y={H - pad.b - 4} fontSize="10" fill="#9ba1ab" fontFamily="monospace">
          spot
        </text>
        <path d={path} fill="none" stroke={isCall ? "#3ddc97" : "#ff6b6b"} strokeWidth="1.75" />
        <text x={pad.l} y={H - 6} fontSize="10" fill="#767c88" fontFamily="monospace">
          {fmtPrice(xMin)}
        </text>
        <text x={W - pad.r} y={H - 6} textAnchor="end" fontSize="10" fill="#767c88" fontFamily="monospace">
          {fmtPrice(xMax)}
        </text>
      </svg>
      <figcaption className="mt-1 text-xs text-text-3">Model: idealised value at expiry minus the budget. Your result is the account's actual equity after fills, fees and funding; gaps can exceed the budget.</figcaption>
    </figure>
  );
}
