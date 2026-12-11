/**
 * Protocol parameters. Every value is a whitepaper test input pending calibration;
 * the deployment manifest overrides them per environment.
 */
export interface ProtocolParams {
  openingFeeBps: number;
  engineFeeBpsPerDay: number;
  cushionUsd: number;
  leverage: number;
  maxNotionalMultiple: number;
  tierDiscountsPct: readonly [number, number, number, number];
  floorBandsPct: readonly [number, number, number];
  rebalanceBandPct: number;
  floorCheckSeconds: number;
  minBudgetUsd: number;
  maxBudgetUsd: number;
  strikeStepPct: number;
  strikeRangePct: readonly [number, number];
  termsDays: readonly number[];
  quoteTtlSeconds: number;
  minOrderUsd: number;
  sim: { takerFeeBps: number; slippageBps: number };
}

export const DEFAULT_PARAMS: ProtocolParams = {
  openingFeeBps: 5,
  engineFeeBpsPerDay: 2,
  cushionUsd: 5,
  leverage: 20,
  maxNotionalMultiple: 25,
  tierDiscountsPct: [0, 5, 10, 15],
  floorBandsPct: [70, 90, 97],
  rebalanceBandPct: 5,
  floorCheckSeconds: 3,
  minBudgetUsd: 20,
  maxBudgetUsd: 1_000,
  strikeStepPct: 1,
  strikeRangePct: [90, 110],
  termsDays: [1, 7, 30],
  quoteTtlSeconds: 90,
  minOrderUsd: 10,
  sim: { takerFeeBps: 4.5, slippageBps: 2 },
};
