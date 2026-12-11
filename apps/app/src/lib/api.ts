import type { Manifest } from "@strike/chains";
import type { QuoteResult } from "@strike/core";

export class ApiFailure extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, { credentials: "include", ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  } catch {
    throw new ApiFailure(0, "network", "The STRIKE API is unreachable. Close and withdraw still work from your wallet.");
  }
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiFailure(res.status, body?.code ?? "error", body?.message ?? `Request failed (${res.status})`, body?.details);
  return body as T;
}

export const post = <T>(path: string, body?: unknown) => api<T>(path, { method: "POST", body: JSON.stringify(body ?? {}) });

export interface MarketRow {
  symbol: string;
  tick: number;
  szDecimals: number;
  maxBudgetUsd: number;
  volBounds: { min: number; max: number };
  markPx: number | null;
  oraclePx: number | null;
  midPx: number | null;
  change24hPct: number | null;
  fundingHourly: number | null;
  openInterest: number | null;
  dayNtlVlm: number | null;
  sigma: number | null;
  volObservations: number;
  volBackfilled: number;
  estimatorVersion: string;
}

export interface AppConfig {
  env: "testnet" | "mainnet";
  engineMode: "sim" | "testnet" | "mainnet" | "off";
  manifest: Pick<Manifest, "version" | "label" | "createdAt" | "chains" | "contracts" | "tokens" | "notes"> & { signer: string | null };
  params: Record<string, unknown> & { termsDays: number[]; minBudgetUsd: number; strikeRangePct: [number, number]; strikeStepPct: number; maxNotionalMultiple: number; tierDiscountsPct: number[] };
  markets: Array<{ symbol: string; tick: number; szDecimals: number; maxBudgetUsd: number }>;
  terms: number[];
  flags: Record<string, boolean | string | number>;
  token: { revealed: boolean; address: string | null; chainId: number; symbol: string | null; name: string | null; decimals: number | null; revealedAt: number | null };
  tokenFeatures: boolean;
  faucet: Record<string, string>;
  /** Testnet only: the faucet can send a little HyperEVM test HYPE to a wallet with no gas. */
  gasDrip: { display: string; minBalance: string } | null;
  turnstileSiteKey: string | null;
  estimatorVersion: string;
  /** Real execution on Hyperliquid (HyperAccount positions); null where it is not configured. */
  execution: null | {
    network: "testnet" | "mainnet";
    markets: string[];
    access: { public: boolean; allow: string[] };
    limits: { maxBudgetUsd: number; maxOpenPositions: number; maxTotalDepositUsd: number; minDepositUsd: number; minOrderUsd: number; leverage: number };
    paused: boolean;
    defaultVenue: Venue;
    explorer: string;
  };
}

export type Venue = "sim" | "hl";

export interface QuoteResponse {
  quoteId: string;
  quote: QuoteResult;
  vol: { sigma: number | null; observations: number; backfilled: number; version: string; endHour: number | null };
  tier: number;
  venue: { markPx: number; oraclePx: number; funding: number; szDecimals: number; tick: number };
  manifestVersion: string;
  engineMode: string;
  execution?: Venue;
  positionId?: string;
  account?: `0x${string}`;
  expiresAt?: number;
  onchain: null | { chainId: number; factory: `0x${string}`; usdc: `0x${string}`; venue?: Venue; quote: Record<string, string | number | boolean>; signature: `0x${string}`; digest: string };
  actions: Array<{ step: number; key: string; label: string; chainId: number; amount?: string; done: boolean }>;
}

export interface PositionView {
  positionId: string;
  account: `0x${string}`;
  owner: string;
  chainId: number;
  engineMode: string;
  simulated: boolean;
  venue?: "sim" | "hyperliquid";
  venueStage?: string | null;
  venueEquity?: number | null;
  market: string;
  side: "call" | "put";
  strike: number;
  termDays: number;
  expiryTs: number;
  timeLeftSec: number;
  budget: number;
  deposit: number;
  engineFee: number;
  engineFeeAccrued: number | null;
  engineFeeRefundable: number | null;
  feeToken: string;
  state: string;
  closeReason: string | null;
  e0: number | null;
  units: number | null;
  unitsInitial: number | null;
  hedge: number | null;
  hedgeUsd: number;
  avgPx: number | null;
  realized: number | null;
  fees: number | null;
  funding: number | null;
  lastMark: number | null;
  lastOracle: number | null;
  equity: number | null;
  loss: number | null;
  riskUsedPct: number;
  pnl: number | null;
  delta: number | null;
  bands: { b70: boolean; b90: boolean };
  finalEquity: number | null;
  feeRefund: number | null;
  openedAt: number | null;
  closingAt: number | null;
  settledAt: number | null;
  withdrawnAt: number | null;
  lastTick: number | null;
  manifestVersion: string | null;
  createdAt: number;
  actions: Array<{ key: string; label: string }>;
}

export interface Health {
  env: string;
  engineMode: string;
  paused: boolean;
  banner: string | null;
  chains: Record<string, { ok: boolean; head?: number; latencyMs?: number; error?: string }>;
  venue: { ok: boolean; oracleAgeSec?: number; latencyMs?: number; source?: string };
  indexer: { at: number; chains: Record<string, { head: number; finalized: number; cursorLag: number }> } | null;
  engine: { lastTick: number | null; lastError: { at: number; message: string } | null; live: number } | null;
  volatility: Record<string, { ok: boolean; observations: number; backfilled: number }>;
  asOf: number;
}
