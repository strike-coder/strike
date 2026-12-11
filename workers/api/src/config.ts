import { DEFAULT_PARAMS, type ProtocolParams } from "@strike/core";
import type { Manifest } from "@strike/chains";
import type { Env } from "./env";
import { nowSec } from "./lib/http";
import bundledTestnet from "./manifests/testnet.json";
import bundledMainnet from "./manifests/mainnet.json";

export type Flags = Record<string, boolean | string | number>;

export const DEFAULT_FLAGS = (env: Env): Flags => ({
  "engine.mode": env.ENGINE_MODE,
  "market.BTC": true,
  "market.ETH": true,
  "term.1d": true,
  "term.7d": true,
  "term.30d": true,
  "staking.enabled": env.STRIKE_ENV === "testnet",
  "exposure.paused": false,
  // Real execution: set by the reconciler on a venue mismatch; new real positions stay closed until cleared.
  "execution.paused": false,
  "banner.message": "",
  "faucet.enabled": env.STRIKE_ENV === "testnet",
  "faucet.gas": env.STRIKE_ENV === "testnet",
});

export interface TokenRecord {
  env: string;
  chainId: number;
  address: string | null;
  revealed: boolean;
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  poolId: string | null;
  marketSource: string | null;
  verification: unknown;
  revealedBy: string | null;
  revealedAt: number | null;
}

export interface RuntimeConfig {
  manifest: Manifest;
  flags: Flags;
  params: ProtocolParams & Record<string, unknown>;
  token: TokenRecord;
}

let cache: { at: number; cfg: RuntimeConfig } | null = null;

export async function loadManifest(env: Env): Promise<Manifest> {
  const raw = await env.CONFIG.get("manifest:active");
  if (raw) return JSON.parse(raw) as Manifest;
  return (env.STRIKE_ENV === "testnet" ? bundledTestnet : bundledMainnet) as unknown as Manifest;
}

export async function loadFlags(env: Env): Promise<Flags> {
  const raw = await env.CONFIG.get("flags");
  return { ...DEFAULT_FLAGS(env), ...(raw ? (JSON.parse(raw) as Flags) : {}) };
}

export async function loadToken(env: Env, manifest: Manifest): Promise<TokenRecord> {
  const cached = await env.CONFIG.get("token:record");
  if (cached) return JSON.parse(cached) as TokenRecord;
  const row = await env.DB.prepare("SELECT * FROM token_config WHERE env = ?").bind(env.STRIKE_ENV).first<Record<string, unknown>>();
  const rec: TokenRecord = row
    ? {
        env: env.STRIKE_ENV,
        chainId: Number(row.chain_id),
        address: (row.address as string) ?? null,
        revealed: Boolean(row.revealed),
        name: (row.name as string) ?? null,
        symbol: (row.symbol as string) ?? null,
        decimals: row.decimals === null ? null : Number(row.decimals),
        poolId: (row.pool_id as string) ?? null,
        marketSource: (row.market_source as string) ?? null,
        verification: row.verification_json ? JSON.parse(row.verification_json as string) : null,
        revealedBy: (row.revealed_by as string) ?? null,
        revealedAt: row.revealed_at === null ? null : Number(row.revealed_at),
      }
    : {
        env: env.STRIKE_ENV,
        chainId: manifest.chains.elysium,
        address: null,
        revealed: false,
        name: null,
        symbol: null,
        decimals: null,
        poolId: null,
        marketSource: null,
        verification: null,
        revealedBy: null,
        revealedAt: null,
      };
  await env.CONFIG.put("token:record", JSON.stringify(rec), { expirationTtl: 300 });
  return rec;
}

/** Config is cached per isolate for 10 s; admin changes show within 60 s (APP-10, TOK-04). */
export async function loadConfig(env: Env, fresh = false): Promise<RuntimeConfig> {
  if (!fresh && cache && nowSec() - cache.at < 10) return cache.cfg;
  const manifest = await loadManifest(env);
  const [flags, token, override] = await Promise.all([loadFlags(env), loadToken(env, manifest), env.CONFIG.get("params:override")]);
  const extra = override ? (JSON.parse(override) as Partial<ProtocolParams>) : {};
  const base = { ...DEFAULT_PARAMS, ...(manifest.params as Partial<ProtocolParams>) };
  const params = { ...base, ...extra, sim: { ...base.sim, ...(extra.sim ?? {}) } } as RuntimeConfig["params"];
  const cfg = { manifest, flags, params, token };
  cache = { at: nowSec(), cfg };
  return cfg;
}

export function invalidateConfig() {
  cache = null;
}

export function enabledMarkets(cfg: RuntimeConfig) {
  return cfg.manifest.markets.filter((m) => m.enabled && cfg.flags[`market.${m.symbol}`] !== false);
}

export function enabledTerms(cfg: RuntimeConfig): number[] {
  return cfg.params.termsDays.filter((d) => cfg.flags[`term.${d}d`] !== false);
}

/** Token-dependent features need the revealed address AND the manifest binding (TOK-07). */
export function tokenFeaturesOn(cfg: RuntimeConfig): boolean {
  const bound = cfg.manifest.tokens.strike.address;
  return Boolean(cfg.token.revealed && cfg.token.address && bound && cfg.token.address.toLowerCase() === bound.toLowerCase());
}
