/**
 * The whitepaper's worked example, computed at build time from the shared pricing package (golden vector T01),
 * so every number on the site matches the quote API and the app to the cent.
 */
import { buildQuote, blackScholes, DEFAULT_PARAMS, engineFeeAccrual, settle, type QuoteResult } from "@strike/core";

export const EXAMPLE_INPUTS = { spot: 100, strike: 100, sigma: 0.8, termDays: 7, budget: 100 } as const;

function quote(isCall: boolean): QuoteResult {
  const now = 1_800_000_000;
  return buildQuote(
    {
      market: "BTC",
      isCall,
      spot: EXAMPLE_INPUTS.spot,
      oracleTs: now,
      strike: EXAMPLE_INPUTS.strike,
      termDays: EXAMPLE_INPUTS.termDays,
      budget: EXAMPLE_INPUTS.budget,
      sigma: EXAMPLE_INPUTS.sigma,
      volObservations: 169,
      tier: 0,
      nowSec: now,
    },
    DEFAULT_PARAMS,
  );
}

export const callQuote = quote(true);
export const putQuote = quote(false);

const tau = EXAMPLE_INPUTS.termDays / 365;
export const callBs = blackScholes({ spot: 100, strike: 100, tau, sigma: 0.8, isCall: true });
export const putBs = blackScholes({ spot: 100, strike: 100, tau, sigma: 0.8, isCall: false });

/** Day-2 close of a 7-day position: the unused engine fee is refunded (T12). */
export const day2 = engineFeeAccrual({ prepaid: callQuote.engineFeeUsd, termDays: 7, openedAtSec: 0, nowSec: 2 * 86_400 });

/** Settlement example (T09): E₀ $220, budget $100, final equity $114 on a floor close. */
export const settlement = settle({ e0: 220, budget: 100, finalEquity: 114, closeReason: "floor" });

export const PARAMS = DEFAULT_PARAMS;

export const usd = (n: number, d = 2) => `$${n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
export const num = (n: number, d = 2) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
