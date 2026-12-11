import { blackScholes, SECONDS_PER_YEAR } from "./bs";
import { DEFAULT_PARAMS, type ProtocolParams } from "./params";

/** Every charge is paid in USDC; the protocol buys and burns STRIKE with engine fees. */
export type FeeToken = "USDC";
export type Tier = 0 | 1 | 2 | 3;

export interface QuoteRequest {
  market: string;
  isCall: boolean;
  /** Oracle price used as spot. */
  spot: number;
  /** Unix seconds of the oracle reading. */
  oracleTs: number;
  strike: number;
  termDays: number;
  budget: number;
  /** Annualised sigma from the versioned estimator (already × 1.10). */
  sigma: number | null;
  volObservations: number;
  tier: Tier;
  nowSec: number;
  volBounds?: { min: number; max: number };
  /** Oracle readings older than this block quotes. */
  oracleMaxAgeSec?: number;
  exposurePaused?: boolean;
}

export interface QuoteBlock {
  code:
    | "exposure-paused"
    | "budget-too-small"
    | "budget-too-large"
    | "term-unavailable"
    | "strike-out-of-range"
    | "stale-oracle"
    | "volatility-unavailable"
    | "volatility-out-of-bounds"
    | "model-value-nonpositive"
    | "notional-cap"
    | "below-venue-minimum"
    | "below-pilot-minimum"
    | "pilot-capacity";
  message: string;
}

export interface CostLine {
  key: string;
  label: string;
  usd: number;
  /** Refundable amounts come back when the position settles. */
  refundable?: boolean;
  variable?: boolean;
  docs: string;
}

export interface QuoteResult {
  ok: boolean;
  blocks: QuoteBlock[];
  market: string;
  isCall: boolean;
  spot: number;
  oracleTs: number;
  strike: number;
  termDays: number;
  budget: number;
  sigma: number | null;
  tau: number;
  expiryTs: number;
  modelValue: number;
  units: number;
  delta: number;
  hedgeUnits: number;
  hedgeUsd: number;
  notional: number;
  notionalMultiple: number;
  margin: number;
  openingFee: number;
  cushion: number;
  /** USDC that goes into the position account: B + margin + opening fee + cushion. */
  tradingDeposit: number;
  engineFeeFull: number;
  tierDiscountPct: number;
  discountPct: number;
  /** Prepaid engine fee after discounts, in USD. */
  engineFeeUsd: number;
  feeToken: FeeToken;
  /** USDC moved to escrow at authorization: the prepaid engine fee. */
  escrowUsdc: number;
  /** All USDC the trader funds: deposit + escrow. Gas is extra. */
  totalUsdc: number;
  costLines: CostLine[];
}

function block(code: QuoteBlock["code"], message: string): QuoteBlock {
  return { code, message };
}

/** Prices a ticket. Never throws for user input; every refusal is a named block. */
export function buildQuote(req: QuoteRequest, p: ProtocolParams = DEFAULT_PARAMS): QuoteResult {
  const blocks: QuoteBlock[] = [];
  if (req.exposurePaused) blocks.push(block("exposure-paused", "New exposure is paused. Close and withdraw still work."));
  if (!(req.budget >= p.minBudgetUsd)) blocks.push(block("budget-too-small", `Budget must be at least $${p.minBudgetUsd}.`));
  if (req.budget > p.maxBudgetUsd) blocks.push(block("budget-too-large", `Budget is above this market's $${p.maxBudgetUsd} limit.`));
  if (!p.termsDays.includes(req.termDays)) blocks.push(block("term-unavailable", "That term is not offered."));
  const lo = (req.spot * p.strikeRangePct[0]) / 100;
  const hi = (req.spot * p.strikeRangePct[1]) / 100;
  if (!(req.strike >= lo * 0.999 && req.strike <= hi * 1.001))
    blocks.push(block("strike-out-of-range", `Strike must be between ${p.strikeRangePct[0]}% and ${p.strikeRangePct[1]}% of spot.`));
  const maxAge = req.oracleMaxAgeSec ?? 60;
  if (req.nowSec - req.oracleTs > maxAge) blocks.push(block("stale-oracle", "The oracle price is stale. Quotes resume when it updates."));

  const sigma = req.sigma;
  if (sigma === null || !(sigma > 0)) {
    blocks.push(block("volatility-unavailable", "Volatility is unavailable: an hourly oracle observation is missing."));
  } else if (req.volBounds && (sigma < req.volBounds.min || sigma > req.volBounds.max)) {
    blocks.push(block("volatility-out-of-bounds", "This market is outside its published volatility bounds."));
  }

  const termSeconds = req.termDays * 86_400;
  const tau = termSeconds / SECONDS_PER_YEAR;
  const expiryTs = req.nowSec + termSeconds;
  const bs = sigma && sigma > 0 ? blackScholes({ spot: req.spot, strike: req.strike, tau, sigma, isCall: req.isCall }) : { value: 0, delta: 0 };
  const modelValue = bs.value;
  if (sigma && sigma > 0 && !(modelValue > 0)) blocks.push(block("model-value-nonpositive", "The model value is zero for this strike and term."));

  const units = modelValue > 0 ? req.budget / modelValue : 0;
  const notional = units * req.spot;
  const notionalMultiple = req.budget > 0 ? notional / req.budget : 0;
  if (notional > p.maxNotionalMultiple * req.budget)
    blocks.push(block("notional-cap", `Face notional would be ${notionalMultiple.toFixed(1)}× the budget; the cap is ${p.maxNotionalMultiple}×.`));
  const hedgeUnits = units * bs.delta;
  const hedgeUsd = Math.abs(hedgeUnits) * req.spot;
  if (units > 0 && hedgeUsd < p.minOrderUsd) blocks.push(block("below-venue-minimum", `The opening hedge is below the venue's $${p.minOrderUsd} minimum order.`));

  const margin = notional / p.leverage;
  const openingFee = (notional * p.openingFeeBps) / 10_000;
  const cushion = p.cushionUsd;
  const tradingDeposit = req.budget + margin + openingFee + cushion;

  const engineFeeFull = ((notional * p.engineFeeBpsPerDay) / 10_000) * req.termDays;
  const tierDiscountPct = p.tierDiscountsPct[req.tier] ?? 0;
  // The only engine-fee discount is the staking tier.
  const discountPct = tierDiscountPct;
  const engineFeeUsd = engineFeeFull * (1 - discountPct / 100);

  const escrowUsdc = engineFeeUsd;
  const totalUsdc = tradingDeposit + escrowUsdc;

  const costLines: CostLine[] = [
    { key: "budget", label: "Risk budget", usd: req.budget, docs: "/docs/budget-and-floor" },
    { key: "margin", label: "Margin", usd: margin, refundable: true, docs: "/docs/fees#margin" },
    { key: "cushion", label: "Cushion", usd: cushion, refundable: true, docs: "/docs/fees#cushion" },
    { key: "openingFee", label: "Opening fee", usd: openingFee, docs: "/docs/fees#opening-fee" },
    {
      key: "engineFee",
      label: "Engine fee, prepaid",
      usd: engineFeeUsd,
      refundable: true,
      docs: "/docs/fees#engine-fee",
    },
  ];
  if (discountPct > 0) costLines.push({ key: "discount", label: `Staking discount (${discountPct.toFixed(0)}%)`, usd: -(engineFeeFull - engineFeeUsd), docs: "/docs/staking" });
  costLines.push({ key: "variable", label: "Venue fees, slippage and funding", usd: 0, variable: true, docs: "/docs/fees#variable" });

  return {
    ok: blocks.length === 0,
    blocks,
    market: req.market,
    isCall: req.isCall,
    spot: req.spot,
    oracleTs: req.oracleTs,
    strike: req.strike,
    termDays: req.termDays,
    budget: req.budget,
    sigma,
    tau,
    expiryTs,
    modelValue,
    units,
    delta: bs.delta,
    hedgeUnits,
    hedgeUsd,
    notional,
    notionalMultiple,
    margin,
    openingFee,
    cushion,
    tradingDeposit,
    engineFeeFull,
    tierDiscountPct,
    discountPct,
    engineFeeUsd,
    feeToken: "USDC",
    escrowUsdc,
    totalUsdc,
    costLines,
  };
}

/** Strike ladder from 90% to 110% of spot in 1% steps, rounded to a price tick (TRD-03). */
export function strikeLadder(spot: number, tick: number, p: ProtocolParams = DEFAULT_PARAMS): number[] {
  const out: number[] = [];
  for (let pct = p.strikeRangePct[0]; pct <= p.strikeRangePct[1] + 1e-9; pct += p.strikeStepPct) {
    out.push(roundToTick((spot * pct) / 100, tick));
  }
  return out;
}

/** Rounds a price to the tick without binary noise (0.1 × 3 stays 0.3), for ticks down to 1e-8. */
export function roundToTick(px: number, tick: number): number {
  const decimals = Math.max(0, Math.min(10, Math.round(-Math.log10(tick))));
  return Number((Math.round(px / tick) * tick).toFixed(decimals));
}

export interface GridCell {
  termDays: number;
  strike: number;
  units: number;
  notionalMultiple: number;
  allowed: boolean;
}

/** Term × strike grid: option units and F as a multiple of budget for each cell. */
export function termStrikeGrid(args: { spot: number; sigma: number; budget: number; isCall: boolean; tick: number }, p: ProtocolParams = DEFAULT_PARAMS): GridCell[] {
  const cells: GridCell[] = [];
  for (const termDays of p.termsDays) {
    const tau = (termDays * 86_400) / SECONDS_PER_YEAR;
    for (const strike of strikeLadder(args.spot, args.tick, p)) {
      const { value } = blackScholes({ spot: args.spot, strike, tau, sigma: args.sigma, isCall: args.isCall });
      const units = value > 0 ? args.budget / value : 0;
      const notionalMultiple = units > 0 ? (units * args.spot) / args.budget : Number.POSITIVE_INFINITY;
      cells.push({ termDays, strike, units, notionalMultiple, allowed: value > 0 && notionalMultiple <= p.maxNotionalMultiple });
    }
  }
  return cells;
}
