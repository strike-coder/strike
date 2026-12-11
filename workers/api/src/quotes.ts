import { encodeAbiParameters, keccak256, parseAbi, toBytes, type Address, type Hex } from "viem";
import { z } from "zod";
import { buildQuote, usdToMicro, usdToMicroCeil, type QuoteResult, type Tier } from "@strike/core";
import { accountFactoryAbi, simAccountAbi, stakingAbi } from "@strike/chains/abis";
import type { Env } from "./env";
import { enabledMarkets, enabledTerms, loadConfig, tokenFeaturesOn, type RuntimeConfig } from "./config";
import { contractOf, hasContract, operatorAccount, publicClient, quoteSignerAccount } from "./lib/chain";
import { ApiError, canonicalJson, nowSec, randomHex } from "./lib/http";
import { getSnapshot, volatility } from "./oracle";
import { fetchSnapshot } from "./lib/hl";

export type Venue = "sim" | "hl";

const ACCOUNT_MARKET_ABI = parseAbi(["function market() view returns (uint32)"]);

/** The default venue: real execution where the manifest has no sim contracts (mainnet), sim otherwise. */
export function defaultVenue(cfg: RuntimeConfig): Venue {
  return hasContract(cfg.manifest, "accountFactory") ? "sim" : "hl";
}

/** Who may open real positions, and whether real execution is open at all right now. */
export function realAccess(cfg: RuntimeConfig, owner?: string): { available: boolean; allowed: boolean; reason: string | null } {
  const ex = cfg.manifest.execution;
  if (!ex || !hasContract(cfg.manifest, "hlAccountFactory")) return { available: false, allowed: false, reason: "Real execution is not configured on this environment." };
  if (cfg.flags["execution.paused"] === true) return { available: true, allowed: false, reason: "Real execution is paused while the engine reconciles with Hyperliquid." };
  if (ex.access.public) return { available: true, allowed: true, reason: null };
  const ok = Boolean(owner && ex.access.allow.some((a) => a.toLowerCase() === owner.toLowerCase()));
  return { available: true, allowed: ok, reason: ok ? null : "Real execution is limited to a list of wallets right now; this wallet is not on it." };
}

/** Below this much HYPE the engine operator could not see new positions through (each costs ~0.0014 HYPE). */
const OPERATOR_MIN_HYPE = 4_000_000_000_000_000n; // 0.004
let opGas: { at: number; wei: bigint } | null = null;
async function operatorGasLow(env: Env, cfg: RuntimeConfig): Promise<boolean> {
  try {
    if (!opGas || Date.now() - opGas.at > 60_000) {
      opGas = { at: Date.now(), wei: await publicClient(env, cfg.manifest.chains.hyperEvm).getBalance({ address: operatorAccount(env).address }) };
    }
    return opGas.wei < OPERATOR_MIN_HYPE;
  } catch {
    return false; // an RPC hiccup must not block quotes; the engine's own checks still apply
  }
}

/** Venue contracts for signing: factory, USDC and the EIP-712 domain version each factory verifies. */
function venueContracts(cfg: RuntimeConfig, venue: Venue) {
  return venue === "hl"
    ? { factory: contractOf(cfg.manifest, "hlAccountFactory"), usdc: contractOf(cfg.manifest, "usdcCircle").address, domainVersion: "3" }
    : { factory: contractOf(cfg.manifest, "accountFactory"), usdc: cfg.manifest.tokens.usdc.hyperEvm, domainVersion: "2" };
}

export const QuoteBody = z.object({
  market: z.string().min(1).max(12),
  side: z.enum(["call", "put"]),
  strike: z.number().positive(),
  termDays: z.number().int().positive(),
  budget: z.number().positive(),
  // The engine fee is always paid in USDC; the field is accepted for older clients and must say USDC.
  feeToken: z.literal("USDC", { message: "The engine fee is paid in USDC." }).optional(),
  owner: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  positionId: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  /** "sim": simulated hedge (testnet). "hl": real orders on Hyperliquid through a HyperAccount. */
  venue: z.enum(["sim", "hl"]).optional(),
});
export type QuoteBodyT = z.infer<typeof QuoteBody>;

export const QUOTE_TYPES = {
  Quote: [
    { name: "positionId", type: "bytes32" },
    { name: "owner", type: "address" },
    { name: "account", type: "address" },
    { name: "market", type: "uint32" },
    { name: "isCall", type: "bool" },
    { name: "strike", type: "uint256" },
    { name: "expiry", type: "uint64" },
    { name: "budget", type: "uint256" },
    { name: "deposit", type: "uint256" },
    { name: "engineFee", type: "uint256" },
    { name: "reservationNonce", type: "bytes32" },
    { name: "deadline", type: "uint64" },
    { name: "quoteDigest", type: "bytes32" },
  ],
} as const;

const ZERO32 = `0x${"0".repeat(64)}` as Hex;

export async function readTier(env: Env, cfg: RuntimeConfig, owner?: string): Promise<Tier> {
  if (!owner || !hasContract(cfg.manifest, "staking") || !tokenFeaturesOn(cfg) || cfg.flags["staking.enabled"] === false) return 0;
  const s = contractOf(cfg.manifest, "staking");
  try {
    const t = await publicClient(env, s.chainId).readContract({ address: s.address, abi: stakingAbi, functionName: "tierOf", args: [owner as Address] });
    return Math.max(0, Math.min(3, Number(t))) as Tier;
  } catch {
    return 0;
  }
}

export async function priceTicket(env: Env, body: QuoteBodyT) {
  const cfg = await loadConfig(env);
  if (env.ENGINE_MODE === "off") throw new ApiError(409, "trading-off", "Trading is paused right now. Open positions keep running, and closing and withdrawing still work.");
  const markets = enabledMarkets(cfg);
  const marketIndex = cfg.manifest.markets.findIndex((m) => m.symbol === body.market);
  const market = markets.find((m) => m.symbol === body.market);
  if (!market || marketIndex < 0) throw new ApiError(400, "market-unavailable", `${body.market} is not open for quotes.`);
  if (!enabledTerms(cfg).includes(body.termDays)) throw new ApiError(400, "term-unavailable", "That term is not offered.");

  const venue: Venue = body.venue ?? defaultVenue(cfg);
  const ex = cfg.manifest.execution;
  if (venue === "hl") {
    const acc = realAccess(cfg, body.owner);
    if (!acc.available) throw new ApiError(409, "venue-unavailable", acc.reason ?? "Real execution is not available.");
    if (body.owner && !acc.allowed) throw new ApiError(403, "pilot-only", acc.reason ?? "Not on the pilot list.");
    if (!ex!.markets.includes(body.market)) throw new ApiError(400, "market-unavailable", `Real execution is available on ${ex!.markets.join(", ")} for now.`);
  } else if (!hasContract(cfg.manifest, "accountFactory")) throw new ApiError(409, "venue-unavailable", "Simulated trading is not offered on this environment.");

  // Real positions are priced off the network they trade on (testnet prices differ from mainnet).
  const [snap, vol, tier] = await Promise.all([
    // Mainnet real execution trades the same venue the shared feed reads, so it uses the feed (cached, rate-limit safe).
    venue === "hl" && ex!.api !== env.HL_API ? fetchSnapshot(ex!.api, []).then((s) => ({ ...s, stale: false })) : getSnapshot(env, markets.map((m) => m.symbol)),
    volatility(env, body.market),
    readTier(env, cfg, body.owner),
  ]);
  const ctx = snap.assets[body.market];
  if (!ctx) throw new ApiError(503, "price-unavailable", "Venue prices are unavailable right now.");
  const params = { ...cfg.params, maxBudgetUsd: venue === "hl" ? Math.min(market.maxBudgetUsd, ex!.limits.maxBudgetUsd) : market.maxBudgetUsd, ...(venue === "hl" ? { minOrderUsd: ex!.limits.minOrderUsd } : {}) };

  const q = buildQuote(
    {
      market: body.market,
      isCall: body.side === "call",
      spot: ctx.oraclePx,
      oracleTs: snap.ts,
      strike: body.strike,
      termDays: body.termDays,
      budget: body.budget,
      sigma: vol.sigma,
      volObservations: vol.observations,
      tier,
      nowSec: nowSec(),
      volBounds: market.volBounds,
      oracleMaxAgeSec: 60,
      exposurePaused: Boolean(cfg.flags["exposure.paused"]),
    },
    params,
  );
  // A signed quote must be priced off a recent snapshot (the feed may serve one up to a minute old during a venue hiccup).
  if (!snap.stale && nowSec() - snap.ts > 20) (snap as { stale: boolean }).stale = true;
  if (snap.stale) q.blocks.push({ code: "stale-oracle", message: "The oracle price is stale. Quotes resume when it updates." });
  if (venue === "hl" && (ex!.activationUsd ?? 0) > 0 && q.units > 0) {
    // Hyperliquid takes its one-time activation fee from a new account's deposit: add it so trading equity is unchanged.
    const a = ex!.activationUsd!;
    q.tradingDeposit += a;
    q.totalUsdc += a;
    q.costLines.push({ key: "account-setup", label: "Hyperliquid account setup (one-time, new account)", usd: a, docs: "/docs/fees#account-setup" });
  }
  if (venue === "hl") {
    const lim = ex!.limits;
    if (q.tradingDeposit < lim.minDepositUsd) q.blocks.push({ code: "below-pilot-minimum", message: `Positions need a trading deposit of at least $${lim.minDepositUsd}.` });
    const open = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(deposit), 0) AS d FROM positions WHERE engine_mode = 'hl' AND state IN ('opening','active','closing')").first<{ n: number; d: number }>();
    if ((open?.n ?? 0) >= lim.maxOpenPositions) q.blocks.push({ code: "pilot-capacity", message: `STRIKE runs at most ${lim.maxOpenPositions} positions at once for now. Try again after one closes.` });
    if ((open?.d ?? 0) + q.tradingDeposit > lim.maxTotalDepositUsd) q.blocks.push({ code: "pilot-capacity", message: `Open deposits are capped at $${lim.maxTotalDepositUsd.toLocaleString("en-US")} for now. Try a smaller budget or try again later.` });
    if (await operatorGasLow(env, cfg)) q.blocks.push({ code: "pilot-capacity", message: "New positions are paused for a few minutes while the engine is refilled. Try again shortly." });
  }
  return { cfg, q: { ...q, ok: q.ok && !snap.stale && q.blocks.length === 0 }, vol, tier, marketIndex, ctx, market, venue };
}

/** Prices a ticket and, for a connected wallet, returns the signed on-chain quote and the action checklist. */
export async function createQuote(env: Env, body: QuoteBodyT) {
  const { cfg, q, vol, tier, marketIndex, ctx, market, venue } = await priceTicket(env, body);
  const quoteId = crypto.randomUUID();
  const base = {
    quoteId,
    quote: q,
    vol: { sigma: vol.sigma, observations: vol.observations, backfilled: vol.backfilled, version: vol.version, endHour: vol.endHour },
    tier,
    venue: { markPx: ctx.markPx, oraclePx: ctx.oraclePx, funding: ctx.funding, szDecimals: ctx.szDecimals, tick: market.tick },
    manifestVersion: cfg.manifest.version,
    engineMode: env.ENGINE_MODE,
    execution: venue,
  };
  if (!body.owner || !q.ok) {
    await storeQuote(env, quoteId, body, q, null, null, null, null, "priced");
    return { ...base, onchain: null, actions: [] };
  }
  return signQuote(env, cfg, body, q, quoteId, marketIndex, base, venue);
}

async function signQuote(env: Env, cfg: RuntimeConfig, body: QuoteBodyT, q: QuoteResult, quoteId: string, marketIndex: number, base: Record<string, unknown>, venue: Venue) {
  const owner = body.owner as Address;
  const vc = venueContracts(cfg, venue);
  const f = vc.factory;
  const client = publicClient(env, f.chainId);

  let positionId = (body.positionId as Hex | undefined) ?? (keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [owner, randomHex(32)])) as Hex);
  let existing = await client.readContract({ address: f.address, abi: accountFactoryAbi, functionName: "accountOf", args: [positionId] });
  let account: Address;
  let accountCreated = false;
  if (existing !== "0x0000000000000000000000000000000000000000") {
    const [accOwner, state, accMarket] = await Promise.all([
      client.readContract({ address: existing, abi: simAccountAbi, functionName: "owner" }),
      client.readContract({ address: existing, abi: simAccountAbi, functionName: "state" }),
      client.readContract({ address: existing, abi: ACCOUNT_MARKET_ABI, functionName: "market" }).catch(() => null),
    ]);
    if (accOwner.toLowerCase() !== owner.toLowerCase()) throw new ApiError(403, "not-owner", "This position belongs to another wallet.");
    if (Number(state) !== 0 || (accMarket !== null && Number(accMarket) !== marketIndex)) {
      // Already authorized, or created for another market (the account only accepts quotes for its own market):
      // start a fresh position instead of reusing it.
      positionId = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [owner, randomHex(32)])) as Hex;
      existing = "0x0000000000000000000000000000000000000000";
    } else {
      accountCreated = true;
    }
  }
  account = accountCreated
    ? (existing as Address)
    : await client.readContract({ address: f.address, abi: accountFactoryAbi, functionName: "predictAccount", args: [owner, positionId] });

  const now = nowSec();
  const deadline = BigInt(now + cfg.params.quoteTtlSeconds);
  const engineFeeMicro = usdToMicroCeil(q.engineFeeUsd);
  // The account contract still carries a reservation nonce; with USDC-only fees it is always zero.
  const reservationNonce = ZERO32;
  const doc = {
    quoteId,
    manifestVersion: cfg.manifest.version,
    estimator: base.vol,
    quote: { ...q, costLines: q.costLines.map((l) => ({ key: l.key, usd: l.usd })) },
    venue: base.venue,
    tier: base.tier,
  };
  const quoteDigest = keccak256(toBytes(canonicalJson(doc)));
  const message = {
    positionId,
    owner,
    account,
    market: marketIndex,
    isCall: q.isCall,
    strike: BigInt(Math.round(q.strike * 1e8)),
    expiry: BigInt(q.expiryTs),
    budget: usdToMicro(q.budget),
    deposit: usdToMicroCeil(q.tradingDeposit),
    engineFee: engineFeeMicro,
    reservationNonce,
    deadline,
    quoteDigest,
  };
  const signature = await quoteSignerAccount(env).signTypedData({
    domain: { name: "STRIKE", version: vc.domainVersion, chainId: f.chainId, verifyingContract: f.address },
    types: QUOTE_TYPES,
    primaryType: "Quote",
    message,
  });
  const digest = await client.readContract({ address: f.address, abi: accountFactoryAbi, functionName: "quoteHash", args: [message] });
  const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
  const onchain = { chainId: f.chainId, factory: f.address, usdc: vc.usdc, venue, quote: json(message), signature, digest };

  const fundAmount = (message.deposit + message.engineFee).toString();
  const actions = [
    { step: 1, key: "create", label: "Create the position account", chainId: f.chainId, done: accountCreated },
    { step: 2, key: "fund", label: "Fund the account with USDC", chainId: f.chainId, amount: fundAmount, done: false },
    { step: 3, key: "authorize", label: "Authorize the quote before it expires", chainId: f.chainId, done: false },
  ];
  await storeQuote(env, quoteId, body, q, positionId, account, onchain, { signature, digest, quoteDigest, deadline: Number(deadline) }, "signed");
  return { ...base, positionId, account, expiresAt: Number(deadline), onchain, actions };
}

async function storeQuote(
  env: Env,
  quoteId: string,
  body: QuoteBodyT,
  q: QuoteResult,
  positionId: string | null,
  account: string | null,
  onchain: unknown,
  sig: { signature: string; digest: string; quoteDigest: string; deadline: number } | null,
  status: string,
) {
  await env.DB.prepare(
    `INSERT INTO quotes (quote_id, position_id, owner, account, market, side, strike, term_days, expiry_ts, budget, spot, sigma, model_value, units, delta, notional, fee_token, quote_json, onchain_json, signature, digest, quote_digest, deadline, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      quoteId,
      positionId ?? "",
      body.owner?.toLowerCase() ?? null,
      account?.toLowerCase() ?? null,
      q.market,
      body.side,
      q.strike,
      q.termDays,
      q.expiryTs,
      q.budget,
      q.spot,
      q.sigma,
      q.modelValue,
      q.units,
      q.delta,
      q.notional,
      q.feeToken,
      JSON.stringify(q),
      onchain ? JSON.stringify(onchain) : null,
      sig?.signature ?? null,
      sig?.digest ?? null,
      sig?.quoteDigest ?? null,
      sig?.deadline ?? nowSec(),
      status,
      nowSec(),
    )
    .run();
}
