/**
 * Real-execution steps for positions on the HyperAccount factory. Same rules as the sim engine (3 s floor checks,
 * 5% rebalance band, 70/90/97% floor bands, expiry close), but every hedge is a real IOC order on Hyperliquid and
 * every dollar moves on chain: HyperEVM → Hyperliquid at open, Hyperliquid → HyperEVM before settlement.
 *
 * Opening stages:  fund → perp → agent → lev → open
 * Closing stages:  unwind → to-spot → to-evm → settle
 * Each stage is idempotent and re-checks Hyperliquid before acting, so a tick that dies half way is safe to repeat.
 */
import { parseEther, type Abi, type Address, type Hex } from "viem";
import {
  blackScholes,
  engineFeeAccrual,
  evaluateFloor,
  rebalanceOrder,
  roundTowardZero,
  SECONDS_PER_YEAR,
  settle,
  usdToMicro,
  usdToMicroCeil,
  type BandsConsumed,
  type CloseReason,
} from "@strike/core";
import { hyperAccountAbi, usdcAbi } from "@strike/chains/abis";
import type { ExecutionConfig } from "@strike/chains";
import type { Env } from "./env";
import type { RuntimeConfig } from "./config";
import { chainOf, contractOf, hasContract, publicClient, rpcTransport } from "./lib/chain";
import { nowSec } from "./lib/http";
import type { AssetCtx, MarketSnapshot } from "./lib/hl";
import type { VolStatus } from "./oracle";
import { agentAccount, creditFromFunding, fillsFor, fundingAccount, infoClient, isTestnet, lot, placeIoc, readAccount, setLeverage, type OrderResult, type VenueAccount } from "./lib/hlexec";
import { createWalletClient } from "viem";

const REASON_CODE: Record<string, number> = { owner: 1, expiry: 2, floor: 3, "margin-stress": 4, liquidation: 5 };
const ACCOUNT_STATE = ["Created", "Opening", "Active", "Closing", "Settled", "Withdrawn", "FailedOpen"];
const DUST_USD = 0.000001;

export interface HlRow extends Record<string, unknown> {
  position_id: string;
  account: string;
  market: string;
  side: string;
  strike: number;
  term_days: number;
  expiry_ts: number;
  budget: number;
  deposit: number;
  engine_fee: number;
  fee_token: string;
  sigma_quote: number | null;
  e0: number | null;
  units: number;
  hedge: number;
  avg_px: number;
  realized: number;
  fees: number;
  funding: number;
  bands_json: string | null;
  state: string;
  close_reason: string | null;
  opened_at: number | null;
  last_funding_hour: number | null;
  open_attempts: number;
  hl_stage: string | null;
  hl_json: string | null;
}

interface HlState {
  gas?: string;
  activated?: string;
  fundTx?: string;
  sentMicro?: string;
  credited?: boolean;
  refunded?: string;
  toPerpTx?: string;
  toPerpAt?: number;
  agent?: string;
  agentTx?: string;
  levTries?: number;
  waits?: number;
  orderFails?: number;
  drift?: number;
  toSpotTx?: string;
  toSpotAt?: number;
  returnTx?: string;
  returnedWei?: string;
  returnAt?: number;
  failing?: string;
  closeFails?: number;
  newAccount?: boolean;
  feeBooked?: boolean;
  settleFails?: number;
  settleNextAt?: number;
  settleAlerted?: boolean;
}

export interface HlCtx {
  env: Env;
  write(chainId: number, address: Address, abi: Abi, functionName: string, args: unknown[], value?: bigint): Promise<Hex>;
  decision(positionId: string | null, kind: string, detail: unknown): Promise<void>;
  ledger(positionId: string, kind: string, amount: number, asset?: string, ref?: string | null): Promise<void>;
  save(p: HlRow, extra?: Record<string, unknown>): Promise<void>;
}

const msg = (e: unknown) => (e instanceof Error ? e.message.slice(0, 220) : String(e));

export class HlStepper {
  constructor(private ctx: HlCtx) {}

  private get env() {
    return this.ctx.env;
  }

  private state(p: HlRow): HlState {
    return p.hl_json ? (JSON.parse(p.hl_json) as HlState) : {};
  }

  private async persist(p: HlRow, st: HlState, stage: string | null, extra: Record<string, unknown> = {}) {
    p.hl_json = JSON.stringify(st);
    p.hl_stage = stage;
    await this.ctx.save(p, { hl_json: p.hl_json, hl_stage: stage, ...extra });
  }

  private async chainState(chainId: number, account: Address): Promise<string> {
    const s = await publicClient(this.env, chainId).readContract({ address: account, abi: hyperAccountAbi, functionName: "state" });
    return ACCOUNT_STATE[Number(s)] ?? "Unknown";
  }

  /** Records the venue fills of one order: exact price, size, fee and realised P&L from Hyperliquid. */
  private async recordFills(ex: ExecutionConfig, p: HlRow, r: OrderResult, reason: string) {
    if (!r.oid) return;
    let fills = await fillsFor(ex, p.account as Address, [r.oid]).catch(() => []);
    if (!fills.length) {
      await new Promise((s) => setTimeout(s, 800));
      fills = await fillsFor(ex, p.account as Address, [r.oid]).catch(() => []);
    }
    if (!fills.length && r.filledSz !== 0) {
      // The order filled but the fill feed lags: record the order result now, fees reconcile through equity.
      fills = [{ coin: p.market, px: r.avgPx, sz: Math.abs(r.filledSz), side: r.filledSz > 0 ? "buy" : "sell", fee: 0, closedPnl: 0, oid: r.oid, tid: 0, hash: "", time: Date.now() }];
    }
    for (const f of fills) {
      p.fees += f.fee;
      p.realized += f.closedPnl;
      await this.env.DB.prepare("INSERT INTO fills (position_id, side, px, sz, fee, reason, simulated, ts, venue_oid, venue_tid, venue_hash, closed_pnl) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)")
        .bind(p.position_id, f.side, f.px, f.sz, f.fee, reason, Math.floor(f.time / 1000), String(f.oid), f.tid ? String(f.tid) : null, f.hash || null, f.closedPnl)
        .run();
      if (f.fee) await this.ctx.ledger(p.position_id, "trade-fee", -f.fee, "USDC", `${reason}:${f.oid}`);
    }
  }

  /** Reference price for orders: the venue mid when there is a book, else the mark. */
  private refPx(a: AssetCtx): number {
    return a.midPx && a.midPx > 0 ? a.midPx : a.markPx;
  }

  // ------------------------------------------------------------------ main entry

  async step(cfg: RuntimeConfig, p: HlRow, xs: MarketSnapshot, vol: VolStatus | undefined): Promise<void> {
    const ex = cfg.manifest.execution;
    if (!ex) return this.ctx.decision(p.position_id, "execution-missing", {});
    const a = xs.assets[p.market];
    if (!a || p.units === null || p.units === undefined || !p.strike) return this.ctx.decision(p.position_id, "waiting-market", { market: p.market });
    const now = nowSec();
    const S = a.oraclePx;
    const stale = now - xs.ts > 30;
    const sigma = vol?.sigma ?? p.sigma_quote ?? 0.6;
    const tau = Math.max(0, p.expiry_ts - now) / SECONDS_PER_YEAR;
    const bs = blackScholes({ spot: S, strike: p.strike, tau, sigma, isCall: p.side === "call" });
    const st = this.state(p);

    if (p.state === "opening") return this.open(cfg, ex, p, st, a, S, bs.delta, stale);
    if (p.state === "closing") return this.close(cfg, ex, p, st, a, (p.close_reason as CloseReason) ?? "owner");

    // Active.
    const acc = await readAccount(ex, p.account as Address, false);
    const pos = acc.positions.find((x) => x.coin === p.market);
    const szi = pos?.szi ?? 0;
    if (Math.abs(szi - p.hedge) >= lot(a.szDecimals) / 2) {
      st.drift = (st.drift ?? 0) + 1;
      await this.ctx.decision(p.position_id, "reconcile", { db: p.hedge, venue: szi, drift: st.drift });
      if (st.drift >= 3) await pauseExecution(this.env, `hedge drift on ${p.position_id}: db ${p.hedge}, venue ${szi}`);
      p.hedge = szi;
    } else st.drift = 0;
    p.avg_px = pos?.entryPx ?? 0;
    const e0 = p.e0 ?? p.deposit;
    const equity = acc.perp;
    const unrealized = pos?.unrealizedPnl ?? 0;
    // Funding and any other venue adjustment: whatever equity holds beyond fees, realised and unrealised P&L.
    p.funding = equity - (e0 - p.fees + p.realized + unrealized);
    const loss = Math.max(0, e0 - equity);
    const bands: BandsConsumed = p.bands_json ? JSON.parse(p.bands_json) : { b70: false, b90: false };

    let reason: CloseReason | null = null;
    if (now >= p.expiry_ts) reason = "expiry";
    if (!reason && equity <= 0.01) reason = "liquidation";
    if (!reason && !stale) {
      const d = evaluateFloor({ loss, budget: p.budget, units: p.units, consumed: bands, unitPrice: bs.value, bandsPct: cfg.params.floorBandsPct });
      if (d.action === "close") reason = "floor";
      else if (d.action === "resize") {
        p.units = d.units;
        p.bands_json = JSON.stringify(d.consumed);
        await this.ctx.decision(p.position_id, "floor-band", { band: d.band, loss, budget: p.budget, units: d.units, unitPrice: bs.value });
      }
    }
    if (reason) {
      await this.latch(p, reason);
      return this.close(cfg, ex, p, st, a, reason);
    }
    if (!stale) {
      const size = rebalanceOrder({ units: p.units, delta: bs.delta, position: szi, pending: 0, bandPct: cfg.params.rebalanceBandPct, szDecimals: a.szDecimals });
      if (size !== 0 && Math.abs(size) * S >= ex.limits.minOrderUsd) {
        const r = await placeIoc(this.env, ex, p.position_id, a, size, this.refPx(a), ex.slippageBps.open, false);
        if (r.ok) {
          p.hedge = szi + r.filledSz;
          await this.recordFills(ex, p, r, "rebalance");
          await this.ctx.decision(p.position_id, "rebalance", { target: p.units * bs.delta, size, filled: r.filledSz, avgPx: r.avgPx, oid: r.oid, delta: bs.delta });
        } else await this.ctx.decision(p.position_id, "order-rejected", { reason: "rebalance", size, limitPx: r.limitPx, error: r.error });
      }
    }
    await this.persist(p, st, "active", { last_mark: a.markPx, last_oracle: S, last_delta: bs.delta, last_tick: now, last_equity: equity, venue_equity: equity, last_loss: loss });
  }

  // ------------------------------------------------------------------ opening

  private async open(cfg: RuntimeConfig, ex: ExecutionConfig, p: HlRow, st: HlState, a: AssetCtx, S: number, delta: number, stale: boolean) {
    const f = contractOf(cfg.manifest, "hlAccountFactory");
    const chainId = f.chainId;
    const acct = p.account as Address;
    const onchain = await this.chainState(chainId, acct);
    if (onchain === "Closing") {
      // The owner asked to close before the open finished: unwind whatever reached Hyperliquid, then settle.
      await this.latch(p, "owner");
      return this.close(cfg, ex, p, st, a, "owner");
    }
    if (onchain !== "Opening") return this.ctx.decision(p.position_id, "waiting-chain", { onchain });
    const stage = p.hl_stage ?? "fund";

    if (stage === "fund") {
      const deposit = (await publicClient(this.env, chainId).readContract({ address: acct, abi: hyperAccountAbi, functionName: "deposit" })) as bigint;
      if (st.newAccount === undefined) {
        // A new account pays Hyperliquid's activation fee out of its first deposit (unless activated with HYPE first).
        const role = (await infoClient(ex).userRole({ user: acct })) as { role: string };
        st.newAccount = role.role === "missing";
      }
      if (ex.activationHype > 0 && !st.activated) {
        st.activated = await this.ctx.write(chainId, acct, hyperAccountAbi as Abi, "activate", [], parseEther(String(ex.activationHype)));
        await this.ctx.decision(p.position_id, "tx", { fn: "activate", purpose: "activation", chainId, hash: st.activated, hype: ex.activationHype });
        await this.persist(p, st, "fund");
        return; // Hyperliquid applies the activation on its next block; fund on the next tick.
      }
      if (!st.fundTx) {
        st.fundTx = await this.ctx.write(chainId, acct, hyperAccountAbi as Abi, "fundCore", [deposit]);
        st.sentMicro = deposit.toString();
        await this.ctx.decision(p.position_id, "tx", { fn: "fundCore", chainId, hash: st.fundTx, usdc: Number(deposit) / 1e6 });
        await this.persist(p, st, "fund");
      }
      if (ex.fundingRecipient && !st.credited) {
        const acc = await readAccount(ex, acct);
        const sent = Number(st.sentMicro) / 1e6;
        if (acc.spotUsdc + acc.perp >= sent - DUST_USD) st.credited = true;
        else {
          const r = await creditFromFunding(this.env, ex, acct, BigInt(st.sentMicro ?? "0"));
          if (!r.ok) {
            st.waits = (st.waits ?? 0) + 1;
            await this.persist(p, st, "fund");
            await this.ctx.decision(p.position_id, "credit-retry", { attempts: st.waits, error: r.error });
            if (st.waits >= 10) return this.failOpen(cfg, ex, p, st, a, "the testnet funding account could not credit the account");
            return;
          }
          st.credited = true;
          await this.ctx.ledger(p.position_id, "core-credit", sent, "USDC", "testnet-funding");
          await this.ctx.decision(p.position_id, "core-credit", { usdc: sent, from: ex.fundingRecipient });
        }
      }
      st.waits = 0;
      await this.persist(p, st, "perp");
      return;
    }

    const acc = await readAccount(ex, acct);
    const sent = Number(st.sentMicro ?? 0) / 1e6;
    // What Hyperliquid credits: the deposit, less its activation fee when the deposit opened the account.
    const fee = st.newAccount && !ex.fundingRecipient && !st.activated ? (ex.activationUsd ?? 0) : 0;
    const expected = sent - fee;

    if (stage === "perp") {
      const credited = acc.perp >= expected * 0.999 || acc.spotUsdc >= expected - DUST_USD;
      if (credited && fee > 0 && !st.feeBooked) {
        st.feeBooked = true;
        await this.ctx.ledger(p.position_id, "activation-fee", -fee, "USDC", "hyperliquid");
        await this.ctx.decision(p.position_id, "activation-fee", { usdc: fee });
      }
      // Gas for returning USDC later, sent once the account exists so it never pays the activation fee itself.
      if (credited && ex.gasHype > 0 && !st.gas) {
        st.gas = await this.ctx.write(chainId, acct, hyperAccountAbi as Abi, "activate", [], parseEther(String(ex.gasHype)));
        await this.ctx.decision(p.position_id, "tx", { fn: "activate", purpose: "gas", chainId, hash: st.gas, hype: ex.gasHype });
        await this.persist(p, st, "perp");
      }
      if (acc.perp >= expected * 0.999) {
        await this.persist(p, st, "agent");
        return;
      }
      if (acc.spotUsdc >= expected - DUST_USD && (!st.toPerpAt || nowSec() - st.toPerpAt > 20)) {
        const ntl = BigInt(Math.floor(acc.spotUsdc * 1e6 + 1e-6));
        st.toPerpTx = await this.ctx.write(chainId, acct, hyperAccountAbi as Abi, "classTransfer", [ntl, true]);
        st.toPerpAt = nowSec();
        await this.ctx.decision(p.position_id, "tx", { fn: "classTransfer", toPerp: true, chainId, hash: st.toPerpTx, usdc: Number(ntl) / 1e6 });
        await this.persist(p, st, "perp");
        return;
      }
      st.waits = (st.waits ?? 0) + 1;
      await this.persist(p, st, "perp");
      await this.ctx.decision(p.position_id, "waiting-core-funds", { spot: acc.spotUsdc, perp: acc.perp, sent, expected, waits: st.waits });
      if (st.waits >= 60) return this.failOpen(cfg, ex, p, st, a, "the deposit did not arrive on Hyperliquid");
      return;
    }

    if (stage === "agent") {
      const agent = agentAccount(this.env, p.position_id).address;
      st.agent = agent;
      st.agentTx = await this.ctx.write(chainId, acct, hyperAccountAbi as Abi, "approveAgent", [agent]);
      await this.ctx.decision(p.position_id, "tx", { fn: "approveAgent", chainId, hash: st.agentTx, agent });
      st.levTries = 0;
      await this.persist(p, st, "lev");
      return;
    }

    if (stage === "lev") {
      const lev = Math.max(1, Math.min(ex.limits.leverage, a.maxLeverage));
      const r = await setLeverage(this.env, ex, p.position_id, a.index, lev);
      if (!r.ok) {
        st.levTries = (st.levTries ?? 0) + 1;
        await this.persist(p, st, "lev");
        await this.ctx.decision(p.position_id, "waiting-agent", { attempts: st.levTries, error: r.error });
        if (st.levTries >= 25) return this.failOpen(cfg, ex, p, st, a, "the API wallet approval never took effect");
        return;
      }
      await this.ctx.decision(p.position_id, "leverage", { leverage: lev, cross: true });
      await this.persist(p, st, "open");
      return;
    }

    // stage === "open"
    if (stale) return this.ctx.decision(p.position_id, "waiting-oracle", {});
    const e0 = acc.perp + acc.spotUsdc;
    const target = roundTowardZero(p.units * delta, a.szDecimals);
    let filled = 0;
    let r: OrderResult | null = null;
    if (Math.abs(target) * S >= ex.limits.minOrderUsd) {
      r = await placeIoc(this.env, ex, p.position_id, a, target, this.refPx(a), ex.slippageBps.open, false);
      if (!r.ok) {
        st.orderFails = (st.orderFails ?? 0) + 1;
        await this.persist(p, st, "open");
        await this.ctx.decision(p.position_id, "order-rejected", { reason: "open", size: target, limitPx: r.limitPx, error: r.error, attempts: st.orderFails });
        if (st.orderFails >= 5) return this.failOpen(cfg, ex, p, st, a, `the opening order kept failing: ${r.error}`);
        return;
      }
      filled = r.filledSz;
    } else {
      await this.ctx.decision(p.position_id, "hedge-below-minimum", { target, usd: Math.abs(target) * S, minimum: ex.limits.minOrderUsd });
    }
    const hash = await this.ctx.write(chainId, acct, hyperAccountAbi as Abi, "markOpened", [usdToMicro(e0)]);
    await this.ctx.decision(p.position_id, "tx", { fn: "markOpened", chainId, hash, e0 });
    const now = nowSec();
    p.e0 = e0;
    p.hedge = filled;
    p.state = "active";
    p.opened_at = now;
    p.last_funding_hour = Math.floor(now / 3_600);
    p.bands_json = JSON.stringify({ b70: false, b90: false });
    await this.ctx.ledger(p.position_id, "e0", e0);
    if (r) await this.recordFills(ex, p, r, "open");
    await this.persist(p, st, "active", { last_mark: a.markPx, last_oracle: S, last_delta: delta, last_tick: now, last_equity: e0 - p.fees, venue_equity: e0 - p.fees, last_loss: Math.max(0, p.fees) });
    await this.ctx.decision(p.position_id, "open", { e0, units: p.units, delta, hedge: filled, avgPx: r?.avgPx ?? null, oid: r?.oid ?? null, oracle: S, venue: `hyperliquid-${ex.network}` });
  }

  // ------------------------------------------------------------------ closing

  private async latch(p: HlRow, reason: CloseReason) {
    if (p.state === "closing" && p.close_reason) return;
    p.state = "closing";
    p.close_reason = reason;
    await this.ctx.save(p, { closing_at: nowSec() });
    await this.ctx.decision(p.position_id, "latch", { reason });
  }

  private async failOpen(cfg: RuntimeConfig, ex: ExecutionConfig, p: HlRow, st: HlState, a: AssetCtx, why: string) {
    st.failing = why;
    p.state = "closing";
    p.close_reason = "failed-open";
    await this.persist(p, st, "unwind", { closing_at: nowSec() });
    await this.ctx.decision(p.position_id, "fail-open-start", { why });
    return this.close(cfg, ex, p, st, a, "owner");
  }

  private async close(cfg: RuntimeConfig, ex: ExecutionConfig, p: HlRow, st: HlState, a: AssetCtx, reason: CloseReason) {
    const f = contractOf(cfg.manifest, "hlAccountFactory");
    const chainId = f.chainId;
    const acct = p.account as Address;
    let stage = p.hl_stage && ["unwind", "to-spot", "to-evm", "settle"].includes(p.hl_stage) ? p.hl_stage : "unwind";

    // Testnet: the deposit left HyperEVM but was never credited on Hyperliquid. The funding account sends it back.
    if (st.fundTx && ex.fundingRecipient && !st.credited && !st.refunded) {
      st.refunded = await refundFromFunding(this.env, ex, chainId, cfg, acct, BigInt(st.sentMicro ?? "0"));
      await this.ctx.decision(p.position_id, "tx", { fn: "refund", chainId, hash: st.refunded, usdc: Number(st.sentMicro) / 1e6 });
      stage = "settle";
    }
    if (!st.fundTx) stage = "settle";

    if (stage !== "settle") {
      const acc = await readAccount(ex, acct);
      const pos = acc.positions.find((x) => x.coin === p.market);
      if (stage === "unwind") {
        const szi = pos?.szi ?? 0;
        if (Math.abs(szi) >= lot(a.szDecimals) / 2) {
          const r = await placeIoc(this.env, ex, p.position_id, a, -szi, this.refPx(a), ex.slippageBps.close * (1 + Math.min(3, st.closeFails ?? 0)), true);
          if (r.ok) {
            p.hedge = szi + r.filledSz;
            await this.recordFills(ex, p, r, "close");
            await this.ctx.decision(p.position_id, "unwind", { size: -szi, filled: r.filledSz, avgPx: r.avgPx, oid: r.oid });
          } else {
            st.closeFails = (st.closeFails ?? 0) + 1;
            await this.ctx.decision(p.position_id, "order-rejected", { reason: "close", size: -szi, limitPx: r.limitPx, error: r.error, attempts: st.closeFails });
          }
          await this.persist(p, st, "unwind", { last_equity: acc.perp, venue_equity: acc.perp });
          return;
        }
        p.hedge = 0;
        stage = "to-spot";
      }
      if (stage === "to-spot") {
        if (acc.perp > DUST_USD) {
          if (!st.toSpotAt || nowSec() - st.toSpotAt > 20) {
            const ntl = BigInt(Math.floor(Math.min(acc.perp, acc.withdrawable) * 1e6 + 1e-6));
            if (ntl > 0n) {
              st.toSpotTx = await this.ctx.write(chainId, acct, hyperAccountAbi as Abi, "classTransfer", [ntl, false]);
              st.toSpotAt = nowSec();
              await this.ctx.decision(p.position_id, "tx", { fn: "classTransfer", toPerp: false, chainId, hash: st.toSpotTx, usdc: Number(ntl) / 1e6 });
            }
          }
          await this.persist(p, st, "to-spot", { last_equity: acc.perp + acc.spotUsdc, venue_equity: acc.perp + acc.spotUsdc });
          return;
        }
        stage = "to-evm";
      }
      if (stage === "to-evm") {
        // Exact spot balance from the precompile (8 decimals), rounded down to what HyperEVM's 6-decimal USDC can
        // receive: Hyperliquid silently drops a transfer that is not a whole multiple of 100 units.
        const [spotWei] = (await publicClient(this.env, chainId).readContract({ address: acct, abi: hyperAccountAbi, functionName: "coreBalances" })) as readonly [bigint, bigint];
        const sendable = spotWei - (spotWei % 100n);
        if (sendable > 0n) {
          if (!st.returnAt || nowSec() - st.returnAt > 30) {
            const wei = sendable;
            st.returnTx = await this.ctx.write(chainId, acct, hyperAccountAbi as Abi, "returnToEvm", [wei]);
            st.returnedWei = wei.toString();
            st.returnAt = nowSec();
            await this.ctx.decision(p.position_id, "tx", { fn: "returnToEvm", chainId, hash: st.returnTx, usdc: Number(wei) / 1e8 });
          }
          await this.persist(p, st, "to-evm", { last_equity: acc.spotUsdc, venue_equity: acc.spotUsdc });
          return;
        }
        stage = "settle";
      }
    }

    // Settle: everything must be back on HyperEVM.
    const client = publicClient(this.env, chainId);
    if (st.fundTx) {
      const [spotWei, perpMicro] = (await client.readContract({ address: acct, abi: hyperAccountAbi, functionName: "coreBalances" })) as readonly [bigint, bigint];
      if (spotWei > 100n || perpMicro > 1n) {
        await this.persist(p, st, perpMicro > 1n ? "to-spot" : "to-evm");
        return this.ctx.decision(p.position_id, "waiting-core-empty", { spotWei: spotWei.toString(), perpMicro: perpMicro.toString() });
      }
    }
    const usdc = contractOf(cfg.manifest, "usdcCircle");
    const bal = (await client.readContract({ address: usdc.address, abi: usdcAbi, functionName: "balanceOf", args: [acct] })) as bigint;
    if (st.returnedWei && st.returnAt && bal * 100n < (BigInt(st.returnedWei) * 999n) / 1000n && nowSec() - st.returnAt < 600) {
      await this.persist(p, st, "settle");
      return this.ctx.decision(p.position_id, "waiting-evm-credit", { balance: Number(bal) / 1e6, returned: Number(st.returnedWei) / 1e8 });
    }

    const onchain = await this.chainState(chainId, acct);
    const now = nowSec();
    if (st.settleNextAt && now < st.settleNextAt && onchain !== "Settled" && onchain !== "FailedOpen" && onchain !== "Withdrawn") return;
    try {
      return await this.finish(cfg, ex, p, st, reason, chainId, acct, onchain, bal, now);
    } catch (e) {
      // A settlement that keeps failing backs off instead of retrying every tick, and alerts after 10 minutes.
      st.settleFails = (st.settleFails ?? 0) + 1;
      st.settleNextAt = now + Math.min(60, 4 * st.settleFails);
      if (st.settleFails === 1 || st.settleFails % 10 === 0) await this.ctx.decision(p.position_id, "settle-retry", { attempts: st.settleFails, message: msg(e) });
      if (!st.settleAlerted && st.settleFails >= 20) {
        st.settleAlerted = true;
        await alert(this.env, `position ${p.position_id} could not settle after ${st.settleFails} attempts: ${msg(e)}`);
      }
      await this.persist(p, st, "settle");
    }
  }

  private async finish(cfg: RuntimeConfig, ex: ExecutionConfig, p: HlRow, st: HlState, reason: CloseReason, chainId: number, acct: Address, onchain: string, bal: bigint, now: number) {
    if (st.failing && onchain === "Opening") {
      const hash = await this.ctx.write(chainId, acct, hyperAccountAbi as Abi, "failOpen", []);
      await this.ctx.decision(p.position_id, "tx", { fn: "failOpen", chainId, hash });
      p.state = "failed-open";
      p.close_reason = "failed-open";
      await this.persist(p, st, "done", { settled_at: now, final_equity: Number(bal) / 1e6 });
      return this.ctx.decision(p.position_id, "failed-open", { why: st.failing, returned: Number(bal) / 1e6 });
    }
    if (onchain === "Settled" || onchain === "Withdrawn" || onchain === "FailedOpen") {
      p.state = onchain === "FailedOpen" ? "failed-open" : "settled";
      await this.persist(p, st, "done");
      return;
    }
    if (!p.opened_at) {
      // Closed before the first fill: confirm the open so the fee escrow settles the normal way.
      const h = await this.ctx.write(chainId, acct, hyperAccountAbi as Abi, "markOpened", [usdToMicro(p.deposit)]);
      await this.ctx.decision(p.position_id, "tx", { fn: "markOpened", chainId, hash: h });
      p.opened_at = now;
      p.e0 = p.e0 ?? p.deposit;
    }

    const e0 = p.e0 ?? p.deposit;
    const finalEquity = Number(bal) / 1e6;
    let closeReason: CloseReason = reason;
    if (finalEquity <= 0.01) closeReason = "liquidation";
    const feeMicro = usdToMicroCeil(p.engine_fee ?? 0);
    const acc = engineFeeAccrual({ prepaid: p.engine_fee ?? 0, termDays: p.term_days, openedAtSec: p.opened_at ?? now, nowSec: now });
    const accruedMicro = (feeMicro * BigInt(acc.hours)) / BigInt(acc.termHours);
    const stl = settle({ e0, budget: p.budget, finalEquity, closeReason });
    const settleHash = await this.ctx.write(chainId, acct, hyperAccountAbi as Abi, "settle", [REASON_CODE[closeReason] ?? 1, accruedMicro]);
    await this.ctx.decision(p.position_id, "tx", { fn: "settle", chainId, hash: settleHash });

    const accruedUsd = Number(accruedMicro) / 1e6;
    const refundUsd = Number(feeMicro - accruedMicro) / 1e6;
    await this.ctx.ledger(p.position_id, "engine-fee-accrued", -accruedUsd);
    if (refundUsd > 0) await this.ctx.ledger(p.position_id, "engine-fee-refund", refundUsd);
    p.state = "settled";
    p.close_reason = closeReason;
    await this.persist(p, st, "done", {
      final_equity: finalEquity,
      fee_accrued: accruedUsd,
      fee_refund: refundUsd,
      settled_at: now,
      last_equity: finalEquity,
      venue_equity: finalEquity,
      last_loss: stl.loss,
    });
    await this.ctx.decision(p.position_id, "settle", { reason: closeReason, finalEquity, loss: stl.loss, overrun: stl.overrun, feeAccrued: accruedUsd, feeRefund: refundUsd, settleHash, venue: `hyperliquid-${ex.network}` });
  }
}

// ------------------------------------------------------------------ shared helpers

/** Posts to the alert webhook when one is configured; always records the alert as a decision. */
export async function alert(env: Env, text: string) {
  await env.DB.prepare("INSERT INTO decisions (position_id, kind, detail_json, ts) VALUES (NULL, 'alert', ?, ?)").bind(JSON.stringify({ text }), nowSec()).run();
  if (env.ALERT_WEBHOOK_URL) await fetch(env.ALERT_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `STRIKE ${env.STRIKE_ENV}: ${text}` }) }).catch(() => undefined);
}

/** Stops new real-execution quotes; existing positions keep being managed. */
export async function pauseExecution(env: Env, why: string) {
  const raw = await env.CONFIG.get("flags");
  const flags = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  if (flags["execution.paused"] === true) return;
  flags["execution.paused"] = true;
  await env.CONFIG.put("flags", JSON.stringify(flags));
  await env.DB.prepare("INSERT INTO decisions (position_id, kind, detail_json, ts) VALUES (NULL, 'execution-paused', ?, ?)").bind(JSON.stringify({ why }), nowSec()).run();
  if (env.ALERT_WEBHOOK_URL) await fetch(env.ALERT_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `STRIKE ${env.STRIKE_ENV}: real execution paused. ${why}` }) }).catch(() => undefined);
}

function fundingWallet(env: Env, chainId: number) {
  return createWalletClient({ account: fundingAccount(env), chain: chainOf(chainId), transport: rpcTransport(env, chainId, 20_000) });
}

/** Testnet: sends USDC back from the funding account to a position account on HyperEVM. */
async function refundFromFunding(env: Env, ex: ExecutionConfig, chainId: number, cfg: RuntimeConfig, to: Address, micro: bigint): Promise<Hex> {
  if (!isTestnet(ex)) throw new Error("refunds from the funding account are testnet only");
  const usdc = contractOf(cfg.manifest, "usdcCircle");
  const w = fundingWallet(env, chainId);
  const hash = await w.writeContract({ address: usdc.address, abi: usdcAbi, functionName: "transfer", args: [to, micro], chain: chainOf(chainId), account: w.account! });
  const r = await publicClient(env, chainId).waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (r.status !== "success") throw new Error(`refund reverted in ${hash}`);
  return hash;
}

const CDW_ABI = [{ type: "function", name: "deposit", stateMutability: "nonpayable", inputs: [{ name: "amount", type: "uint256" }, { name: "destinationDex", type: "uint32" }], outputs: [] }] as const;

/**
 * Testnet: deposits the USDC that position accounts sent to the funding account back onto Hyperliquid, so the
 * funding account can keep crediting new accounts. Runs at most every 10 minutes from the engine alarm.
 */
export async function topUpFunding(env: Env, cfg: RuntimeConfig): Promise<Record<string, unknown> | null> {
  const ex = cfg.manifest.execution;
  if (!ex || !isTestnet(ex) || !ex.fundingRecipient || !env.FUNDING_PRIVATE_KEY || !hasContract(cfg.manifest, "usdcCircle")) return null;
  const usdc = contractOf(cfg.manifest, "usdcCircle");
  const client = publicClient(env, usdc.chainId);
  const me = fundingAccount(env).address;
  const bal = (await client.readContract({ address: usdc.address, abi: usdcAbi, functionName: "balanceOf", args: [me] })) as bigint;
  if (bal < 5_000_000n) return { skipped: "below 5 USDC", evmUsdc: Number(bal) / 1e6 };
  const w = fundingWallet(env, usdc.chainId);
  const approve = await w.writeContract({ address: usdc.address, abi: usdcAbi, functionName: "approve", args: [ex.coreDepositWallet, bal], chain: chainOf(usdc.chainId), account: w.account! });
  await client.waitForTransactionReceipt({ hash: approve, timeout: 60_000 });
  const dep = await w.writeContract({ address: ex.coreDepositWallet, abi: CDW_ABI, functionName: "deposit", args: [bal, 0xffffffff], chain: chainOf(usdc.chainId), account: w.account! });
  const r = await client.waitForTransactionReceipt({ hash: dep, timeout: 60_000 });
  const out = { deposited: Number(bal) / 1e6, approve, deposit: dep, status: r.status };
  await env.DB.prepare("INSERT INTO decisions (position_id, kind, detail_json, ts) VALUES (NULL, 'funding-top-up', ?, ?)").bind(JSON.stringify(out), nowSec()).run();
  return out;
}

export type { VenueAccount };
