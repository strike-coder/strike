import { DurableObject } from "cloudflare:workers";
import { encodeAbiParameters, keccak256, toBytes, type Abi, type Address, type Hex } from "viem";
import {
  blackScholes,
  engineFeeAccrual,
  evaluateFloor,
  rebalanceOrder,
  roundTowardZero,
  SECONDS_PER_YEAR,
  settle,
  tokensToWei,
  usdToMicro,
  usdToMicroCeil,
  type BandsConsumed,
  type CloseReason,
} from "@strike/core";
import { feeEscrowAbi, feeReservationAbi, simAccountAbi, stakingAbi, usdcAbi, burnAbi } from "@strike/chains/abis";
import type { Env } from "./env";
import { enabledMarkets, loadConfig, type RuntimeConfig } from "./config";
import { chainOf, contractOf, hasContract, operatorAccount, operatorWallet, publicClient } from "./lib/chain";
import { nowSec, redact } from "./lib/http";
import { getSnapshot, volatility, type VolStatus } from "./oracle";
import { fetchSnapshot, type MarketSnapshot } from "./lib/hl";
import { hyperAccountAbi, hyperFactoryAbi } from "@strike/chains/abis";
import { HlStepper, topUpFunding, type HlRow } from "./hlengine";

const REASON_CODE: Record<string, number> = { owner: 1, expiry: 2, floor: 3, "margin-stress": 4, liquidation: 5 };
const ACCOUNT_STATE = ["Created", "Opening", "Active", "Closing", "Settled", "Withdrawn", "FailedOpen"];

type Row = Record<string, unknown> & {
  position_id: string;
  account: string;
  owner: string;
  market: string;
  side: string;
  strike: number;
  term_days: number;
  expiry_ts: number;
  budget: number;
  deposit: number;
  engine_fee: number;
  fee_token: string;
  engine_fee_strike: number | null;
  reservation_nonce: string | null;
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
  chain_id: number;
  engine_mode: string;
  hl_stage: string | null;
  hl_json: string | null;
};

const HEARTBEAT_EVERY_SEC = 600;
const TOP_UP_EVERY_SEC = 600;

/**
 * SimEngine. Sim positions (`sim` mode, testnet only) and real-execution positions (engine_mode `hl`, driven by
 * HlStepper with real Hyperliquid orders) share one alarm loop and one operator key.
 *
 * Sim positions: Follows the whitepaper rules: 3 s floor checks, 5% rebalance band,
 * 70/90/97% floor bands, expiry close. Fills are simulated at the Hyperliquid mark plus a cost model
 * and every simulated record carries the SIMULATED flag; account opens and settlements are real
 * transactions on the reference contracts, sent by the testnet operator key. Single writer for the key.
 */
export class SimEngine extends DurableObject<Env> {
  private ticking = false;

  async poke(delayMs = 500): Promise<void> {
    const at = Date.now() + delayMs;
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > at) await this.ctx.storage.setAlarm(at);
  }

  /** Diagnostics from inside the engine: HyperCore precompile read as a call and as a gas estimate, per RPC. */
  async probe(account: Address, chainId: number): Promise<Record<string, unknown>> {
    const { createPublicClient, encodeFunctionData, http } = await import("viem");
    const { publicRpcUrl, rpcUrl } = await import("./lib/chain");
    const op = operatorAccount(this.env).address;
    const urls: Record<string, string> = { public: publicRpcUrl(chainId) };
    if (this.env.GOLDSKY_API_KEY) urls.goldsky = rpcUrl(this.env, chainId);
    const data = encodeFunctionData({ abi: hyperAccountAbi, functionName: "coreBalances" });
    const out: Record<string, unknown> = {};
    for (const [name, url] of Object.entries(urls)) {
      const client = createPublicClient({ chain: chainOf(chainId), transport: http(url, { timeout: 12_000, retryCount: 0 }) });
      const r: Record<string, unknown> = {};
      for (const [label, fn] of [
        ["call", () => client.request({ method: "eth_call", params: [{ to: account, data }, "latest"] })],
        ["estimate", () => client.request({ method: "eth_estimateGas", params: [{ from: op, to: account, data }] })],
      ] as const) {
        try {
          r[label] = await fn();
        } catch (e) {
          r[label] = { error: redact(e instanceof Error ? e.message : String(e)).slice(0, 300) };
        }
      }
      out[name] = r;
    }
    let where: unknown = null;
    try {
      where = await (await fetch("https://www.cloudflare.com/cdn-cgi/trace")).text();
    } catch {
      where = null;
    }
    return { from: "engine", results: out, trace: typeof where === "string" ? where.split("\n").filter((l) => /^(colo|loc)=/.test(l)) : null };
  }

  async status() {
    return {
      lastTick: (await this.ctx.storage.get<number>("lastTick")) ?? null,
      lastError: (await this.ctx.storage.get<{ at: number; message: string }>("lastError")) ?? null,
      nextAlarm: await this.ctx.storage.getAlarm(),
      live: (await this.ctx.storage.get<number>("live")) ?? 0,
      lastBatch: (await this.ctx.storage.get<unknown>("lastBatch")) ?? null,
    };
  }

  override async alarm() {
    let live = 0;
    let cadence = 3_000;
    try {
      const cfg = await loadConfig(this.env);
      cadence = Math.max(1, cfg.params.floorCheckSeconds) * 1_000;
      live = await this.tick(cfg);
      await this.housekeeping(cfg);
      await this.ctx.storage.put("lastTick", nowSec());
      await this.ctx.storage.put("live", live);
    } catch (e) {
      await this.ctx.storage.put("lastError", { at: nowSec(), message: redact(e instanceof Error ? e.message : String(e)) });
    }
    await this.ctx.storage.setAlarm(Date.now() + (live > 0 ? cadence : 60_000));
  }

  /** Factory heartbeat (keeps owner escape hatches shut while the engine runs) and the testnet funding top-up. */
  private async housekeeping(cfg: RuntimeConfig) {
    if (this.env.ENGINE_MODE === "off" || !hasContract(cfg.manifest, "hlAccountFactory") || !cfg.manifest.execution) return;
    const now = nowSec();
    const lastHb = (await this.ctx.storage.get<number>("lastHeartbeat")) ?? 0;
    if (now - lastHb >= HEARTBEAT_EVERY_SEC) {
      const f = contractOf(cfg.manifest, "hlAccountFactory");
      try {
        const hash = await this.write(f.chainId, f.address, hyperFactoryAbi as Abi, "heartbeat", []);
        await this.ctx.storage.put("lastHeartbeat", now);
        await this.ctx.storage.put("lastHeartbeatTx", hash);
      } catch (e) {
        await this.decision(null, "heartbeat-failed", { message: e instanceof Error ? e.message.slice(0, 200) : String(e) });
        await this.ctx.storage.put("lastHeartbeat", now - HEARTBEAT_EVERY_SEC + 60);
      }
    }
    const lastTop = (await this.ctx.storage.get<number>("lastTopUp")) ?? 0;
    if (now - lastTop >= TOP_UP_EVERY_SEC) {
      await this.ctx.storage.put("lastTopUp", now);
      try {
        const r = await topUpFunding(this.env, cfg);
        if (r) await this.ctx.storage.put("lastTopUpResult", r);
      } catch (e) {
        await this.decision(null, "funding-top-up-failed", { message: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      }
    }
  }

  private hlStepper() {
    return new HlStepper({
      env: this.env,
      write: (chainId, address, abi, fn, args, value) => this.write(chainId, address, abi, fn, args, value),
      decision: (pid, kind, detail) => this.decision(pid, kind, detail),
      ledger: (pid, kind, amount, asset, ref) => this.ledger(pid, kind, amount, asset, ref ?? null),
      save: (p, extra) => this.save(p as unknown as Row, extra),
    });
  }

  private async tick(cfg: RuntimeConfig): Promise<number> {
    if (this.env.ENGINE_MODE === "off" || this.ticking) return 0;
    this.ticking = true;
    try {
      const all = ((await this.env.DB.prepare("SELECT * FROM positions WHERE engine_mode IN ('sim','hl') AND state IN ('opening','active','closing') ORDER BY created_at").all()).results ?? []) as Row[];
      // Sim positions only ever run on the testnet worker; real positions need the execution settings.
      const rows = all.filter((r) => r.engine_mode === "sim" && this.env.ENGINE_MODE === "sim");
      const real = all.filter((r) => r.engine_mode === "hl" && cfg.manifest.execution);
      if (real.length) {
        const ex = cfg.manifest.execution!;
        const xs = ex.api === this.env.HL_API ? await getSnapshot(this.env, []) : await fetchSnapshot(ex.api, []);
        const vols: Record<string, VolStatus> = {};
        for (const s of new Set(real.map((r) => r.market))) vols[s] = await volatility(this.env, s);
        const stepper = this.hlStepper();
        for (const p of real) {
          try {
            await stepper.step(cfg, p as unknown as HlRow, xs, vols[p.market]);
          } catch (e) {
            await this.decision(p.position_id, "error", { message: e instanceof Error ? e.message : String(e), venue: "hyperliquid" });
          }
        }
      }
      if (this.env.ENGINE_MODE === "sim") await this.sweepReservations(cfg).catch(() => undefined);
      if (!rows.length) return real.length;
      const symbols = [...new Set([...enabledMarkets(cfg).map((m) => m.symbol), ...rows.map((r) => r.market).filter(Boolean)])];
      const snap = await getSnapshot(this.env, symbols);
      const vols: Record<string, VolStatus> = {};
      for (const s of new Set(rows.map((r) => r.market))) vols[s] = await volatility(this.env, s);
      for (const p of rows) {
        try {
          await this.step(cfg, p, snap, vols[p.market]);
        } catch (e) {
          await this.decision(p.position_id, "error", { message: e instanceof Error ? e.message : String(e) });
        }
      }
      return rows.length + real.length;
    } finally {
      this.ticking = false;
    }
  }

  // ------------------------------------------------------------------ chain writes (operator key)

  /** HyperEVM calls whose execution reads HyperCore precompiles: sent with a fixed gas limit instead of an estimate. */
  private static readonly FIXED_GAS: Record<string, bigint> = { settle: 600_000n, failOpen: 600_000n, emergencySettle: 600_000n };

  private async write(chainId: number, address: Address, abi: Abi, functionName: string, args: unknown[], value?: bigint): Promise<Hex> {
    const wallet = operatorWallet(this.env, chainId);
    // Estimating these from the Worker has reverted on HyperEVM mainnet (the estimating node failed the precompile
    // read) while the same call succeeds on chain; a fixed limit skips the estimate and the contract still checks
    // that nothing is left on Hyperliquid when it executes.
    const gas = (chainId === 998 || chainId === 999) && functionName in SimEngine.FIXED_GAS && abi === (hyperAccountAbi as Abi) ? SimEngine.FIXED_GAS[functionName] : undefined;
    const hash = await wallet.writeContract({ address, abi, functionName, args, chain: chainOf(chainId), account: wallet.account!, ...(value ? { value } : {}), ...(gas ? { gas } : {}) } as never);
    const rcpt = await publicClient(this.env, chainId).waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (rcpt.status !== "success") throw new Error(`${functionName} reverted in ${hash}`);
    return hash;
  }

  private async accountState(chainId: number, account: Address): Promise<string> {
    const s = await publicClient(this.env, chainId).readContract({ address: account, abi: simAccountAbi, functionName: "state" });
    return ACCOUNT_STATE[Number(s)] ?? "Unknown";
  }

  // ------------------------------------------------------------------ records

  private async decision(positionId: string | null, kind: string, detail: unknown) {
    await this.env.DB.prepare("INSERT INTO decisions (position_id, kind, detail_json, ts) VALUES (?, ?, ?, ?)").bind(positionId, kind, redact(JSON.stringify(detail)), nowSec()).run();
  }

  private async ledger(positionId: string, kind: string, amount: number, asset = "USDC", ref: string | null = null) {
    await this.env.DB.prepare("INSERT INTO ledger_entries (position_id, kind, amount, asset, ref, ts) VALUES (?, ?, ?, ?, ?, ?)").bind(positionId, kind, amount, asset, ref, nowSec()).run();
  }

  /** Simulated fill at mark ± slippage with taker fee; updates average price and realised P&L. */
  private async fill(cfg: RuntimeConfig, p: Row, size: number, mark: number, reason: string) {
    if (size === 0) return;
    const px = mark * (1 + (Math.sign(size) * cfg.params.sim.slippageBps) / 10_000);
    const fee = (Math.abs(size) * px * cfg.params.sim.takerFeeBps) / 10_000;
    const h = p.hedge;
    if (h === 0 || Math.sign(h) === Math.sign(size)) {
      p.avg_px = (h * p.avg_px + size * px) / (h + size);
      p.hedge = h + size;
    } else if (Math.abs(size) <= Math.abs(h)) {
      p.realized += (px - p.avg_px) * -size;
      p.hedge = h + size;
      if (Math.abs(p.hedge) < 1e-12) {
        p.hedge = 0;
        p.avg_px = 0;
      }
    } else {
      p.realized += (px - p.avg_px) * h;
      p.hedge = h + size;
      p.avg_px = px;
    }
    p.fees += fee;
    await this.env.DB.prepare("INSERT INTO fills (position_id, side, px, sz, fee, reason, simulated, ts) VALUES (?, ?, ?, ?, ?, ?, 1, ?)").bind(p.position_id, size > 0 ? "buy" : "sell", px, Math.abs(size), fee, reason, nowSec()).run();
    await this.ledger(p.position_id, "trade-fee", -fee, "USDC", reason);
  }

  private async save(p: Row, extra: Record<string, unknown> = {}) {
    const fields: Record<string, unknown> = {
      units: p.units,
      hedge: p.hedge,
      avg_px: p.avg_px,
      realized: p.realized,
      fees: p.fees,
      funding: p.funding,
      bands_json: p.bands_json,
      state: p.state,
      close_reason: p.close_reason,
      e0: p.e0,
      opened_at: p.opened_at,
      last_funding_hour: p.last_funding_hour,
      open_attempts: p.open_attempts,
      updated_at: nowSec(),
      ...extra,
    };
    const keys = Object.keys(fields);
    await this.env.DB.prepare(`UPDATE positions SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE position_id = ?`).bind(...keys.map((k) => fields[k] as never), p.position_id).run();
  }

  // ------------------------------------------------------------------ the step

  private async step(cfg: RuntimeConfig, p: Row, snap: MarketSnapshot & { stale: boolean }, vol: VolStatus | undefined) {
    const now = nowSec();
    const a = snap.assets[p.market];
    if (!a || p.units === null || p.units === undefined || !p.strike) return;
    const stale = snap.stale || now - snap.ts > 30;
    const f = contractOf(cfg.manifest, "accountFactory");
    const S = a.oraclePx;
    const mark = a.markPx;
    const sigma = vol?.sigma ?? p.sigma_quote ?? 0.6;
    const isCall = p.side === "call";
    const tau = Math.max(0, p.expiry_ts - now) / SECONDS_PER_YEAR;
    const bs = blackScholes({ spot: S, strike: p.strike, tau, sigma, isCall });
    const bands: BandsConsumed = p.bands_json ? JSON.parse(p.bands_json) : { b70: false, b90: false };

    if (p.state === "opening") {
      if (stale) return this.decision(p.position_id, "waiting-oracle", { age: now - snap.ts });
      if (p.fee_token === "STRIKE" && p.reservation_nonce && hasContract(cfg.manifest, "feeReservation")) {
        const r = contractOf(cfg.manifest, "feeReservation");
        const res = (await publicClient(this.env, r.chainId).readContract({ address: r.address, abi: feeReservationAbi, functionName: "reservations", args: [p.reservation_nonce as Hex] })) as readonly unknown[];
        const status = Number(res[5]);
        if (status !== 1) {
          p.open_attempts += 1;
          if (p.open_attempts >= 40) return this.failOpen(cfg, p, "STRIKE reservation not found on Elysium");
          await this.save(p);
          return this.decision(p.position_id, "waiting-reservation", { attempts: p.open_attempts });
        }
      }
      const onchain = await this.accountState(f.chainId, p.account as Address);
      if (onchain === "Closing") {
        // The owner asked to close before the first fill: settle without opening exposure.
        return this.close(cfg, p, "owner", mark, S, 0, f.chainId);
      }
      if (onchain === "Opening") {
        try {
          const hash = await this.write(f.chainId, p.account as Address, simAccountAbi as Abi, "markOpened", [usdToMicro(p.deposit)]);
          await this.decision(p.position_id, "tx", { fn: "markOpened", chainId: f.chainId, hash });
        } catch (e) {
          p.open_attempts += 1;
          await this.save(p);
          await this.decision(p.position_id, "open-retry", { attempts: p.open_attempts, message: e instanceof Error ? e.message.slice(0, 200) : String(e) });
          if (p.open_attempts >= 5) return this.failOpen(cfg, p, "markOpened kept failing");
          return;
        }
      }
      const e0 = p.deposit;
      const openingFee = (p.units * S * cfg.params.openingFeeBps) / 10_000;
      p.e0 = e0;
      p.fees += openingFee;
      await this.ledger(p.position_id, "e0", e0);
      await this.ledger(p.position_id, "opening-fee", -openingFee);
      const target = roundTowardZero(p.units * bs.delta, a.szDecimals);
      await this.fill(cfg, p, target, mark, "open");
      p.state = p.state === "opening" ? "active" : p.state;
      p.opened_at = now;
      p.last_funding_hour = Math.floor(now / 3_600);
      p.bands_json = JSON.stringify({ b70: false, b90: false });
      await this.save(p, { last_mark: mark, last_oracle: S, last_delta: bs.delta, last_tick: now, last_equity: e0 - p.fees, last_loss: Math.max(0, p.fees) });
      return this.decision(p.position_id, "open", { e0, units: p.units, delta: bs.delta, hedge: p.hedge, oracle: S, mark, sigma, simulated: true });
    }

    // Active or Closing.
    const hour = Math.floor(now / 3_600);
    if (p.last_funding_hour && hour > p.last_funding_hour && p.hedge !== 0) {
      const pay = -p.hedge * S * a.funding * (hour - p.last_funding_hour);
      p.funding += pay;
      p.last_funding_hour = hour;
      await this.ledger(p.position_id, "funding", pay);
    } else if (!p.last_funding_hour) p.last_funding_hour = hour;

    const e0 = p.e0 ?? p.deposit;
    const unrealized = p.hedge * (S - p.avg_px);
    const equity = e0 - p.fees + p.realized + p.funding + unrealized;
    const loss = Math.max(0, e0 - equity);

    let reason: CloseReason | null = p.state === "closing" ? ((p.close_reason as CloseReason) ?? "owner") : null;
    if (!reason && now >= p.expiry_ts) reason = "expiry";
    if (!reason && equity <= 0) reason = "liquidation";
    if (!reason && !stale) {
      const d = evaluateFloor({ loss, budget: p.budget, units: p.units, consumed: bands, unitPrice: bs.value, bandsPct: cfg.params.floorBandsPct });
      if (d.action === "close") reason = "floor";
      else if (d.action === "resize") {
        p.units = d.units;
        p.bands_json = JSON.stringify(d.consumed);
        await this.decision(p.position_id, "floor-band", { band: d.band, loss, budget: p.budget, units: d.units, unitPrice: bs.value });
      }
    }

    if (reason) {
      if (stale && now - snap.ts > 300) return this.decision(p.position_id, "close-waiting-price", { reason });
      return this.close(cfg, p, reason, mark, S, a.szDecimals, f.chainId);
    }
    if (!stale) {
      const size = rebalanceOrder({ units: p.units, delta: bs.delta, position: p.hedge, pending: 0, bandPct: cfg.params.rebalanceBandPct, szDecimals: a.szDecimals });
      if (size !== 0) {
        await this.fill(cfg, p, size, mark, "rebalance");
        await this.decision(p.position_id, "rebalance", { target: p.units * bs.delta, size, delta: bs.delta, simulated: true });
      }
    }
    const eq2 = e0 - p.fees + p.realized + p.funding + p.hedge * (S - p.avg_px);
    await this.save(p, { last_mark: mark, last_oracle: S, last_delta: bs.delta, last_tick: now, last_equity: eq2, last_loss: Math.max(0, e0 - eq2) });
  }

  private async close(cfg: RuntimeConfig, p: Row, reason: CloseReason, mark: number, S: number, szDecimals: number, chainId: number) {
    const now = nowSec();
    if (p.state !== "closing" || !p.close_reason) {
      p.state = "closing";
      p.close_reason = reason;
      await this.save(p, { closing_at: now });
      await this.decision(p.position_id, "latch", { reason });
    }
    if (p.hedge !== 0) {
      await this.fill(cfg, p, -p.hedge, mark, "close");
      await this.save(p);
    }
    const e0 = p.e0 ?? p.deposit;
    const raw = e0 - p.fees + p.realized + p.funding;
    let closeReason: CloseReason = reason;
    if (raw <= 0) closeReason = "liquidation";
    const finalEquity = Math.max(0, raw);
    const depositMicro = usdToMicroCeil(p.deposit);
    const finalMicro = BigInt(Math.floor(finalEquity * 1e6));
    const feeMicro = usdToMicroCeil(p.engine_fee ?? 0);
    const acc = engineFeeAccrual({ prepaid: p.engine_fee ?? 0, termDays: p.term_days, openedAtSec: p.opened_at ?? now, nowSec: now });
    const accruedMicro = p.fee_token === "STRIKE" ? 0n : (feeMicro * BigInt(acc.hours)) / BigInt(acc.termHours);
    const st = settle({ e0, budget: p.budget, finalEquity, closeReason });

    let onchain = await this.accountState(chainId, p.account as Address);
    if (!p.opened_at && (onchain === "Opening" || onchain === "Closing")) {
      // Close requested before the first fill: confirm the open first so the escrowed fee settles cleanly.
      try {
        const h = await this.write(chainId, p.account as Address, simAccountAbi as Abi, "markOpened", [usdToMicro(p.deposit)]);
        await this.decision(p.position_id, "tx", { fn: "markOpened", chainId, hash: h });
      } catch (e) {
        // Settling from Closing needs no open confirmation; anything else waits for the chain.
        if (onchain !== "Closing") throw e;
        await this.decision(p.position_id, "settle-from-closing", { message: e instanceof Error ? e.message.slice(0, 160) : String(e) });
      }
      p.opened_at = p.opened_at ?? now;
      p.e0 = p.e0 ?? p.deposit;
      await this.save(p);
      onchain = await this.accountState(chainId, p.account as Address);
    }
    let settleHash: Hex | null = null;
    if (onchain === "Active" || onchain === "Closing") {
      settleHash = await this.write(chainId, p.account as Address, simAccountAbi as Abi, "settle", [finalMicro - depositMicro, REASON_CODE[closeReason] ?? 1, accruedMicro]);
      await this.decision(p.position_id, "tx", { fn: "settle", chainId, hash: settleHash });
    } else if (onchain !== "Settled" && onchain !== "Withdrawn") {
      await this.decision(p.position_id, "close-waiting-chain", { onchain });
      return;
    }

    let strikeUsed: number | null = null;
    if (p.fee_token === "STRIKE" && p.reservation_nonce && hasContract(cfg.manifest, "feeReservation") && p.engine_fee_strike) {
      const r = contractOf(cfg.manifest, "feeReservation");
      const reserved = tokensToWei(p.engine_fee_strike);
      const used = (reserved * BigInt(acc.hours)) / BigInt(acc.termHours);
      strikeUsed = Number(used) / 1e18;
      try {
        const h = await this.write(r.chainId, r.address, feeReservationAbi as Abi, "consume", [p.reservation_nonce as Hex, used]);
        await this.env.DB.prepare("UPDATE positions SET reservation_status = 'consumed', strike_used = ? WHERE position_id = ?").bind(strikeUsed, p.position_id).run();
        await this.decision(p.position_id, "tx", { fn: "consume", chainId: r.chainId, hash: h, used: strikeUsed });
      } catch (e) {
        await this.env.DB.prepare("UPDATE positions SET reservation_status = 'consume-pending', strike_used = ? WHERE position_id = ?").bind(strikeUsed, p.position_id).run();
        await this.decision(p.position_id, "reservation-retry", { message: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      }
    }

    const accruedUsd = Number(accruedMicro) / 1e6;
    const refundUsd = p.fee_token === "STRIKE" ? 0 : Number(feeMicro - accruedMicro) / 1e6;
    await this.ledger(p.position_id, "engine-fee-accrued", -accruedUsd);
    if (refundUsd > 0) await this.ledger(p.position_id, "engine-fee-refund", refundUsd);
    p.state = "settled";
    p.close_reason = closeReason;
    await this.save(p, {
      final_equity: finalEquity,
      fee_accrued: p.fee_token === "STRIKE" ? strikeUsed : accruedUsd,
      fee_refund: refundUsd,
      settled_at: now,
      last_mark: mark,
      last_oracle: S,
      last_equity: finalEquity,
      last_loss: st.loss,
    });
    await this.decision(p.position_id, "settle", { reason: closeReason, finalEquity, loss: st.loss, overrun: st.overrun, feeAccrued: accruedUsd, feeRefund: refundUsd, settleHash, simulated: true });
    void szDecimals;
  }

  private async failOpen(cfg: RuntimeConfig, p: Row, why: string) {
    const f = contractOf(cfg.manifest, "accountFactory");
    const onchain = await this.accountState(f.chainId, p.account as Address);
    if (onchain === "Closing") {
      // The owner asked to close meanwhile: settle from Closing instead of failing the open.
      const snap = await getSnapshot(this.env, [p.market]).catch(() => null);
      const a = snap?.assets[p.market];
      return this.close(cfg, p, "owner", a?.markPx ?? 0, a?.oraclePx ?? 0, 0, f.chainId);
    }
    if (onchain !== "Opening") {
      await this.decision(p.position_id, "fail-open-skipped", { why, onchain });
      return;
    }
    {
      const h = await this.write(f.chainId, p.account as Address, simAccountAbi as Abi, "failOpen", []);
      await this.decision(p.position_id, "tx", { fn: "failOpen", chainId: f.chainId, hash: h });
    }
    if (p.fee_token === "STRIKE" && p.reservation_nonce && hasContract(cfg.manifest, "feeReservation")) {
      const r = contractOf(cfg.manifest, "feeReservation");
      try {
        const res = (await publicClient(this.env, r.chainId).readContract({ address: r.address, abi: feeReservationAbi, functionName: "reservations", args: [p.reservation_nonce as Hex] })) as readonly unknown[];
        if (Number(res[5]) === 1) {
          const h = await this.write(r.chainId, r.address, feeReservationAbi as Abi, "release", [p.reservation_nonce as Hex]);
          await this.decision(p.position_id, "tx", { fn: "release", chainId: r.chainId, hash: h });
          await this.env.DB.prepare("UPDATE positions SET reservation_status = 'released' WHERE position_id = ?").bind(p.position_id).run();
        }
      } catch (e) {
        await this.env.DB.prepare("UPDATE positions SET reservation_status = 'release-pending' WHERE position_id = ?").bind(p.position_id).run();
        await this.decision(p.position_id, "reservation-retry", { message: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      }
    }
    p.state = "failed-open";
    p.close_reason = "failed-open";
    await this.save(p, { settled_at: nowSec() });
    await this.decision(p.position_id, "failed-open", { why });
  }

  /** Retries STRIKE reservation consumes and releases that failed at settlement. */
  private async sweepReservations(cfg: RuntimeConfig) {
    if (!hasContract(cfg.manifest, "feeReservation")) return;
    const r = contractOf(cfg.manifest, "feeReservation");
    const rows = (await this.env.DB.prepare("SELECT position_id, reservation_nonce, reservation_status, strike_used FROM positions WHERE reservation_status IN ('consume-pending','release-pending') LIMIT 5").all<{ position_id: string; reservation_nonce: string; reservation_status: string; strike_used: number | null }>()).results ?? [];
    for (const row of rows) {
      try {
        const res = (await publicClient(this.env, r.chainId).readContract({ address: r.address, abi: feeReservationAbi, functionName: "reservations", args: [row.reservation_nonce as Hex] })) as readonly unknown[];
        const status = Number(res[5]);
        if (status === 1) {
          const consume = row.reservation_status === "consume-pending";
          const args = consume ? [row.reservation_nonce as Hex, tokensToWei(row.strike_used ?? 0)] : [row.reservation_nonce as Hex];
          const h = await this.write(r.chainId, r.address, feeReservationAbi as Abi, consume ? "consume" : "release", args);
          await this.decision(row.position_id, "tx", { fn: consume ? "consume" : "release", chainId: r.chainId, hash: h, retry: true });
        }
        const done = status === 1 ? (row.reservation_status === "consume-pending" ? "consumed" : "released") : status === 2 ? "consumed" : status === 3 ? "released" : "none";
        await this.env.DB.prepare("UPDATE positions SET reservation_status = ? WHERE position_id = ?").bind(done, row.position_id).run();
      } catch (e) {
        await this.decision(row.position_id, "reservation-retry", { message: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      }
    }
  }

  // ------------------------------------------------------------------ admin and daily jobs

  /** Admin rescue: puts a position whose account is still Closing on chain back into the close path. */
  async requeue(positionId: string, actor: string): Promise<{ ok: boolean; onchain: string; state: string }> {
    const cfg = await loadConfig(this.env);
    const row = await this.env.DB.prepare("SELECT state, account, chain_id, engine_mode FROM positions WHERE position_id = ?").bind(positionId).first<{ state: string; account: string; chain_id: number; engine_mode: string }>();
    if (!row) throw new Error("unknown position");
    void cfg;
    const onchain = await this.accountState(Number(row.chain_id), row.account as Address);
    if (onchain !== "Closing" || ["settled", "withdrawn"].includes(row.state)) return { ok: false, onchain, state: row.state };
    await this.env.DB.prepare("UPDATE positions SET state = 'closing', close_reason = CASE WHEN close_reason IS NULL OR close_reason = 'failed-open' THEN 'owner' ELSE close_reason END, updated_at = ? WHERE position_id = ?").bind(nowSec(), positionId).run();
    await this.decision(positionId, "requeue", { actor, from: row.state, onchain });
    await this.poke(100);
    return { ok: true, onchain, state: "closing" };
  }

  async closeAll(actor: string): Promise<number> {
    const r = await this.env.DB.prepare("UPDATE positions SET state = 'closing', close_reason = 'margin-stress', closing_at = ?, updated_at = ? WHERE engine_mode IN ('sim','hl') AND state IN ('active')").bind(nowSec(), nowSec()).run();
    await this.decision(null, "close-all", { actor, positions: r.meta.changes });
    await this.poke(100);
    return r.meta.changes ?? 0;
  }

  /** Daily engine-fee batch: HyperEVM escrow → (simulated bridge) → 20% staker USDC, 80% buy-and-burn. */
  async feeBatch(): Promise<Record<string, unknown>> {
    const cfg = await loadConfig(this.env);
    if (this.env.ENGINE_MODE !== "sim") return { skipped: "engine mode" };
    for (const k of ["feeEscrow", "usdcElysium", "staking", "burn"] as const) if (!hasContract(cfg.manifest, k)) return { skipped: `missing ${k}` };
    const esc = contractOf(cfg.manifest, "feeEscrow");
    const client = publicClient(this.env, esc.chainId);
    const [accrued, batched] = await Promise.all([
      client.readContract({ address: esc.address, abi: feeEscrowAbi, functionName: "accruedTotal" }),
      client.readContract({ address: esc.address, abi: feeEscrowAbi, functionName: "batchedTotal" }),
    ]);
    const amount = accrued - batched;
    const day = new Date().toISOString().slice(0, 10);
    if (amount <= 0n) {
      const out = { day, amount: "0", skipped: "nothing accrued" };
      await this.ctx.storage.put("lastBatch", out);
      return out;
    }
    const batchId = keccak256(toBytes(`strike-fee-batch:${day}:${Date.now()}`));
    const txs: Record<string, Hex> = {};
    txs.batch = await this.write(esc.chainId, esc.address, feeEscrowAbi as Abi, "batch", [batchId]);
    const usdcE = contractOf(cfg.manifest, "usdcElysium");
    const operator = operatorAccount(this.env).address;
    txs.bridgeMint = await this.write(usdcE.chainId, usdcE.address, usdcAbi as Abi, "mint", [operator, amount]);
    const stakerShare = (amount * 2_000n) / 10_000n;
    const burnShare = amount - stakerShare;
    const staking = contractOf(cfg.manifest, "staking");
    const burn = contractOf(cfg.manifest, "burn");
    const totalStaked = await publicClient(this.env, staking.chainId).readContract({ address: staking.address, abi: stakingAbi, functionName: "totalStaked" });
    if (stakerShare > 0n && totalStaked > 0n) {
      txs.approveStaking = await this.write(usdcE.chainId, usdcE.address, usdcAbi as Abi, "approve", [staking.address, stakerShare]);
      txs.notifyRewards = await this.write(staking.chainId, staking.address, stakingAbi as Abi, "notifyRewards", [0, stakerShare, 86_400n]);
    }
    txs.approveBurn = await this.write(usdcE.chainId, usdcE.address, usdcAbi as Abi, "approve", [burn.address, burnShare]);
    txs.receiveBatch = await this.write(burn.chainId, burn.address, burnAbi as Abi, "receiveBatch", [batchId, burnShare]);
    const messageId = keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "bytes32" }], [BigInt(esc.chainId), esc.address, batchId]));
    await this.env.DB.prepare("INSERT OR REPLACE INTO fee_batches (batch_id, period, usdc_total, burn_share, staker_share, message_id, status, tx_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(batchId, day, Number(amount) / 1e6, Number(burnShare) / 1e6, totalStaked > 0n ? Number(stakerShare) / 1e6 : 0, messageId, "simulated-bridge", JSON.stringify(txs), nowSec())
      .run();
    const out = { day, batchId, amount: (Number(amount) / 1e6).toFixed(6), txs };
    await this.ctx.storage.put("lastBatch", out);
    await this.decision(null, "fee-batch", out);
    return out;
  }

  /** Daily tier snapshot "sent" to HyperEVM (simulated message: recorded on Elysium and in D1). */
  async tierSnapshot(): Promise<Record<string, unknown>> {
    const cfg = await loadConfig(this.env);
    if (!hasContract(cfg.manifest, "staking")) return { skipped: "no staking" };
    const s = contractOf(cfg.manifest, "staking");
    const users = ((await this.env.DB.prepare("SELECT DISTINCT user FROM chain_events WHERE contract = 'staking' AND event = 'Staked' AND user IS NOT NULL").all<{ user: string }>()).results ?? []).map((r) => r.user as Address);
    const client = publicClient(this.env, s.chainId);
    const tiers: Array<[string, number]> = [];
    for (const u of users) tiers.push([u, Number(await client.readContract({ address: s.address, abi: stakingAbi, functionName: "tierOf", args: [u] }))]);
    const epoch = Math.floor(nowSec() / 86_400);
    const hash = keccak256(toBytes(JSON.stringify(tiers)));
    const tx = await this.write(s.chainId, s.address, stakingAbi as Abi, "sendTierSnapshot", [BigInt(epoch), hash, BigInt(tiers.length)]);
    await this.env.DB.prepare("INSERT OR REPLACE INTO tier_snapshots (epoch, snapshot_hash, stakers, tx_hash, created_at) VALUES (?, ?, ?, ?, ?)").bind(epoch, hash, tiers.length, tx, nowSec()).run();
    return { epoch, stakers: tiers.length, tx };
  }
}
