export type CloseReason = "owner" | "expiry" | "floor" | "margin-stress" | "liquidation" | "failed-open";

/** Engine fee accrues per completed hour; the unused part is refunded at settlement. */
export function engineFeeAccrual(args: { prepaid: number; termDays: number; openedAtSec: number; nowSec: number }): { hours: number; termHours: number; accrued: number; refund: number } {
  const termHours = args.termDays * 24;
  const hours = Math.min(termHours, Math.max(0, Math.floor((args.nowSec - args.openedAtSec) / 3_600)));
  const accrued = (args.prepaid * hours) / termHours;
  return { hours, termHours, accrued, refund: args.prepaid - accrued };
}

export interface Settlement {
  loss: number;
  overrun: number;
  withdrawable: number;
}

/** Settlement maths (whitepaper sections 3 and 5): the loss, any overrun past the budget, and what is withdrawable. */
export function settle(args: {
  e0: number;
  budget: number;
  finalEquity: number;
  netExternalFlows?: number;
  closeReason: CloseReason;
}): Settlement {
  const loss = Math.max(0, args.e0 + (args.netExternalFlows ?? 0) - args.finalEquity);
  const overrun = Math.max(0, loss - args.budget);
  return { loss, overrun, withdrawable: Math.max(0, args.finalEquity) };
}
