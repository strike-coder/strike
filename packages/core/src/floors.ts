export interface BandsConsumed {
  b70: boolean;
  b90: boolean;
}

export type FloorDecision =
  | { action: "none"; units: number; consumed: BandsConsumed }
  | { action: "resize"; band: 70 | 90; units: number; consumed: BandsConsumed }
  | { action: "close"; reason: "floor"; units: number; consumed: BandsConsumed };

/** L = max(0, E₀ + net external cash flows − E). */
export function lossOf(e0: number, netExternalFlows: number, equity: number): number {
  return Math.max(0, e0 + netExternalFlows - equity);
}

/**
 * Floor rule (whitepaper section 3). Each band fires once; a jump across both bands uses the
 * deepest band and marks both consumed; at 97% closing takes priority over resizing.
 */
export function evaluateFloor(args: {
  loss: number;
  budget: number;
  units: number;
  consumed: BandsConsumed;
  /** Fresh model value per unit. */
  unitPrice: number;
  bandsPct?: readonly [number, number, number];
}): FloorDecision {
  const [p1, p2, p3] = args.bandsPct ?? [70, 90, 97];
  const { loss, budget, units, consumed } = args;
  if (loss >= (p3 / 100) * budget) return { action: "close", reason: "floor", units, consumed: { b70: true, b90: true } };
  let band: 70 | 90 | null = null;
  if (loss >= (p2 / 100) * budget && !consumed.b90) band = 90;
  else if (loss >= (p1 / 100) * budget && !consumed.b70) band = 70;
  if (band === null) return { action: "none", units, consumed };
  const remaining = Math.max(0, budget - loss);
  const resized = args.unitPrice > 0 ? Math.min(units, remaining / args.unitPrice) : 0;
  const next: BandsConsumed = band === 90 ? { b70: true, b90: true } : { ...consumed, b70: true };
  return { action: "resize", band, units: resized, consumed: next };
}

/** Rounds toward zero to the venue lot size (szDecimals). */
export function roundTowardZero(size: number, szDecimals: number): number {
  const f = 10 ** szDecimals;
  return Math.trunc(size * f) / f;
}

/**
 * Hedge rebalance: target = q × delta; submit the difference to the confirmed position plus
 * pending orders only when it exceeds the band (5% of q in testing).
 */
export function rebalanceOrder(args: { units: number; delta: number; position: number; pending: number; bandPct: number; szDecimals: number }): number {
  const target = args.units * args.delta;
  const diff = target - (args.position + args.pending);
  if (Math.abs(diff) <= (args.bandPct / 100) * args.units) return 0;
  return roundTowardZero(diff, args.szDecimals);
}
