/** Hyperliquid info API client (read-only). Asset IDs differ across networks, so markets resolve by name. */

export interface AssetCtx {
  symbol: string;
  index: number;
  szDecimals: number;
  maxLeverage: number;
  markPx: number;
  oraclePx: number;
  midPx: number | null;
  /** Hourly funding rate as a decimal. */
  funding: number;
  openInterest: number;
  prevDayPx: number;
  dayNtlVlm: number;
}

export interface MarketSnapshot {
  ts: number;
  source: string;
  assets: Record<string, AssetCtx>;
}

/**
 * One Hyperliquid info call. Rate limits (429) and gateway errors are retried twice with a short backoff:
 * Workers share outbound addresses, so a 429 is often someone else's traffic and clears within a second.
 */
async function post<T>(base: string, body: unknown, timeoutMs = 8_000): Promise<T> {
  const delays = [250, 800];
  for (let attempt = 0; ; attempt++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${base}/info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ctrl.signal });
      if (res.ok) return (await res.json()) as T;
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= delays.length) throw new VenueBusyError(res.status);
    } catch (e) {
      if (e instanceof VenueBusyError && (e.status !== 429 && e.status < 500)) throw e;
      if (attempt >= delays.length) throw e instanceof VenueBusyError ? e : new VenueBusyError(0, e instanceof Error ? e.message : String(e));
    } finally {
      clearTimeout(t);
    }
    await new Promise((r) => setTimeout(r, delays[attempt]! + Math.floor(Math.random() * 150)));
  }
}

/** Hyperliquid refused or could not be reached after retries. */
export class VenueBusyError extends Error {
  constructor(readonly status: number, detail?: string) {
    super(`hyperliquid ${status || detail || "unreachable"}`);
  }
}

export async function fetchSnapshot(base: string, symbols: string[]): Promise<MarketSnapshot> {
  type Meta = { universe: Array<{ name: string; szDecimals: number; maxLeverage: number }> };
  type Ctx = { markPx: string; oraclePx: string; midPx: string | null; funding: string; openInterest: string; prevDayPx: string; dayNtlVlm: string };
  const [meta, ctxs] = await post<[Meta, Ctx[]]>(base, { type: "metaAndAssetCtxs" });
  // Keep every listed asset: one venue call then serves any mix of markets the callers ask for.
  void symbols;
  const assets: Record<string, AssetCtx> = {};
  meta.universe.forEach((u, i) => {
    const c = ctxs[i];
    if (!c) return;
    assets[u.name] = {
      symbol: u.name,
      index: i,
      szDecimals: u.szDecimals,
      maxLeverage: u.maxLeverage,
      markPx: Number(c.markPx),
      oraclePx: Number(c.oraclePx),
      midPx: c.midPx === null ? null : Number(c.midPx),
      funding: Number(c.funding),
      openInterest: Number(c.openInterest),
      prevDayPx: Number(c.prevDayPx),
      dayNtlVlm: Number(c.dayNtlVlm),
    };
  });
  return { ts: Math.floor(Date.now() / 1000), source: `hyperliquid:${new URL(base).hostname}`, assets };
}

export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export async function fetchCandles(base: string, coin: string, interval: string, startMs: number, endMs: number): Promise<Candle[]> {
  type Raw = { t: number; T: number; o: string; h: string; l: string; c: string; v: string };
  const raw = await post<Raw[]>(base, { type: "candleSnapshot", req: { coin, interval, startTime: startMs, endTime: endMs } }, 12_000);
  return raw.map((r) => ({ t: Math.floor(r.t / 1000), o: Number(r.o), h: Number(r.h), l: Number(r.l), c: Number(r.c), v: Number(r.v) }));
}
