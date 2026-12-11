import { consecutiveWindow, estimateVolatility, floorToHour, VOL_ESTIMATOR_VERSION, VOL_OBSERVATIONS } from "@strike/core";
import type { Env } from "./env";
import { fetchCandles, type MarketSnapshot } from "./lib/hl";
import type { MarketFeed } from "./market-feed";
import { nowSec } from "./lib/http";

const HOUR = 3_600;

export async function getSnapshot(env: Env, symbols: string[]) {
  const ns = env.MARKET_FEED as unknown as DurableObjectNamespace<MarketFeed>;
  const stub = ns.get(ns.idFromName("feed"));
  // Never let a request wait on the feed indefinitely (e.g. while it restarts after a deploy): give up after
  // 10 s with a "venue busy" error, which the API answers as a retryable 503.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("hyperliquid feed timeout")), 10_000);
  });
  try {
    const snap = stub.snapshot(symbols) as unknown as Promise<Awaited<ReturnType<MarketFeed["snapshot"]>>>;
    return await Promise.race([snap, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Records the current hour's oracle observation for each market once (runs every minute). */
export async function recordObservations(env: Env, snap: MarketSnapshot): Promise<number> {
  const hour = floorToHour(snap.ts);
  const stmts = Object.values(snap.assets).map((a) =>
    env.DB.prepare("INSERT OR IGNORE INTO oracle_observations (market, hour_ts, oracle_px, source, recorded_at) VALUES (?, ?, ?, ?, ?)").bind(a.symbol, hour, a.oraclePx, "hl-oracle", snap.ts),
  );
  if (!stmts.length) return 0;
  const res = await env.DB.batch(stmts);
  return res.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
}

/**
 * Testnet bootstrap: fills missing hours from 1h candle closes so quotes work before 169 live readings
 * exist. Rows are tagged "candle-backfill"; live oracle readings always take precedence.
 */
export async function backfill(env: Env, market: string): Promise<number> {
  const end = floorToHour(nowSec());
  const start = end - (VOL_OBSERVATIONS + 24) * HOUR;
  const have = await env.DB.prepare("SELECT COUNT(*) AS n FROM oracle_observations WHERE market = ? AND hour_ts BETWEEN ? AND ?").bind(market, end - (VOL_OBSERVATIONS - 1) * HOUR, end).first<{ n: number }>();
  if ((have?.n ?? 0) >= VOL_OBSERVATIONS) return 0;
  const candles = await fetchCandles(env.HL_API, market, "1h", (start - HOUR) * 1000, end * 1000);
  const stmts = candles
    .filter((c) => c.t + HOUR <= end)
    .map((c) => env.DB.prepare("INSERT OR IGNORE INTO oracle_observations (market, hour_ts, oracle_px, source, recorded_at) VALUES (?, ?, ?, 'candle-backfill', ?)").bind(market, c.t + HOUR, c.c, nowSec()));
  if (!stmts.length) return 0;
  const res = await env.DB.batch(stmts);
  return res.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
}

export interface VolStatus {
  market: string;
  sigma: number | null;
  observations: number;
  backfilled: number;
  endHour: number | null;
  version: string;
  reason: string | null;
}

// σ only changes when an hourly observation lands, so /markets, /health and the engine can share a
// result for a minute instead of reading 169 rows per market on every call.
const volCache = new Map<string, { at: number; v: VolStatus }>();

export async function volatility(env: Env, market: string, at = nowSec()): Promise<VolStatus> {
  const key = `${market}:${floorToHour(at)}`;
  const hit = volCache.get(key);
  if (hit && nowSec() - hit.at < 60) return hit.v;
  const v = await volatilityUncached(env, market, at);
  volCache.set(key, { at: nowSec(), v });
  return v;
}

async function volatilityUncached(env: Env, market: string, at: number): Promise<VolStatus> {
  const end = floorToHour(at);
  const rows = await env.DB.prepare("SELECT hour_ts AS hourTs, oracle_px AS price, source FROM oracle_observations WHERE market = ? AND hour_ts BETWEEN ? AND ? ORDER BY hour_ts")
    .bind(market, end - VOL_OBSERVATIONS * HOUR, end)
    .all<{ hourTs: number; price: number; source: string }>();
  const list = rows.results ?? [];
  for (const candidate of [end, end - HOUR]) {
    const window = consecutiveWindow(list, candidate);
    if (!window) continue;
    const v = estimateVolatility(window);
    if (!v.ok) continue;
    const from = candidate - (VOL_OBSERVATIONS - 1) * HOUR;
    const backfilled = list.filter((r) => r.hourTs >= from && r.hourTs <= candidate && r.source !== "hl-oracle").length;
    return { market, sigma: v.sigma, observations: v.observations, backfilled, endHour: candidate, version: v.version, reason: null };
  }
  const inWindow = list.filter((r) => r.hourTs > end - VOL_OBSERVATIONS * HOUR).length;
  return { market, sigma: null, observations: inWindow, backfilled: 0, endHour: null, version: VOL_ESTIMATOR_VERSION, reason: "missing-observations" };
}

export async function storeVolEstimate(env: Env, v: VolStatus) {
  if (v.endHour === null) return;
  await env.DB.prepare("INSERT OR REPLACE INTO vol_estimates (market, as_of, sigma, n_obs, backfilled, estimator_version) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(v.market, v.endHour, v.sigma, v.observations, v.backfilled, v.version)
    .run();
}
