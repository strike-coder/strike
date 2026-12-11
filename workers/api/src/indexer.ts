import { DurableObject } from "cloudflare:workers";
import { decodeEventLog, type Abi, type Address, type Log } from "viem";
import { accountFactoryAbi, burnAbi, faucetAbi, feeEscrowAbi, feeReservationAbi, hyperFactoryAbi, stakingAbi } from "@strike/chains/abis";
import type { ContractKey, Manifest } from "@strike/chains";
import type { Env } from "./env";
import { loadConfig } from "./config";
import { publicClient } from "./lib/chain";
import { nowSec } from "./lib/http";

const INDEXED: Array<{ key: ContractKey; abi: Abi }> = [
  { key: "accountFactory", abi: accountFactoryAbi as Abi },
  { key: "feeEscrow", abi: feeEscrowAbi as Abi },
  { key: "staking", abi: stakingAbi as Abi },
  { key: "feeReservation", abi: feeReservationAbi as Abi },
  { key: "burn", abi: burnAbi as Abi },
  { key: "faucetElysium", abi: faucetAbi as Abi },
  { key: "faucetHyperEvm", abi: faucetAbi as Abi },
  // Real execution (HyperAccount stack).
  { key: "hlAccountFactory", abi: hyperFactoryAbi as Abi },
  { key: "hlFeeEscrow", abi: feeEscrowAbi as Abi },
];

/** Positions from the HyperAccount factory are real-execution positions (engine_mode `hl`). */
const modeFor = (env: Env, contract: ContractKey) => (contract === "hlAccountFactory" ? "hl" : env.ENGINE_MODE);

const RANK: Record<string, number> = { created: 0, opening: 1, active: 2, closing: 3, settled: 4, "failed-open": 4, withdrawn: 5 };
const MAX_SPAN: Record<number, number> = { 998: 900, 999: 900, 99801: 5_000, 99901: 5_000 };
const REASONS = ["", "owner", "expiry", "floor", "margin-stress", "liquidation"];

function jsonArgs(args: unknown): string {
  return JSON.stringify(args ?? {}, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

const usd = (v: unknown) => Number(v) / 1e6;

export interface IndexResult {
  chains: Record<number, { head: number; finalized: number; processed: number; cursorLag: number }>;
  events: number;
  touchedPositions: string[];
}

/** One indexing pass over every manifest contract: paged logs, reorg check, finality marks, processors. */
export async function runIndexPass(env: Env, manifest: Manifest, budgetChunks = 12): Promise<IndexResult> {
  const result: IndexResult = { chains: {}, events: 0, touchedPositions: [] };
  const byChain = new Map<number, Array<{ key: ContractKey; abi: Abi; address: Address; deployBlock: number }>>();
  for (const c of INDEXED) {
    const m = manifest.contracts[c.key];
    if (!m?.address) continue;
    const list = byChain.get(m.chainId) ?? [];
    list.push({ key: c.key, abi: c.abi, address: m.address, deployBlock: m.deployBlock ?? 0 });
    byChain.set(m.chainId, list);
  }
  for (const [chainId, contracts] of byChain) {
    const client = publicClient(env, chainId);
    const head = Number(await client.getBlockNumber());
    let finalized = head;
    try {
      const fb = await client.getBlock({ blockTag: "finalized" });
      finalized = Number(fb.number);
    } catch {
      finalized = head;
    }
    let processed = 0;
    let minCursor = head;
    for (const c of contracts) {
      const row = await env.DB.prepare("SELECT last_block, last_block_hash FROM indexer_cursors WHERE chain_id = ? AND contract = ?").bind(chainId, c.address.toLowerCase()).first<{ last_block: number; last_block_hash: string | null }>();
      let cursor = row ? row.last_block : Math.max(0, c.deployBlock - 1);
      // Reorg check: if the stored hash no longer matches, rewind and drop provisional rows.
      if (row?.last_block_hash && cursor > 0) {
        const b = await client.getBlock({ blockNumber: BigInt(cursor) }).catch(() => null);
        if (b && b.hash !== row.last_block_hash) {
          const rewind = Math.max(c.deployBlock - 1, cursor - 128);
          await env.DB.prepare("DELETE FROM chain_events WHERE chain_id = ? AND address = ? AND block_number > ? AND finality = 'provisional'").bind(chainId, c.address.toLowerCase(), rewind).run();
          cursor = rewind;
        }
      }
      let chunks = 0;
      while (cursor < head && chunks < budgetChunks) {
        const from = cursor + 1;
        const to = Math.min(head, from + (MAX_SPAN[chainId] ?? 900) - 1);
        let logs: Log[];
        try {
          logs = await client.getLogs({ address: c.address, fromBlock: BigInt(from), toBlock: BigInt(to) });
        } catch (e) {
          console.warn("getLogs failed", chainId, c.key, from, to, e);
          break;
        }
        const blockTs = new Map<number, number>();
        for (const n of [...new Set(logs.map((l) => Number(l.blockNumber)))]) {
          const b = await client.getBlock({ blockNumber: BigInt(n) }).catch(() => null);
          blockTs.set(n, b ? Number(b.timestamp) : nowSec());
        }
        const stmts: D1PreparedStatement[] = [];
        const decoded: Array<{ event: string; args: Record<string, unknown>; log: Log; ts: number }> = [];
        for (const log of logs) {
          let ev: { eventName: string; args: unknown };
          try {
            ev = decodeEventLog({ abi: c.abi, data: log.data, topics: log.topics }) as never;
          } catch {
            continue;
          }
          const args = (ev.args ?? {}) as Record<string, unknown>;
          const bn = Number(log.blockNumber);
          const ts = blockTs.get(bn) ?? nowSec();
          const positionId = typeof args.positionId === "string" ? (args.positionId as string).toLowerCase() : null;
          const user = (args.user ?? args.owner ?? args.to ?? args.beneficiary ?? null) as string | null;
          stmts.push(
            env.DB.prepare(
              "INSERT OR IGNORE INTO chain_events (chain_id, contract, address, event, block_number, block_hash, tx_hash, log_index, args_json, position_id, user, finality, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ).bind(chainId, c.key, c.address.toLowerCase(), ev.eventName, bn, log.blockHash, log.transactionHash, Number(log.logIndex), jsonArgs(args), positionId, user ? user.toLowerCase() : null, bn <= finalized ? "finalized" : "provisional", ts),
          );
          decoded.push({ event: ev.eventName, args, log, ts });
        }
        if (stmts.length) await env.DB.batch(stmts);
        for (const d of decoded) {
          const touched = await processEvent(env, chainId, c.key, d.event, d.args, d.ts);
          if (touched) result.touchedPositions.push(touched);
        }
        result.events += decoded.length;
        const toBlock = await client.getBlock({ blockNumber: BigInt(to) }).catch(() => null);
        await env.DB.prepare(
          "INSERT INTO indexer_cursors (chain_id, contract, last_block, last_block_hash, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(chain_id, contract) DO UPDATE SET last_block = excluded.last_block, last_block_hash = excluded.last_block_hash, updated_at = excluded.updated_at",
        )
          .bind(chainId, c.address.toLowerCase(), to, toBlock?.hash ?? null, nowSec())
          .run();
        cursor = to;
        processed += to - from + 1;
        chunks++;
      }
      minCursor = Math.min(minCursor, cursor);
    }
    await env.DB.prepare("UPDATE chain_events SET finality = 'finalized' WHERE chain_id = ? AND finality = 'provisional' AND block_number <= ?").bind(chainId, finalized).run();
    result.chains[chainId] = { head, finalized, processed, cursorLag: head - minCursor };
  }
  await env.CONFIG.put("indexer:last", JSON.stringify({ at: nowSec(), chains: result.chains }));
  return result;
}

async function processEvent(env: Env, chainId: number, contract: ContractKey, event: string, a: Record<string, unknown>, ts: number): Promise<string | null> {
  if (contract !== "accountFactory" && contract !== "hlAccountFactory") return null;
  const mode = modeFor(env, contract);
  const pid = String(a.positionId ?? "").toLowerCase();
  if (!pid) return null;
  const pos = await env.DB.prepare("SELECT state FROM positions WHERE position_id = ?").bind(pid).first<{ state: string }>();
  const forward = (to: string) => !pos || (RANK[to] ?? 0) > (RANK[pos.state] ?? 0);
  const now = nowSec();
  switch (event) {
    case "AccountCreated": {
      const cfg = await loadConfig(env);
      await env.DB.prepare(
        "INSERT OR IGNORE INTO positions (position_id, engine_mode, chain_id, account, owner, state, manifest_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'created', ?, ?, ?)",
      )
        .bind(pid, mode, chainId, String(a.account).toLowerCase(), String(a.owner).toLowerCase(), cfg.manifest.version, ts, now)
        .run();
      return pid;
    }
    case "QuoteAuthorized": {
      const q = await env.DB.prepare("SELECT * FROM quotes WHERE position_id = ? AND quote_digest = ?").bind(pid, String(a.quoteDigest)).first<Record<string, unknown>>();
      if (!pos) {
        await env.DB.prepare("INSERT OR IGNORE INTO positions (position_id, engine_mode, chain_id, account, owner, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'created', ?, ?)")
          .bind(pid, mode, chainId, String(a.account).toLowerCase(), String(a.owner).toLowerCase(), ts, now)
          .run();
      }
      const quote = q ? (JSON.parse(q.quote_json as string) as Record<string, number | string | boolean | null>) : null;
      await env.DB.prepare(
        `UPDATE positions SET market = ?, side = ?, strike = ?, term_days = ?, expiry_ts = ?, budget = ?, deposit = ?, engine_fee = ?,
           fee_token = ?, engine_fee_strike = ?, reservation_nonce = ?, quote_id = ?, sigma_quote = ?, units = ?, units_initial = ?,
           state = CASE WHEN state = 'created' THEN 'opening' ELSE state END, updated_at = ? WHERE position_id = ?`,
      )
        .bind(
          q?.market ?? null,
          q?.side ?? null,
          q?.strike ?? null,
          q?.term_days ?? null,
          q?.expiry_ts ?? null,
          q?.budget ?? null,
          usd(a.deposit),
          q && quote?.feeToken === "STRIKE" ? (quote.engineFeeUsd as number) : usd(a.engineFee),
          q?.fee_token ?? "USDC",
          (quote?.engineFeeStrike as number | null) ?? null,
          String(a.reservationNonce),
          q?.quote_id ?? null,
          q?.sigma ?? null,
          q?.units ?? null,
          q?.units ?? null,
          now,
          pid,
        )
        .run();
      if (q) await env.DB.prepare("UPDATE quotes SET status = 'authorized' WHERE quote_id = ?").bind(q.quote_id).run();
      return pid;
    }
    case "Opened":
      if (forward("active")) await env.DB.prepare("UPDATE positions SET state = 'active', e0 = COALESCE(e0, ?), opened_at = COALESCE(opened_at, ?), updated_at = ? WHERE position_id = ?").bind(usd(a.e0), ts, now, pid).run();
      return pid;
    case "CloseRequested":
      if (forward("closing")) await env.DB.prepare("UPDATE positions SET state = 'closing', close_reason = COALESCE(close_reason, 'owner'), closing_at = COALESCE(closing_at, ?), updated_at = ? WHERE position_id = ?").bind(ts, now, pid).run();
      return pid;
    case "Settled":
      if (forward("settled"))
        await env.DB.prepare("UPDATE positions SET state = 'settled', final_equity = ?, close_reason = COALESCE(close_reason, ?), fee_refund = ?, settled_at = COALESCE(settled_at, ?), updated_at = ? WHERE position_id = ?")
          .bind(usd(a.finalEquity), REASONS[Number(a.reason)] ?? null, usd(a.feeRefund), ts, now, pid)
          .run();
      // The engine may have marked the position settled first: the on-chain figures still fill in.
      else
        await env.DB.prepare("UPDATE positions SET final_equity = COALESCE(final_equity, ?), fee_refund = COALESCE(fee_refund, ?), settled_at = COALESCE(settled_at, ?), updated_at = ? WHERE position_id = ?")
          .bind(usd(a.finalEquity), usd(a.feeRefund), ts, now, pid)
          .run();
      return pid;
    case "OpenFailed":
      if (forward("failed-open")) await env.DB.prepare("UPDATE positions SET state = 'failed-open', close_reason = 'failed-open', settled_at = COALESCE(settled_at, ?), updated_at = ? WHERE position_id = ?").bind(ts, now, pid).run();
      return pid;
    case "Withdrawn":
      if (pos && (pos.state === "settled" || pos.state === "failed-open")) await env.DB.prepare("UPDATE positions SET state = 'withdrawn', withdrawn_at = ?, updated_at = ? WHERE position_id = ?").bind(ts, now, pid).run();
      return pid;
  }
  return null;
}

/** ChainIndexer: serialises indexing passes; concurrent kicks share one in-flight pass. */
export class ChainIndexer extends DurableObject<Env> {
  private inflight: Promise<IndexResult> | null = null;
  private again = false;

  async run(): Promise<IndexResult> {
    if (this.inflight) {
      this.again = true;
      return this.inflight;
    }
    this.inflight = (async () => {
      let r: IndexResult;
      do {
        this.again = false;
        const cfg = await loadConfig(this.env);
        r = await runIndexPass(this.env, cfg.manifest);
      } while (this.again);
      return r;
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }
}

export async function kickIndexer(env: Env & { CHAIN_INDEXER?: DurableObjectNamespace }) {
  const ns = env.CHAIN_INDEXER as unknown as DurableObjectNamespace<ChainIndexer> | undefined;
  if (!ns) {
    const cfg = await loadConfig(env);
    return runIndexPass(env, cfg.manifest);
  }
  return ns.get(ns.idFromName("indexer")).run();
}
