import { describe, expect, it } from "vitest";
import {
  blackScholes,
  buildQuote,
  DEFAULT_PARAMS,
  engineFeeAccrual,
  estimateVolatility,
  evaluateFloor,
  normCdf,
  rebalanceOrder,
  settle,
  tauFromSeconds,
  termStrikeGrid,
  type QuoteRequest,
} from "../src";

const NOW = 1_800_000_000;
const base: QuoteRequest = {
  market: "BTC",
  isCall: true,
  spot: 100,
  oracleTs: NOW,
  strike: 100,
  termDays: 7,
  budget: 100,
  sigma: 0.8,
  volObservations: 169,
  tier: 0,
  nowSec: NOW,
};

describe("normal CDF", () => {
  it("is symmetric and hits known values", () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 15);
    expect(normCdf(1.96)).toBeCloseTo(0.9750021048517795, 12);
    for (const x of [-3, -1.2, -0.1, 0.4, 2.5]) expect(normCdf(x) + normCdf(-x)).toBeCloseTo(1, 14);
  });
});

describe("Black–Scholes, zero carry", () => {
  it("satisfies put–call parity C − P = S − K", () => {
    for (const [S, K, days, sigma] of [
      [100, 100, 7, 0.8],
      [64000, 66000, 30, 0.55],
      [3100, 2900, 1, 0.9],
    ] as const) {
      const tau = tauFromSeconds(days * 86_400);
      const c = blackScholes({ spot: S, strike: K, tau, sigma, isCall: true });
      const p = blackScholes({ spot: S, strike: K, tau, sigma, isCall: false });
      expect(c.value - p.value).toBeCloseTo(S - K, 8);
      expect(c.delta - p.delta).toBeCloseTo(1, 12);
    }
  });
});

describe("T01 call quote: S = K = $100, σ = 80%, 7 days, budget $100", () => {
  const q = buildQuote(base);
  it("prices the worked example", () => {
    expect(q.ok).toBe(true);
    expect(q.modelValue).toBeCloseTo(4.42, 2);
    expect(q.units).toBeCloseTo(22.64, 1);
    expect(q.hedgeUnits).toBeCloseTo(11.82, 2);
    expect(Math.abs(q.notional - 2264)).toBeLessThan(1);
    expect(Math.abs(q.tradingDeposit - 219.33)).toBeLessThan(0.05);
    expect(q.engineFeeUsd).toBeCloseTo(3.17, 2);
    expect(Math.abs(q.totalUsdc - 222.5)).toBeLessThan(0.05);
  });
});

describe("T02 put with the same inputs", () => {
  it("opens a short hedge of about −10.82 units", () => {
    const q = buildQuote({ ...base, isCall: false });
    expect(q.hedgeUnits).toBeCloseTo(-10.82, 2);
  });
});

describe("T03 notional cap", () => {
  it("refuses quotes where F > 25 × budget", () => {
    const q = buildQuote({ ...base, strike: 110, termDays: 1, sigma: 0.5 });
    expect(q.ok).toBe(false);
    expect(q.blocks.map((b) => b.code)).toContain("notional-cap");
  });
});

describe("T04 missing hourly observation", () => {
  it("invalidates the estimator and the quote", () => {
    const prices = Array.from({ length: 168 }, (_, i) => 100 + Math.sin(i));
    const v = estimateVolatility(prices);
    expect(v.ok).toBe(false);
    const q = buildQuote({ ...base, sigma: null });
    expect(q.blocks.map((b) => b.code)).toContain("volatility-unavailable");
  });
  it("computes σ = sqrt(8,760 × mean squared return) × 1.10 on 169 points", () => {
    const r = 0.01;
    const prices = Array.from({ length: 169 }, (_, i) => 100 * Math.exp(i % 2 === 0 ? 0 : r));
    const v = estimateVolatility(prices);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.sigma).toBeCloseTo(Math.sqrt(r * r * 8760) * 1.1, 10);
  });
});

describe("T07 floor bands", () => {
  const unitPrice = 2;
  it("fires 70% once, then 90%, each resizing q = min(q, (B − L) / unit price)", () => {
    const a = evaluateFloor({ loss: 71, budget: 100, units: 22.64, consumed: { b70: false, b90: false }, unitPrice });
    expect(a.action).toBe("resize");
    expect(a.units).toBeCloseTo(14.5, 10);
    const again = evaluateFloor({ loss: 75, budget: 100, units: a.units, consumed: a.consumed, unitPrice });
    expect(again.action).toBe("none");
    const b = evaluateFloor({ loss: 91, budget: 100, units: a.units, consumed: a.consumed, unitPrice });
    expect(b.action).toBe("resize");
    if (b.action === "resize") expect(b.band).toBe(90);
    expect(b.units).toBeCloseTo(Math.min(a.units, 9 / 2), 10);
  });
  it("uses the deepest band on a jump and marks both consumed", () => {
    const j = evaluateFloor({ loss: 92, budget: 100, units: 20, consumed: { b70: false, b90: false }, unitPrice: 1 });
    expect(j.action).toBe("resize");
    if (j.action === "resize") expect(j.band).toBe(90);
    expect(j.consumed).toEqual({ b70: true, b90: true });
    expect(j.units).toBeCloseTo(8, 10);
  });
});

describe("T08 floor close", () => {
  it("closes with reason floor at 97% of budget", () => {
    const d = evaluateFloor({ loss: 97, budget: 100, units: 10, consumed: { b70: true, b90: true }, unitPrice: 1 });
    expect(d.action).toBe("close");
  });
});

describe("T09 settlement", () => {
  it("E₀ $220, budget $100, final equity $114", () => {
    const s = settle({ e0: 220, budget: 100, finalEquity: 114, closeReason: "floor" });
    expect(s.loss).toBeCloseTo(106, 10);
    expect(s.overrun).toBeCloseTo(6, 10);
    expect(s.withdrawable).toBeCloseTo(114, 10);
  });
});

describe("T11 staking discount", () => {
  it("takes the tier discount off the engine fee, nothing else", () => {
    const q = buildQuote({ ...base, tier: 3 });
    expect(q.discountPct).toBe(15);
    expect(q.engineFeeUsd).toBeCloseTo(q.engineFeeFull * 0.85, 10);
    expect(q.openingFee).toBeCloseTo(buildQuote(base).openingFee, 10);
    expect(q.feeToken).toBe("USDC");
  });
});

describe("T12 early close refund", () => {
  it("refunds about $2.26 of a $3.17 fee on day 2 of 7", () => {
    const a = engineFeeAccrual({ prepaid: 3.17, termDays: 7, openedAtSec: NOW, nowSec: NOW + 2 * 86_400 });
    expect(a.refund).toBeCloseTo(2.264, 3);
  });
});

describe("rebalance band and grid", () => {
  it("ignores drift inside 5% of q and rounds toward zero", () => {
    expect(rebalanceOrder({ units: 20, delta: 0.5, position: 9.5, pending: 0, bandPct: 5, szDecimals: 3 })).toBe(0);
    expect(rebalanceOrder({ units: 20, delta: 0.6, position: 10, pending: 0, bandPct: 5, szDecimals: 3 })).toBeCloseTo(2, 10);
    expect(rebalanceOrder({ units: 20, delta: 0.30017, position: 10, pending: 0, bandPct: 5, szDecimals: 2 })).toBeCloseTo(-3.99, 10);
  });
  it("disables grid cells above the 25× cap", () => {
    const cells = termStrikeGrid({ spot: 100, sigma: 0.8, budget: 100, isCall: true, tick: 1 });
    expect(cells.length).toBe(3 * 21);
    expect(cells.some((c) => !c.allowed)).toBe(true);
    expect(cells.find((c) => c.termDays === 7 && c.strike === 100)?.allowed).toBe(true);
  });
});
