import { normCdf } from "./normal";

/** Seconds in the pricing year used by the whitepaper (365 days). */
export const SECONDS_PER_YEAR = 31_536_000;
/** Hours per year used to annualise hourly variance. */
export const HOURS_PER_YEAR = 8_760;

export interface BsInput {
  /** Oracle price S, USDC per underlying unit. */
  spot: number;
  /** Strike K, USDC per underlying unit. */
  strike: number;
  /** Remaining time in years: remaining seconds / 31,536,000. */
  tau: number;
  /** Annualised volatility as a decimal (0.8 = 80%). */
  sigma: number;
  isCall: boolean;
}

export interface BsResult {
  /** Model value per underlying unit, USDC. */
  value: number;
  /** N(d1) for a call, N(d1) − 1 for a put. */
  delta: number;
  d1: number;
  d2: number;
}

/** European Black–Scholes with zero carry and zero risk-free rate (whitepaper section 2). */
export function blackScholes({ spot, strike, tau, sigma, isCall }: BsInput): BsResult {
  if (!(spot > 0) || !(strike > 0)) throw new Error("spot and strike must be positive");
  if (!(tau > 0) || !(sigma > 0)) {
    const intrinsic = isCall ? Math.max(spot - strike, 0) : Math.max(strike - spot, 0);
    const delta = isCall ? (spot > strike ? 1 : 0) : spot < strike ? -1 : 0;
    return { value: intrinsic, delta, d1: Number.NaN, d2: Number.NaN };
  }
  const sd = sigma * Math.sqrt(tau);
  const d1 = (Math.log(spot / strike) + 0.5 * sigma * sigma * tau) / sd;
  const d2 = d1 - sd;
  const nd1 = normCdf(d1);
  const nd2 = normCdf(d2);
  const value = isCall ? spot * nd1 - strike * nd2 : strike * (1 - nd2) - spot * (1 - nd1);
  const delta = isCall ? nd1 : nd1 - 1;
  return { value, delta, d1, d2 };
}

export function tauFromSeconds(seconds: number): number {
  return Math.max(0, seconds) / SECONDS_PER_YEAR;
}

/** Idealised expiry payoff of q units (the "model" chart; never added to hedge P&L). */
export function idealPayoff(units: number, strike: number, priceAtExpiry: number, isCall: boolean): number {
  return units * (isCall ? Math.max(priceAtExpiry - strike, 0) : Math.max(strike - priceAtExpiry, 0));
}
