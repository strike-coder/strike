// Plain-language wording for on-chain events, engine decisions, fills and close reasons.
// One place, so Activity, the position page and receipts say the same thing.
import { fmtPrice, fmtUnits, fmtUsd } from "@strike/core";

export type Tone = "neutral" | "up" | "down" | "warn" | "muted";
export interface Explained {
  title: string;
  detail?: string;
  tone: Tone;
  /** "key" events tell the story; "detail" ones are bookkeeping shown under "Everything". */
  level: "key" | "detail";
  icon: "account" | "sign" | "open" | "close" | "settle" | "withdraw" | "fee" | "hedge" | "engine" | "stake" | "wait" | "error";
}

const usdc = (v: unknown) => fmtUsd(Number(v ?? 0) / 1e6);
const tok = (v: unknown) => fmtUnits(Number(v ?? 0) / 1e18);

export const CLOSE_REASON: Record<string, string> = {
  owner: "You closed it",
  expiry: "Reached the end of its term",
  floor: "Closed at your loss budget",
  "floor-band": "Closed at your loss budget",
  liquidation: "Closed by the venue (liquidation)",
  admin: "Closed by the operator",
  pause: "Closed while trading was paused",
};
export const closeReason = (r: string | null | undefined) => (r ? (CLOSE_REASON[r] ?? r.replace(/-/g, " ")) : "");

export const STATE_LABEL: Record<string, string> = {
  created: "Waiting for deposit",
  opening: "Opening",
  active: "Open",
  closing: "Closing",
  settled: "Ready to withdraw",
  withdrawn: "Closed",
  "failed-open": "Did not open",
};

export function explainChain(event: string, args: Record<string, unknown> = {}): Explained {
  switch (event) {
    case "AccountCreated":
      return { title: "Position account created", detail: "A contract only your wallet can withdraw from", tone: "neutral", level: "key", icon: "account" };
    case "QuoteAuthorized":
      return { title: "You signed the quote", tone: "neutral", level: "key", icon: "sign" };
    case "Opened":
      return { title: "Position opened", detail: "The engine is hedging it", tone: "up", level: "key", icon: "open" };
    case "CloseRequested":
      return { title: "Close requested", tone: "neutral", level: "key", icon: "close" };
    case "Settled":
      return { title: "Position settled", detail: "Funds are back in the account, ready to withdraw", tone: "neutral", level: "key", icon: "settle" };
    case "Withdrawn":
      return { title: args.positionId ? "Withdrawn to your wallet" : "Withdrawn", detail: args.amount ? `${args.positionId ? usdc(args.amount) : tok(args.amount)}` : undefined, tone: "up", level: "key", icon: "withdraw" };
    case "Reserved":
      return { title: "STRIKE reserved for the engine fee", detail: args.amount ? `${tok(args.amount)} STRIKE` : undefined, tone: "neutral", level: "key", icon: "fee" };
    case "EngineFeeEscrowed":
      return { title: "Engine fee prepaid", detail: args.amount ? usdc(args.amount) : undefined, tone: "neutral", level: "detail", icon: "fee" };
    case "Accrued":
      return { title: "Engine fee charged for time open", detail: args.amount ? usdc(args.amount) : undefined, tone: "neutral", level: "detail", icon: "fee" };
    case "Refunded":
      return { title: "Unused engine fee refunded", detail: args.amount ? usdc(args.amount) : undefined, tone: "up", level: "detail", icon: "fee" };
    case "Staked":
      return { title: "Staked", detail: args.amount ? `${tok(args.amount)} STRIKE` : undefined, tone: "neutral", level: "key", icon: "stake" };
    case "UnstakeRequested":
      return { title: "Unstake requested", detail: args.amount ? `${tok(args.amount)} STRIKE` : undefined, tone: "neutral", level: "key", icon: "stake" };
    case "Claimed":
      return { title: "Staking rewards claimed", tone: "up", level: "key", icon: "stake" };
    case "Dripped":
      return { title: "Faucet claim", tone: "neutral", level: "key", icon: "withdraw" };
    default:
      return { title: event.replace(/([a-z])([A-Z])/g, "$1 $2"), tone: "muted", level: "detail", icon: "engine" };
  }
}

export function explainDecision(kind: string, d: Record<string, unknown> | null): Explained {
  const x = d ?? {};
  switch (kind) {
    case "open":
      return { title: "Engine placed the opening hedge", detail: x.hedge !== undefined ? `${fmtUnits(Math.abs(Number(x.hedge)))} units` : undefined, tone: "neutral", level: "detail", icon: "hedge" };
    case "rebalance":
      return { title: "Engine adjusted the hedge", detail: x.size !== undefined ? `${fmtUnits(Math.abs(Number(x.size)))} units` : undefined, tone: "neutral", level: "detail", icon: "hedge" };
    case "floor-band":
      return { title: "Loss neared your budget; engine cut risk", detail: x.band ? `${x.band}% of the budget used` : undefined, tone: "warn", level: "key", icon: "engine" };
    case "latch":
      return { title: "Engine started closing at your budget", tone: "warn", level: "key", icon: "close" };
    case "settle":
    case "settle-from-closing":
      return {
        title: "Engine settled the position",
        detail: x.finalEquity !== undefined ? `${fmtUsd(Number(x.finalEquity))} back to the account` : undefined,
        tone: "neutral",
        level: "detail",
        icon: "settle",
      };
    case "failed-open":
      return { title: "Opening failed; your deposit stays withdrawable", tone: "warn", level: "key", icon: "error" };
    case "core-credit":
      return { title: "Deposit credited on Hyperliquid", detail: x.usdc !== undefined ? fmtUsd(Number(x.usdc)) : undefined, tone: "neutral", level: "key", icon: "engine" };
    case "leverage":
      return { title: "Trading key approved on Hyperliquid", detail: x.leverage ? `cross margin, up to ${x.leverage}×` : undefined, tone: "muted", level: "detail", icon: "engine" };
    case "unwind":
      return { title: "Engine closed the hedge on Hyperliquid", detail: x.filled !== undefined ? `${fmtUnits(Math.abs(Number(x.filled)))} units` : undefined, tone: "neutral", level: "detail", icon: "hedge" };
    case "order-rejected":
      return { title: "Hyperliquid rejected an order; the engine retries", detail: x.error ? String(x.error).slice(0, 90) : undefined, tone: "warn", level: "detail", icon: "error" };
    case "hedge-below-minimum":
      return { title: "Hedge below Hyperliquid's minimum order; waiting", tone: "muted", level: "detail", icon: "wait" };
    case "reconcile":
      return { title: "Engine re-synced the hedge with Hyperliquid", tone: "warn", level: "detail", icon: "engine" };
    case "fail-open-start":
      return { title: "Opening could not finish; returning your deposit", detail: x.why ? String(x.why) : undefined, tone: "warn", level: "key", icon: "error" };
    case "waiting-core-funds":
    case "waiting-agent":
    case "waiting-core-empty":
    case "waiting-evm-credit":
    case "credit-retry":
      return { title: "Engine waiting on Hyperliquid", detail: kind.replace(/-/g, " "), tone: "muted", level: "detail", icon: "wait" };
    case "close-all":
      return { title: "Engine closed open positions", tone: "warn", level: "key", icon: "close" };
    case "tx":
      return { title: "Engine transaction", detail: x.fn ? String(x.fn) : undefined, tone: "muted", level: "detail", icon: "engine" };
    case "waiting-oracle":
    case "waiting-reservation":
    case "close-waiting-price":
    case "close-waiting-chain":
      return { title: "Engine waiting", detail: kind.replace(/-/g, " "), tone: "muted", level: "detail", icon: "wait" };
    case "open-retry":
    case "reservation-retry":
    case "requeue":
      return { title: "Engine retried a step", detail: kind.replace(/-/g, " "), tone: "muted", level: "detail", icon: "wait" };
    case "error":
      return { title: "Engine hit an error and will retry", tone: "warn", level: "detail", icon: "error" };
    default:
      return { title: `Engine: ${kind.replace(/-/g, " ")}`, tone: "muted", level: "detail", icon: "engine" };
  }
}

export function explainFill(side: string, sz: number, px: number, fee: number, reason: string, market?: string): Explained {
  const why = reason === "open" ? "opening hedge" : reason === "close" ? "closing hedge" : reason === "rebalance" ? "hedge adjustment" : reason;
  return {
    title: `Hedge ${side === "buy" ? "bought" : "sold"} ${fmtUnits(sz)}${market ? ` ${market}` : ""}`,
    detail: `at ${fmtPrice(px)} · fee ${fmtUsd(fee)} · ${why}`,
    tone: "neutral",
    level: reason === "rebalance" ? "detail" : "key",
    icon: "hedge",
  };
}

export function explainItem(it: Record<string, unknown>, market?: string): Explained {
  if (it.kind === "chain") return explainChain(String(it.event), (it.args as Record<string, unknown>) ?? {});
  if (it.kind === "fill") return explainFill(String(it.event), Number(it.sz), Number(it.px), Number(it.fee), String(it.reason), market);
  return explainDecision(String(it.event), (it.detail as Record<string, unknown>) ?? null);
}
