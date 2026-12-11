import { Hono } from "hono";
import { erc20Abi, formatEther, isAddress, type Address } from "viem";
import { idealPayoff, termStrikeGrid, engineFeeAccrual, VOL_ESTIMATOR_VERSION } from "@strike/core";
import { burnAbi, feeEscrowAbi, feeReservationAbi, stakingAbi } from "@strike/chains/abis";
import type { Env } from "../env";
import { enabledMarkets, enabledTerms, loadConfig, tokenFeaturesOn, type RuntimeConfig } from "../config";
import { contractOf, hasContract, operatorAccount, publicClient } from "../lib/chain";
import { ApiError, clientIp, errorResponse, nowSec, redact } from "../lib/http";
import { fetchCandles } from "../lib/hl";
import { getSnapshot, volatility } from "../oracle";
import { createQuote, defaultVenue, QuoteBody } from "../quotes";
import { tokenMarket } from "../token";
import { kickIndexer } from "../indexer";
import { faucetGas, faucetVoucher, FAUCET_ASSETS, GAS_DRIP } from "../faucet";
import { isAdmin, issueNonce, logout, sessionAddress, verifySiwe } from "../auth";
import type { SimEngine } from "../engine";

type App = { Bindings: Env };
export const api = new Hono<App>();

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const lc = (s: string) => s.toLowerCase();

export function engineStub(env: Env) {
  const ns = env.SIM_ENGINE as unknown as DurableObjectNamespace<SimEngine>;
  return ns.get(ns.idFromName("engine"));
}

api.onError((e, c) => errorResponse(c, e));

// ------------------------------------------------------------------ config and health

api.get("/config", async (c) => {
  const cfg = await loadConfig(c.env);
  const m = cfg.manifest;
  return c.json({
    env: c.env.STRIKE_ENV,
    engineMode: c.env.ENGINE_MODE,
    manifest: { version: m.version, label: m.label, createdAt: m.createdAt, chains: m.chains, contracts: m.contracts, tokens: m.tokens, notes: m.notes, signer: m.signature?.signer ?? null },
    execution: m.execution
      ? {
          network: m.execution.network,
          markets: m.execution.markets,
          access: m.execution.access,
          limits: m.execution.limits,
          paused: cfg.flags["execution.paused"] === true,
          defaultVenue: defaultVenue(cfg),
          explorer: m.execution.network === "testnet" ? "https://app.hyperliquid-testnet.xyz/explorer" : "https://app.hyperliquid.xyz/explorer",
        }
      : null,
    params: cfg.params,
    markets: enabledMarkets(cfg),
    terms: enabledTerms(cfg),
    flags: cfg.flags,
    token: { revealed: cfg.token.revealed, address: cfg.token.revealed ? cfg.token.address : null, chainId: cfg.token.chainId, symbol: cfg.token.revealed ? cfg.token.symbol : null, name: cfg.token.revealed ? cfg.token.name : null, decimals: cfg.token.decimals, revealedAt: cfg.token.revealedAt, tradeUrl: tradeUrl(c.env, cfg) },
    tokenFeatures: tokenFeaturesOn(cfg),
    faucet: Object.fromEntries(Object.entries(FAUCET_ASSETS).map(([k, v]) => [k, v.display])),
    gasDrip: c.env.STRIKE_ENV === "testnet" && cfg.flags["faucet.enabled"] !== false && cfg.flags["faucet.gas"] !== false ? { display: GAS_DRIP.display, minBalance: GAS_DRIP.minBalance.toString() } : null,
    turnstileSiteKey: c.env.TURNSTILE_SITE_KEY ?? null,
    estimatorVersion: VOL_ESTIMATOR_VERSION,
    source: "strike-api",
    asOf: nowSec(),
  });
});

api.get("/manifest", async (c) => c.json((await loadConfig(c.env)).manifest));

api.get("/health", async (c) => {
  const env = c.env;
  const cfg = await loadConfig(env);
  const chains: Record<string, unknown> = {};
  await Promise.all(
    [cfg.manifest.chains.hyperEvm, cfg.manifest.chains.elysium].map(async (id) => {
      const t0 = Date.now();
      try {
        const head = await publicClient(env, id).getBlockNumber();
        chains[id] = { ok: true, head: Number(head), latencyMs: Date.now() - t0 };
      } catch (e) {
        chains[id] = { ok: false, error: redact(e instanceof Error ? e.message : String(e)).slice(0, 160) };
      }
    }),
  );
  let venue: Record<string, unknown> = { ok: false };
  try {
    const snap = await getSnapshot(env, enabledMarkets(cfg).map((m) => m.symbol));
    venue = { ok: !snap.stale, oracleAgeSec: nowSec() - snap.ts, latencyMs: snap.latencyMs, source: snap.source, lastError: snap.lastError };
  } catch (e) {
    venue = { ok: false, error: redact(e instanceof Error ? e.message : String(e)) };
  }
  const indexer = JSON.parse((await env.CONFIG.get("indexer:last")) ?? "null");
  let engine: unknown = null;
  if (env.ENGINE_MODE !== "off") engine = await engineStub(env).status().catch(() => null);
  const vols = await Promise.all(enabledMarkets(cfg).map((m) => volatility(env, m.symbol)));
  return c.json({
    env: env.STRIKE_ENV,
    engineMode: env.ENGINE_MODE,
    paused: Boolean(cfg.flags["exposure.paused"]),
    banner: cfg.flags["banner.message"] || null,
    chains,
    venue,
    indexer,
    engine,
    volatility: Object.fromEntries(vols.map((v) => [v.market, { ok: v.sigma !== null, observations: v.observations, backfilled: v.backfilled, endHour: v.endHour }])),
    source: "strike-api",
    asOf: nowSec(),
  });
});

// ------------------------------------------------------------------ markets

api.get("/markets", async (c) => {
  const cfg = await loadConfig(c.env);
  const markets = enabledMarkets(cfg);
  const snap = await getSnapshot(c.env, markets.map((m) => m.symbol));
  const vols = await Promise.all(markets.map((m) => volatility(c.env, m.symbol)));
  return c.json({
    markets: markets.map((m, i) => {
      const a = snap.assets[m.symbol];
      const v = vols[i]!;
      return {
        symbol: m.symbol,
        tick: m.tick,
        szDecimals: a?.szDecimals ?? m.szDecimals,
        maxBudgetUsd: m.maxBudgetUsd,
        volBounds: m.volBounds,
        markPx: a?.markPx ?? null,
        oraclePx: a?.oraclePx ?? null,
        midPx: a?.midPx ?? null,
        change24hPct: a ? ((a.markPx - a.prevDayPx) / a.prevDayPx) * 100 : null,
        fundingHourly: a?.funding ?? null,
        openInterest: a?.openInterest ?? null,
        dayNtlVlm: a?.dayNtlVlm ?? null,
        sigma: v.sigma,
        volObservations: v.observations,
        volBackfilled: v.backfilled,
        estimatorVersion: v.version,
      };
    }),
    stale: snap.stale,
    source: snap.source,
    asOf: snap.ts,
  });
});

const CANDLE_WINDOW: Record<string, number> = { "1m": 86_400, "5m": 3 * 86_400, "15m": 3 * 86_400, "1h": 14 * 86_400, "4h": 60 * 86_400, "1d": 365 * 86_400 };

api.get("/markets/:symbol/candles", async (c) => {
  const symbol = c.req.param("symbol");
  const interval = c.req.query("interval") ?? "1h";
  const win = CANDLE_WINDOW[interval];
  if (!win) throw new ApiError(400, "bad-interval", "Interval must be 1m, 5m, 15m, 1h, 4h or 1d.");
  const key = `candles:${symbol}:${interval}`;
  const cached = await c.env.CONFIG.get(key);
  const prev = cached ? (JSON.parse(cached) as { asOf: number }) : null;
  if (prev && nowSec() - prev.asOf < 30) return c.json(prev);
  const end = Date.now();
  try {
    const candles = await fetchCandles(c.env.HL_API, symbol, interval, end - win * 1000, end);
    const out = { symbol, interval, candles, source: `hyperliquid:${new URL(c.env.HL_API).hostname}`, asOf: nowSec() };
    await c.env.CONFIG.put(key, JSON.stringify(out), { expirationTtl: 86_400 });
    return c.json(out);
  } catch (e) {
    // Venue busy: the last copy (up to a day old) is better than an empty chart.
    if (prev) return c.json({ ...prev, stale: true });
    throw e;
  }
});

api.get("/markets/:symbol/vol", async (c) => c.json({ ...(await volatility(c.env, c.req.param("symbol"))), source: "strike-oracle-recorder", asOf: nowSec() }));

api.get("/markets/:symbol/grid", async (c) => {
  const cfg = await loadConfig(c.env);
  const symbol = c.req.param("symbol");
  const m = enabledMarkets(cfg).find((x) => x.symbol === symbol);
  if (!m) throw new ApiError(404, "market-unavailable", "Unknown market.");
  const budget = Number(c.req.query("budget") ?? 100);
  const side = c.req.query("side") === "put" ? "put" : "call";
  const [snap, v] = await Promise.all([getSnapshot(c.env, [symbol]), volatility(c.env, symbol)]);
  const a = snap.assets[symbol];
  if (!a || v.sigma === null) return c.json({ cells: [], reason: v.sigma === null ? "volatility-unavailable" : "price-unavailable", asOf: nowSec() });
  const terms = enabledTerms(cfg);
  const cells = termStrikeGrid({ spot: a.oraclePx, sigma: v.sigma, budget, isCall: side === "call", tick: m.tick }, { ...cfg.params, termsDays: terms });
  return c.json({ symbol, side, budget, spot: a.oraclePx, sigma: v.sigma, cells, source: snap.source, asOf: snap.ts });
});

// ------------------------------------------------------------------ quotes

api.post("/quotes", async (c) => {
  const body = QuoteBody.parse(await c.req.json());
  return c.json(await createQuote(c.env, body));
});

api.get("/quotes/:id", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM quotes WHERE quote_id = ?").bind(c.req.param("id")).first<Record<string, unknown>>();
  if (!row) throw new ApiError(404, "not-found", "Quote not found.");
  return c.json({ ...row, quote: JSON.parse(row.quote_json as string), onchain: row.onchain_json ? JSON.parse(row.onchain_json as string) : null, quote_json: undefined, onchain_json: undefined });
});

// ------------------------------------------------------------------ positions

/**
 * A position account that was created but not authorized yet has no market, side or strike on its row (they are
 * recorded at authorization). Fill them from the quote the account was created for, so every screen can show it.
 */
async function withQuoteFallback(env: Env, rows: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
  const ids = rows.filter((r) => !r.market).map((r) => String(r.position_id));
  if (!ids.length) return rows;
  const q = await env.DB.prepare(`SELECT position_id, market, side, strike, term_days, expiry_ts, budget FROM quotes WHERE position_id IN (${ids.map(() => "?").join(",")}) ORDER BY created_at DESC`)
    .bind(...ids)
    .all<Record<string, unknown>>();
  const byId = new Map<string, Record<string, unknown>>();
  for (const r of q.results ?? []) if (!byId.has(String(r.position_id))) byId.set(String(r.position_id), r);
  return rows.map((r) => {
    if (r.market) return r;
    const f = byId.get(String(r.position_id));
    return f ? { ...r, market: f.market, side: f.side, strike: f.strike, term_days: f.term_days, expiry_ts: r.expiry_ts ?? f.expiry_ts, budget: r.budget ?? f.budget } : r;
  });
}

/** The page where STRIKE trades: TOKEN_TRADE_URL with {address} filled in, once the token is revealed. */
function tradeUrl(env: Env, cfg: { token: { revealed: boolean; address: string | null } }): string | null {
  if (!cfg.token.revealed || !cfg.token.address || !env.TOKEN_TRADE_URL) return null;
  return env.TOKEN_TRADE_URL.replace("{address}", cfg.token.address);
}

function positionView(r: Record<string, unknown>, now = nowSec()) {
  const budget = num(r.budget) ?? 0;
  const e0 = num(r.e0) ?? num(r.deposit);
  const loss = num(r.last_loss);
  const state = r.state as string;
  const settled = ["settled", "withdrawn", "failed-open"].includes(state);
  const finalEquity = num(r.final_equity);
  const engineFee = num(r.engine_fee) ?? 0;
  const acc = r.opened_at && r.term_days ? engineFeeAccrual({ prepaid: engineFee, termDays: Number(r.term_days), openedAtSec: Number(r.opened_at), nowSec: settled ? Number(r.settled_at ?? now) : now }) : null;
  const actions: Array<{ key: string; label: string }> = [];
  if (state === "created") actions.push({ key: "resume", label: "Finish opening or withdraw the deposit" });
  if (state === "settled" || state === "failed-open") actions.push({ key: "withdraw", label: "Withdraw to your wallet" });
  return {
    positionId: r.position_id,
    account: r.account,
    owner: r.owner,
    chainId: num(r.chain_id),
    engineMode: r.engine_mode,
    simulated: r.engine_mode === "sim",
    venue: r.engine_mode === "hl" ? "hyperliquid" : "sim",
    venueStage: r.hl_stage ?? null,
    venueEquity: num(r.venue_equity),
    market: r.market,
    side: r.side,
    strike: num(r.strike),
    termDays: num(r.term_days),
    expiryTs: num(r.expiry_ts),
    timeLeftSec: r.expiry_ts && !settled ? Math.max(0, Number(r.expiry_ts) - now) : 0,
    budget,
    deposit: num(r.deposit),
    engineFee,
    engineFeeAccrued: settled ? num(r.fee_accrued) : acc?.accrued ?? null,
    engineFeeRefundable: settled ? num(r.fee_refund) : acc?.refund ?? null,
    feeToken: r.fee_token,
    engineFeeStrike: num(r.engine_fee_strike),
    state,
    closeReason: r.close_reason,
    e0,
    units: num(r.units),
    unitsInitial: num(r.units_initial),
    hedge: num(r.hedge),
    hedgeUsd: r.hedge && r.last_oracle ? Number(r.hedge) * Number(r.last_oracle) : 0,
    avgPx: num(r.avg_px),
    realized: num(r.realized),
    fees: num(r.fees),
    funding: num(r.funding),
    lastMark: num(r.last_mark),
    lastOracle: num(r.last_oracle),
    equity: settled ? finalEquity : num(r.last_equity),
    loss: settled && finalEquity !== null && e0 !== null ? Math.max(0, e0 - finalEquity) : loss,
    riskUsedPct: budget > 0 ? (((settled && finalEquity !== null && e0 !== null ? Math.max(0, e0 - finalEquity) : loss) ?? 0) / budget) * 100 : 0,
    pnl: settled && finalEquity !== null && e0 !== null ? finalEquity - e0 : r.last_equity !== null && e0 !== null ? Number(r.last_equity) - e0 : null,
    delta: num(r.last_delta),
    bands: r.bands_json ? JSON.parse(r.bands_json as string) : { b70: false, b90: false },
    finalEquity,
    feeRefund: num(r.fee_refund),
    openedAt: num(r.opened_at),
    closingAt: num(r.closing_at),
    settledAt: num(r.settled_at),
    withdrawnAt: num(r.withdrawn_at),
    lastTick: num(r.last_tick),
    manifestVersion: r.manifest_version,
    createdAt: num(r.created_at),
    actions,
  };
}

api.get("/positions", async (c) => {
  const owner = c.req.query("owner");
  const state = c.req.query("state");
  let sql = "SELECT * FROM positions";
  const args: unknown[] = [];
  const where: string[] = [];
  if (owner) {
    if (!isAddress(owner)) throw new ApiError(400, "bad-owner", "Invalid owner address.");
    where.push("owner = ?");
    args.push(lc(owner));
  }
  if (state === "open") where.push("state IN ('created','opening','active','closing')");
  if (state === "closed") where.push("state IN ('settled','withdrawn','failed-open')");
  if (where.length) sql += ` WHERE ${where.join(" AND ")}`;
  sql += " ORDER BY created_at DESC LIMIT 200";
  const rows = await withQuoteFallback(c.env, (await c.env.DB.prepare(sql).bind(...(args as never[])).all()).results ?? []);
  return c.json({ positions: rows.map((r) => positionView(r)), source: "strike-indexer+engine", asOf: nowSec() });
});

api.get("/positions/:id", async (c) => {
  const id = lc(c.req.param("id"));
  const r0 = await c.env.DB.prepare("SELECT * FROM positions WHERE position_id = ?").bind(id).first();
  if (!r0) throw new ApiError(404, "not-found", "Position not found. If you just authorized it, it appears within a minute.");
  const r = (await withQuoteFallback(c.env, [r0]))[0]!;
  const [events, decisions, fills, ledger, quote] = await Promise.all([
    c.env.DB.prepare("SELECT chain_id, contract, event, block_number, tx_hash, log_index, args_json, finality, ts FROM chain_events WHERE position_id = ? ORDER BY block_number, log_index").bind(id).all(),
    c.env.DB.prepare("SELECT kind, detail_json, ts FROM decisions WHERE position_id = ? ORDER BY id DESC LIMIT 200").bind(id).all(),
    c.env.DB.prepare("SELECT side, px, sz, fee, reason, simulated, ts, venue_oid, venue_tid, venue_hash, closed_pnl FROM fills WHERE position_id = ? ORDER BY id DESC LIMIT 200").bind(id).all(),
    c.env.DB.prepare("SELECT kind, amount, asset, ref, ts FROM ledger_entries WHERE position_id = ? ORDER BY id").bind(id).all(),
    r.quote_id ? c.env.DB.prepare("SELECT quote_json, onchain_json, created_at FROM quotes WHERE quote_id = ?").bind(r.quote_id).first() : Promise.resolve(null),
  ]);
  return c.json({
    position: positionView(r),
    timeline: (events.results ?? []).map((e) => ({ ...e, args: JSON.parse(e.args_json as string), args_json: undefined })),
    decisions: (decisions.results ?? []).map((d) => ({ kind: d.kind, detail: JSON.parse((d.detail_json as string) ?? "null"), ts: d.ts })),
    fills: fills.results ?? [],
    ledger: ledger.results ?? [],
    quote: quote ? JSON.parse(quote.quote_json as string) : null,
    source: "strike-indexer+engine",
    asOf: nowSec(),
  });
});

api.get("/positions/:id/receipt", async (c) => {
  const id = lc(c.req.param("id"));
  const cfg = await loadConfig(c.env);
  const r0 = await c.env.DB.prepare("SELECT * FROM positions WHERE position_id = ?").bind(id).first();
  if (!r0) throw new ApiError(404, "not-found", "Position not found.");
  const r = (await withQuoteFallback(c.env, [r0]))[0]!;
  const [events, fills, ledger, decisions] = await Promise.all([
    c.env.DB.prepare("SELECT chain_id, contract, event, block_number, block_hash, tx_hash, log_index, args_json, finality, ts FROM chain_events WHERE position_id = ? ORDER BY block_number, log_index").bind(id).all(),
    c.env.DB.prepare("SELECT side, px, sz, fee, reason, simulated, ts, venue_oid, venue_tid, venue_hash, closed_pnl FROM fills WHERE position_id = ? ORDER BY id").bind(id).all(),
    c.env.DB.prepare("SELECT kind, amount, asset, ref, ts FROM ledger_entries WHERE position_id = ? ORDER BY id").bind(id).all(),
    c.env.DB.prepare("SELECT kind, detail_json, ts FROM decisions WHERE position_id = ? AND kind IN ('tx','open','settle','floor-band','latch','failed-open') ORDER BY id").bind(id).all(),
  ]);
  const receipt = {
    kind: "strike-position-receipt",
    version: 1,
    positionId: id,
    environment: c.env.STRIKE_ENV,
    engineMode: r.engine_mode,
    simulated: r.engine_mode === "sim",
    manifestVersion: r.manifest_version ?? cfg.manifest.version,
    position: positionView(r),
    onchainRecords: (events.results ?? []).map((e) => ({ chainId: e.chain_id, contract: e.contract, event: e.event, blockNumber: e.block_number, blockHash: e.block_hash, txHash: e.tx_hash, logIndex: e.log_index, finality: e.finality, args: JSON.parse(e.args_json as string), ts: e.ts })),
    operatorTransactions: (decisions.results ?? []).filter((d) => d.kind === "tx").map((d) => JSON.parse(d.detail_json as string)),
    venueFills: (fills.results ?? []).map((f) => ({ ...f, simulated: Boolean(f.simulated) })),
    ledger: ledger.results ?? [],
    crossChainMessages: [],
    generatedAt: nowSec(),
  };
  await c.env.DB.prepare("INSERT OR REPLACE INTO receipts (position_id, json, updated_at) VALUES (?, ?, ?)").bind(id, JSON.stringify(receipt), nowSec()).run();
  return new Response(JSON.stringify(receipt, null, 2), { headers: { "content-type": "application/json", "content-disposition": `attachment; filename="strike-receipt-${id.slice(0, 10)}.json"` } });
});

api.get("/activity", async (c) => {
  const owner = c.req.query("owner");
  const position = c.req.query("position");
  const kind = c.req.query("kind");
  const before = Number(c.req.query("cursor") ?? nowSec() + 1);
  const items: Array<Record<string, unknown>> = [];
  if (!owner && !position) throw new ApiError(400, "filter-required", "Filter by owner or position.");
  const posIds = position
    ? [lc(position)]
    : ((await c.env.DB.prepare("SELECT position_id FROM positions WHERE owner = ?").bind(lc(owner!)).all<{ position_id: string }>()).results ?? []).map((r) => r.position_id);
  const ph = posIds.map(() => "?").join(",") || "''";
  if (!kind || kind === "chain") {
    const ev = await c.env.DB.prepare(`SELECT 'chain' AS kind, chain_id, contract, event, tx_hash, position_id, finality, ts, args_json FROM chain_events WHERE (position_id IN (${ph}) ${owner ? "OR user = ?" : ""}) AND ts < ? ORDER BY ts DESC LIMIT 100`)
      .bind(...posIds, ...(owner ? [lc(owner)] : []), before)
      .all();
    items.push(...(ev.results ?? []).map((e) => ({ ...e, args: JSON.parse(e.args_json as string), args_json: undefined })));
  }
  if (posIds.length && (!kind || kind === "decision")) {
    const d = await c.env.DB.prepare(`SELECT 'decision' AS kind, position_id, kind AS event, detail_json, ts FROM decisions WHERE position_id IN (${ph}) AND ts < ? ORDER BY ts DESC LIMIT 100`).bind(...posIds, before).all();
    items.push(...(d.results ?? []).map((e) => ({ ...e, detail: JSON.parse((e.detail_json as string) ?? "null"), detail_json: undefined })));
  }
  if (posIds.length && (!kind || kind === "fill")) {
    const f = await c.env.DB.prepare(`SELECT 'fill' AS kind, position_id, side AS event, px, sz, fee, reason, simulated, ts FROM fills WHERE position_id IN (${ph}) AND ts < ? ORDER BY ts DESC LIMIT 100`).bind(...posIds, before).all();
    items.push(...(f.results ?? []));
  }
  items.sort((a, b) => Number(b.ts) - Number(a.ts));
  const page = items.slice(0, 100);
  return c.json({ items: page, nextCursor: page.length === 100 ? page[page.length - 1]!.ts : null, source: "strike-indexer+engine", asOf: nowSec() });
});

// ------------------------------------------------------------------ staking

async function stakeOverview(env: Env, cfg: RuntimeConfig) {
  if (!hasContract(cfg.manifest, "staking")) return null;
  const s = contractOf(cfg.manifest, "staking");
  const client = publicClient(env, s.chainId);
  const [totalStaked, cooldown, t1, t2, t3, usdcStream, incentive, feeStrike] = await Promise.all([
    client.readContract({ address: s.address, abi: stakingAbi, functionName: "totalStaked" }),
    client.readContract({ address: s.address, abi: stakingAbi, functionName: "cooldownPeriod" }),
    client.readContract({ address: s.address, abi: stakingAbi, functionName: "tierThresholds", args: [0n] }),
    client.readContract({ address: s.address, abi: stakingAbi, functionName: "tierThresholds", args: [1n] }),
    client.readContract({ address: s.address, abi: stakingAbi, functionName: "tierThresholds", args: [2n] }),
    client.readContract({ address: s.address, abi: stakingAbi, functionName: "streamInfo", args: [0] }),
    client.readContract({ address: s.address, abi: stakingAbi, functionName: "streamInfo", args: [1] }),
    client.readContract({ address: s.address, abi: stakingAbi, functionName: "streamInfo", args: [2] }),
  ]);
  const paid = await env.DB.prepare("SELECT COALESCE(SUM(staker_share),0) AS usdc FROM fee_batches").first<{ usdc: number }>();
  const tok = (v: bigint) => Number(formatEther(v));
  return {
    contract: s,
    totalStaked: tok(totalStaked),
    cooldownSec: Number(cooldown),
    tiers: [
      { tier: 1, minStake: tok(t1), discountPct: cfg.params.tierDiscountsPct[1] },
      { tier: 2, minStake: tok(t2), discountPct: cfg.params.tierDiscountsPct[2] },
      { tier: 3, minStake: tok(t3), discountPct: cfg.params.tierDiscountsPct[3] },
    ],
    streams: {
      usdcFees: { token: usdcStream[0], perSecond: Number(usdcStream[1]) / 1e6, finish: Number(usdcStream[2]), remaining: Number(usdcStream[3]) / 1e6 },
      launchIncentive: { token: incentive[0], perSecond: tok(incentive[1]), finish: Number(incentive[2]), remaining: tok(incentive[3]) },
      strikeFees: { token: feeStrike[0], perSecond: tok(feeStrike[1]), finish: Number(feeStrike[2]), remaining: tok(feeStrike[3]) },
    },
    usdcPaidToStakers: paid?.usdc ?? 0,
  };
}

api.get("/stake/overview", async (c) => {
  const cfg = await loadConfig(c.env);
  return c.json({ enabled: tokenFeaturesOn(cfg) && cfg.flags["staking.enabled"] !== false, overview: await stakeOverview(c.env, cfg), source: "elysium", asOf: nowSec() });
});

api.get("/stake/:address", async (c) => {
  const cfg = await loadConfig(c.env);
  const a = c.req.param("address");
  if (!isAddress(a)) throw new ApiError(400, "bad-address", "Invalid address.");
  if (!hasContract(cfg.manifest, "staking")) return c.json({ account: null });
  const s = contractOf(cfg.manifest, "staking");
  const r = await publicClient(c.env, s.chainId).readContract({ address: s.address, abi: stakingAbi, functionName: "account", args: [a as Address] });
  const history = await c.env.DB.prepare("SELECT event, args_json, tx_hash, ts, finality FROM chain_events WHERE contract = 'staking' AND user = ? ORDER BY ts DESC LIMIT 50").bind(lc(a)).all();
  const tok = (v: bigint) => Number(formatEther(v));
  return c.json({
    account: { staked: tok(r[0]), cooling: tok(r[1]), readyAt: Number(r[2]), tier: Number(r[3]), usdcClaimable: Number(r[4]) / 1e6, incentiveClaimable: tok(r[5]), strikeFeeClaimable: tok(r[6]) },
    history: (history.results ?? []).map((h) => ({ ...h, args: JSON.parse(h.args_json as string), args_json: undefined })),
    source: "elysium",
    asOf: nowSec(),
  });
});

// ------------------------------------------------------------------ stats

api.get("/stats/summary", async (c) => {
  const env = c.env;
  const cfg = await loadConfig(env);
  const [byState, byReason, vol, tracking] = await Promise.all([
    env.DB.prepare("SELECT state, COUNT(*) AS n FROM positions GROUP BY state").all<{ state: string; n: number }>(),
    env.DB.prepare("SELECT close_reason AS reason, COUNT(*) AS n FROM positions WHERE close_reason IS NOT NULL GROUP BY close_reason").all<{ reason: string; n: number }>(),
    env.DB.prepare("SELECT COALESCE(SUM(units_initial * strike), 0) AS notional, COUNT(*) AS n FROM positions WHERE state != 'created'").first<{ notional: number; n: number }>(),
    env.DB.prepare("SELECT units_initial, strike, side, budget, e0, final_equity, last_oracle FROM positions WHERE close_reason = 'expiry' AND final_equity IS NOT NULL LIMIT 500").all(),
  ]);
  let fees: Record<string, number> | null = null;
  if (hasContract(cfg.manifest, "feeEscrow")) {
    const e = contractOf(cfg.manifest, "feeEscrow");
    const client = publicClient(env, e.chainId);
    const [accrued, batched] = await Promise.all([client.readContract({ address: e.address, abi: feeEscrowAbi, functionName: "accruedTotal" }), client.readContract({ address: e.address, abi: feeEscrowAbi, functionName: "batchedTotal" })]);
    fees = { engineFeesAccrued: Number(accrued) / 1e6, engineFeesBatched: Number(batched) / 1e6 };
  }
  let burn: Record<string, number> | null = null;
  if (hasContract(cfg.manifest, "burn")) {
    const b = contractOf(cfg.manifest, "burn");
    const client = publicClient(env, b.chainId);
    const [burned, queued, usdcIn] = await Promise.all([
      client.readContract({ address: b.address, abi: burnAbi, functionName: "totalBurned" }),
      client.readContract({ address: b.address, abi: burnAbi, functionName: "queuedUsdc" }),
      client.readContract({ address: b.address, abi: burnAbi, functionName: "totalUsdcIn" }),
    ]);
    let resBurned = 0n;
    if (hasContract(cfg.manifest, "feeReservation")) {
      const r = contractOf(cfg.manifest, "feeReservation");
      resBurned = await publicClient(env, r.chainId).readContract({ address: r.address, abi: feeReservationAbi, functionName: "totalBurned" });
    }
    burn = { strikeBurned: Number(formatEther(burned + resBurned)), burnQueueUsdc: Number(queued) / 1e6, burnUsdcIn: Number(usdcIn) / 1e6 };
  }
  const paid = await env.DB.prepare("SELECT COALESCE(SUM(staker_share),0) AS usdc, COUNT(*) AS n FROM fee_batches").first<{ usdc: number; n: number }>();
  const errs = (tracking.results ?? []).map((r) => {
    const payoff = idealPayoff(Number(r.units_initial), Number(r.strike), Number(r.last_oracle), r.side === "call");
    const actual = Number(r.final_equity) - Number(r.e0);
    const model = payoff - Number(r.budget);
    return Math.abs(actual - model);
  });
  return c.json({
    positions: Object.fromEntries((byState.results ?? []).map((r) => [r.state, r.n])),
    howEnded: Object.fromEntries((byReason.results ?? []).map((r) => [r.reason, r.n])),
    volumeNotionalUsd: vol?.notional ?? 0,
    positionsOpened: vol?.n ?? 0,
    trackingError: errs.length ? { meanAbsUsd: errs.reduce((a, b) => a + b, 0) / errs.length, samples: errs.length } : null,
    fees,
    burn,
    stakerPayoutsUsdc: paid?.usdc ?? 0,
    feeBatches: paid?.n ?? 0,
    stake: await stakeOverview(env, cfg).catch(() => null),
    engineMode: env.ENGINE_MODE,
    source: "strike-indexer+chains",
    asOf: nowSec(),
  });
});

api.get("/stats/fee-batches", async (c) => c.json({ batches: (await c.env.DB.prepare("SELECT * FROM fee_batches ORDER BY created_at DESC LIMIT 60").all()).results ?? [], asOf: nowSec() }));

api.get("/stats/burns", async (c) => {
  const rows = await c.env.DB.prepare("SELECT event, args_json, tx_hash, ts FROM chain_events WHERE contract IN ('burn','feeReservation') AND event IN ('Burned','Queued','Purchased','Consumed') ORDER BY ts DESC LIMIT 100").all();
  return c.json({ items: (rows.results ?? []).map((r) => ({ ...r, args: JSON.parse(r.args_json as string), args_json: undefined })), asOf: nowSec() });
});

api.get("/stats/latest", async (c) => {
  const rows = await c.env.DB.prepare("SELECT * FROM positions WHERE state != 'created' ORDER BY updated_at DESC LIMIT 20").all();
  return c.json({ positions: (rows.results ?? []).map((r) => positionView(r)), asOf: nowSec() });
});

// ------------------------------------------------------------------ token

api.get("/token", async (c) => {
  const cfg = await loadConfig(c.env);
  const market = await tokenMarket(c.env, cfg).catch(() => null);
  return c.json({
    revealed: cfg.token.revealed,
    address: cfg.token.revealed ? cfg.token.address : null,
    chainId: cfg.token.chainId,
    name: cfg.token.revealed ? cfg.token.name : null,
    symbol: cfg.token.revealed ? cfg.token.symbol : null,
    decimals: cfg.token.decimals,
    poolId: cfg.token.poolId,
    testToken: c.env.STRIKE_ENV === "testnet",
    featuresOn: tokenFeaturesOn(cfg),
    market,
    tradeUrl: tradeUrl(c.env, cfg),
    source: market?.source ?? "strike-api",
    asOf: nowSec(),
  });
});

// ------------------------------------------------------------------ indexer kick, faucet

const lastKick = new Map<string, number>();
api.post("/sync", async (c) => {
  const ip = clientIp(c);
  const t = Date.now();
  if ((lastKick.get(ip) ?? 0) > t - 2_000) return c.json({ ok: true, throttled: true });
  lastKick.set(ip, t);
  const r = await kickIndexer(c.env);
  if (r.touchedPositions.length && c.env.ENGINE_MODE === "sim") await engineStub(c.env).poke(200);
  return c.json({ ok: true, events: r.events, touched: r.touchedPositions.length, chains: r.chains });
});

api.post("/faucet/gas", async (c) => {
  const body = (await c.req.json()) as { address: string; turnstileToken?: string };
  return c.json(await faucetGas(c.env, body, clientIp(c)));
});

api.post("/faucet", async (c) => {
  const body = (await c.req.json()) as { address: string; asset: string; turnstileToken?: string };
  return c.json(await faucetVoucher(c.env, body, clientIp(c)));
});

// ------------------------------------------------------------------ sign-in and outstanding actions

api.post("/auth/nonce", async (c) => c.json({ nonce: await issueNonce(c.env) }));
api.post("/auth/verify", async (c) => {
  const { message, signature } = (await c.req.json()) as { message: string; signature: `0x${string}` };
  const address = await verifySiwe(c, message, signature);
  return c.json({ address, admin: isAdmin(c.env, address) });
});
api.post("/auth/logout", (c) => {
  logout(c);
  return c.json({ ok: true });
});
api.get("/auth/me", async (c) => {
  const address = await sessionAddress(c);
  return c.json({ address, admin: isAdmin(c.env, address) });
});

api.get("/me/actions", async (c) => {
  const address = await sessionAddress(c);
  if (!address) throw new ApiError(401, "signed-out", "Sign in with your wallet to see outstanding actions on every device.");
  const rows = await withQuoteFallback(c.env, (await c.env.DB.prepare("SELECT * FROM positions WHERE owner = ? AND state IN ('created','settled','failed-open') ORDER BY updated_at DESC").bind(lc(address)).all()).results ?? []);
  return c.json({ actions: rows.map((r) => positionView(r)).filter((p) => p.actions.length).map((p) => ({ positionId: p.positionId, market: p.market, side: p.side, state: p.state, actions: p.actions })), asOf: nowSec() });
});

api.get("/operator", async (c) => {
  const cfg = await loadConfig(c.env);
  try {
    const op = operatorAccount(c.env).address;
    const bal = await Promise.all([cfg.manifest.chains.hyperEvm, cfg.manifest.chains.elysium].map(async (id) => [id, Number(formatEther(await publicClient(c.env, id).getBalance({ address: op })))] as const));
    return c.json({ operator: op, gas: Object.fromEntries(bal), asOf: nowSec() });
  } catch {
    return c.json({ operator: null });
  }
});

export { positionView, stakeOverview, erc20Abi };
