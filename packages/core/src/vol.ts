import { HOURS_PER_YEAR } from "./bs";

export const VOL_ESTIMATOR_VERSION = "rv-169h-msq-x1.10-v1";
export const VOL_OBSERVATIONS = 169;
export const VOL_MULTIPLIER = 1.1;
const HOUR = 3_600;

export type VolResult =
  | { ok: true; sigma: number; observations: number; returns: number; version: string }
  | { ok: false; reason: "missing-observations" | "invalid-observation"; observations: number; version: string };

/**
 * Whitepaper estimator: 169 consecutive hourly oracle observations give 168 log returns.
 * sigma = sqrt(8,760 × mean squared hourly log return) × 1.10.
 */
export function estimateVolatility(prices: readonly number[], multiplier = VOL_MULTIPLIER): VolResult {
  const n = prices.length;
  if (n !== VOL_OBSERVATIONS) return { ok: false, reason: "missing-observations", observations: n, version: VOL_ESTIMATOR_VERSION };
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const p = prices[i]!;
    if (!(p > 0) || !Number.isFinite(p)) return { ok: false, reason: "invalid-observation", observations: n, version: VOL_ESTIMATOR_VERSION };
    if (i > 0) {
      const r = Math.log(p / prices[i - 1]!);
      sumSq += r * r;
    }
  }
  const meanSq = sumSq / (n - 1);
  const sigma = Math.sqrt(meanSq * HOURS_PER_YEAR) * multiplier;
  return { ok: true, sigma, observations: n, returns: n - 1, version: VOL_ESTIMATOR_VERSION };
}

/**
 * Picks the 169 consecutive hourly observations ending at `endHourTs` (unix seconds, on the hour).
 * Returns null when any hour in the window is missing (a gap invalidates new quotes).
 */
export function consecutiveWindow(rows: ReadonlyArray<{ hourTs: number; price: number }>, endHourTs: number): number[] | null {
  const byHour = new Map<number, number>();
  for (const r of rows) byHour.set(r.hourTs, r.price);
  const out: number[] = [];
  for (let i = VOL_OBSERVATIONS - 1; i >= 0; i--) {
    const p = byHour.get(endHourTs - i * HOUR);
    if (p === undefined) return null;
    out.push(p);
  }
  return out;
}

export function floorToHour(unixSeconds: number): number {
  return Math.floor(unixSeconds / HOUR) * HOUR;
}
