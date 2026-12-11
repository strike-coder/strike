/**
 * Real execution on Hyperliquid: price and size formatting, per-position API wallets, account reads,
 * IOC orders, and the testnet funding service. Every write to Hyperliquid from the Worker goes through here.
 */
import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { concat, keccak256, type Address, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { ExecutionConfig } from "@strike/chains";
import type { Env } from "../env";
import { ApiError } from "./http";

// ------------------------------------------------------------------ formatting (Hyperliquid tick and lot rules)

/** Drops trailing zeros from a fixed-point string. */
function trim(s: string): string {
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

/**
 * Perp price rule: at most 5 significant figures and at most (6 - szDecimals) decimals; integers are always valid.
 * Buys round up and sells round down so a limit never ends up tighter than intended.
 */
export function formatPx(px: number, szDecimals: number, side: "buy" | "sell" | "nearest" = "nearest"): string {
  if (!(px > 0)) throw new Error(`bad price ${px}`);
  const maxDec = Math.max(0, 6 - szDecimals);
  // Digits before the first significant one count against the 5-figure limit only above 1.
  const magnitude = Math.floor(Math.log10(px)) + 1;
  const dec = Math.min(maxDec, Math.max(0, 5 - magnitude));
  const f = 10 ** dec;
  const raw = px * f;
  const n = side === "buy" ? Math.ceil(raw - 1e-9) : side === "sell" ? Math.floor(raw + 1e-9) : Math.round(raw);
  return trim((n / f).toFixed(dec));
}

/** Lot rule: sizes are truncated (never rounded up) to szDecimals. */
export function formatSz(sz: number, szDecimals: number): string {
  const f = 10 ** szDecimals;
  return trim((Math.floor(Math.abs(sz) * f + 1e-9) / f).toFixed(szDecimals));
}

export function lot(szDecimals: number): number {
  return 10 ** -szDecimals;
}

/** USDC amount as Hyperliquid expects it in transfers (up to 6 decimals, no trailing zeros). */
export function formatUsd(micro: bigint): string {
  const neg = micro < 0n;
  const m = neg ? -micro : micro;
  const s = `${m / 1_000_000n}.${(m % 1_000_000n).toString().padStart(6, "0")}`;
  return (neg ? "-" : "") + trim(s);
}

// ------------------------------------------------------------------ clients and wallets

const transports = new Map<boolean, HttpTransport>();
function transport(isTestnet: boolean): HttpTransport {
  let t = transports.get(isTestnet);
  if (!t) {
    t = new HttpTransport({ isTestnet, timeout: 10_000 });
    transports.set(isTestnet, t);
  }
  return t;
}

export const isTestnet = (ex: ExecutionConfig) => ex.network === "testnet";
export const infoClient = (ex: ExecutionConfig) => new InfoClient({ transport: transport(isTestnet(ex)) });
const exchange = (ex: ExecutionConfig, wallet: PrivateKeyAccount) => new ExchangeClient({ transport: transport(isTestnet(ex)), wallet });

/** Each position trades through its own API wallet, derived from the engine seed and the position id. */
export function agentAccount(env: Env, positionId: string): PrivateKeyAccount {
  const seed = env.ENGINE_AGENT_SEED;
  if (!seed || !/^(0x)?[0-9a-fA-F]{64}$/.test(seed)) throw new ApiError(503, "agent-seed-missing", "ENGINE_AGENT_SEED is not configured");
  const pk = keccak256(concat([(seed.startsWith("0x") ? seed : `0x${seed}`) as Hex, positionId as Hex]));
  return privateKeyToAccount(pk);
}

export function fundingAccount(env: Env): PrivateKeyAccount {
  const k = env.FUNDING_PRIVATE_KEY;
  if (!k) throw new ApiError(503, "funding-key-missing", "FUNDING_PRIVATE_KEY is not configured");
  return privateKeyToAccount((k.startsWith("0x") ? k : `0x${k}`) as Hex);
}

// ------------------------------------------------------------------ reads

export interface VenuePosition {
  coin: string;
  szi: number;
  entryPx: number;
  unrealizedPnl: number;
  cumFundingSinceOpen: number;
}

export interface VenueAccount {
  /** Perp account value (USDC). */
  perp: number;
  withdrawable: number;
  spotUsdc: number;
  positions: VenuePosition[];
  ts: number;
}

export async function readAccount(ex: ExecutionConfig, user: Address, withSpot = true): Promise<VenueAccount> {
  const info = infoClient(ex);
  const [ch, spot] = await Promise.all([info.clearinghouseState({ user }), withSpot ? info.spotClearinghouseState({ user }) : Promise.resolve(null)]);
  return {
    perp: Number(ch.marginSummary.accountValue),
    withdrawable: Number(ch.withdrawable),
    spotUsdc: spot ? Number(spot.balances.find((b) => b.coin === "USDC")?.total ?? 0) : 0,
    positions: ch.assetPositions.map((ap) => ({
      coin: ap.position.coin,
      szi: Number(ap.position.szi),
      entryPx: Number(ap.position.entryPx ?? 0),
      unrealizedPnl: Number(ap.position.unrealizedPnl ?? 0),
      cumFundingSinceOpen: Number(ap.position.cumFunding?.sinceOpen ?? 0),
    })),
    ts: Date.now(),
  };
}

export interface VenueFill {
  coin: string;
  px: number;
  sz: number;
  side: "buy" | "sell";
  fee: number;
  closedPnl: number;
  oid: number;
  tid: number;
  hash: string;
  time: number;
}

export async function fillsFor(ex: ExecutionConfig, user: Address, oids: number[]): Promise<VenueFill[]> {
  if (!oids.length) return [];
  const all = await infoClient(ex).userFills({ user });
  const want = new Set(oids);
  return all
    .filter((f) => want.has(Number(f.oid)))
    .map((f) => ({
      coin: f.coin,
      px: Number(f.px),
      sz: Number(f.sz),
      side: f.side === "B" ? "buy" : "sell",
      fee: Number(f.fee),
      closedPnl: Number(f.closedPnl),
      oid: Number(f.oid),
      tid: Number(f.tid),
      hash: String(f.hash),
      time: Number(f.time),
    }));
}

// ------------------------------------------------------------------ trading (API wallet)

export interface OrderResult {
  ok: boolean;
  filledSz: number;
  avgPx: number;
  oid: number | null;
  error: string | null;
  limitPx: string;
  sz: string;
}

/**
 * Immediate-or-cancel limit order at the reference price plus a slippage allowance.
 * Signed by the position's API wallet, which trades the account's own Hyperliquid balance.
 */
export async function placeIoc(
  env: Env,
  ex: ExecutionConfig,
  positionId: string,
  asset: { index: number; szDecimals: number },
  size: number,
  refPx: number,
  slippageBps: number,
  reduceOnly: boolean,
): Promise<OrderResult> {
  const isBuy = size > 0;
  const limit = refPx * (1 + ((isBuy ? 1 : -1) * slippageBps) / 10_000);
  const limitPx = formatPx(limit, asset.szDecimals, isBuy ? "buy" : "sell");
  const sz = formatSz(size, asset.szDecimals);
  if (Number(sz) === 0) return { ok: false, filledSz: 0, avgPx: 0, oid: null, error: "size below one lot", limitPx, sz };
  try {
    const r = await exchange(ex, agentAccount(env, positionId)).order({
      orders: [{ a: asset.index, b: isBuy, p: limitPx, s: sz, r: reduceOnly, t: { limit: { tif: "Ioc" } } }],
      grouping: "na",
    });
    const st = r.response.data.statuses[0] as unknown as Record<string, unknown>;
    if (st && typeof st === "object" && "filled" in st) {
      const f = st.filled as { totalSz: string; avgPx: string; oid: number };
      return { ok: true, filledSz: Number(f.totalSz) * (isBuy ? 1 : -1), avgPx: Number(f.avgPx), oid: Number(f.oid), error: null, limitPx, sz };
    }
    const err = st && typeof st === "object" && "error" in st ? String(st.error) : JSON.stringify(st);
    return { ok: false, filledSz: 0, avgPx: 0, oid: null, error: err, limitPx, sz };
  } catch (e) {
    return { ok: false, filledSz: 0, avgPx: 0, oid: null, error: e instanceof Error ? e.message.slice(0, 240) : String(e), limitPx, sz };
  }
}

/** Sets cross leverage with the API wallet. Also proves the wallet is approved for the account. */
export async function setLeverage(env: Env, ex: ExecutionConfig, positionId: string, assetIndex: number, leverage: number): Promise<{ ok: boolean; error: string | null }> {
  try {
    await exchange(ex, agentAccount(env, positionId)).updateLeverage({ asset: assetIndex, isCross: true, leverage });
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message.slice(0, 240) : String(e) };
  }
}

// ------------------------------------------------------------------ testnet funding service

/**
 * Credits a new account on Hyperliquid testnet from STRIKE's funding account (testnet deposits don't reach new
 * addresses). The first transfer also activates the account; the funding account pays the 1 USDC fee.
 */
export async function creditFromFunding(env: Env, ex: ExecutionConfig, to: Address, micro: bigint): Promise<{ ok: boolean; error: string | null }> {
  if (!isTestnet(ex)) throw new ApiError(500, "mainnet-refused", "The funding service only runs on testnet");
  try {
    await exchange(ex, fundingAccount(env)).sendAsset({ destination: to, sourceDex: "spot", destinationDex: "spot", token: ex.usdcToken, amount: formatUsd(micro), fromSubAccount: "" });
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message.slice(0, 240) : String(e) };
  }
}

export async function fundingBalances(env: Env, ex: ExecutionConfig): Promise<{ address: Address; coreUsdc: number }> {
  const a = fundingAccount(env).address;
  const s = await infoClient(ex).spotClearinghouseState({ user: a });
  return { address: a, coreUsdc: Number(s.balances.find((b) => b.coin === "USDC")?.total ?? 0) };
}
