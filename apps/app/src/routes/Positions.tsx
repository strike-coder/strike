import { FundsLink } from "../components/funds";
import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { useAccount } from "wagmi";
import type { Abi } from "viem";
import { ArrowLeft, Check, ChevronRight, Download, Layers, LineChart, Plus } from "lucide-react";
import { simAccountAbi } from "@strike/chains/abis";
import { fmtDuration, fmtPct, fmtPrice, fmtSigned, fmtUnits, fmtUsd, fmtUtc } from "@strike/core";
import { api, type PositionView } from "../lib/api";
import { useAppConfig, useNow, useTxRunner } from "../lib/hooks";
import { closeReason, explainChain, explainDecision, explainFill } from "../lib/explain";
import { Timeline, type TimelineEntry } from "../components/timeline";
import { Address, Badge, Callout, ConnectPrompt, cx, Empty, ErrorNote, MarketGlyph, PageHeader, RiskMeter, Row, Segmented, SimBadge, Skeleton, StatusPill } from "../components/ui";

const OPEN = new Set(["created", "opening", "active", "closing"]);
const dateShort = (ts: number | null | undefined) => (ts ? new Date(ts * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }) : "—");
const sideWord = (s: string) => (s === "call" ? "Up" : "Down");
const pnlTone = (v: number | null | undefined) => ((v ?? 0) > 0.005 ? "text-up" : (v ?? 0) < -0.005 ? "text-down" : "text-text");

/* ------------------------------------------------------------------------------------------------------------------ */
/* List                                                                                                                */
/* ------------------------------------------------------------------------------------------------------------------ */

export function PositionsPage() {
  const { address } = useAccount();
  const [tab, setTab] = useState<"open" | "closed" | null>(null);
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["positions", address, "all"],
    queryFn: () => api<{ positions: PositionView[]; asOf: number }>(`/positions?owner=${address}`),
    enabled: Boolean(address),
    refetchInterval: 5_000,
  });
  const header = (
    <PageHeader
      title="Positions"
      lead="Every call and put you have opened, what it is doing now and how it ended."
      right={
        address ? (
          <Link to="/trade" className="btn btn-primary">
            <Plus size={15} /> New position
          </Link>
        ) : undefined
      }
    />
  );
  if (!address)
    return (
      <div className="flex flex-col gap-6">
        {header}
        <ConnectPrompt icon={<Layers size={20} />} title="Connect a wallet to see your positions" body="Positions belong to your wallet. Once connected, the ones you open show up here within seconds." />
      </div>
    );
  const all = data?.positions ?? [];
  const open = all.filter((p) => OPEN.has(p.state));
  const closed = all.filter((p) => !OPEN.has(p.state));
  const current = tab ?? (open.length || !closed.length ? "open" : "closed");
  const list = current === "open" ? open : closed;
  const ended = closed.filter((p) => p.pnl !== null);
  const net = ended.reduce((a, p) => a + (p.pnl ?? 0), 0);
  const wins = ended.filter((p) => (p.pnl ?? 0) > 0).length;
  const toWithdraw = all.filter((p) => p.state === "settled" || p.state === "failed-open");

  return (
    <div className="flex flex-col gap-6">
      {header}
      {all.length > 0 && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Summary
            label="Open now"
            value={open.length}
            sub={
              open.length
                ? open.some((p) => p.state !== "created")
                  ? `${fmtUsd(open.filter((p) => p.state !== "created").reduce((a, p) => a + p.budget, 0))} of budget at work`
                  : "Waiting for your deposit"
                : "Nothing running"
            }
          />
          <Summary label="Net result, closed" value={<span className={pnlTone(net)}>{fmtSigned(net, fmtUsd)}</span>} sub={`${ended.length} closed position${ended.length === 1 ? "" : "s"}`} />
          <Summary label="Ended in profit" value={`${wins} of ${ended.length}`} sub={ended.length ? `${Math.round((wins / ended.length) * 100)}%` : "—"} />
          <Summary label="Waiting to withdraw" value={<span className={toWithdraw.length ? "text-warn" : undefined}>{toWithdraw.length}</span>} sub={toWithdraw.length ? "Open them to withdraw" : "All withdrawn"} />
        </div>
      )}
      <div className="flex items-center justify-between gap-3">
        <Segmented
          label="Show"
          value={current}
          onChange={setTab}
          options={[
            { value: "open", label: `Open · ${open.length}` },
            { value: "closed", label: `Closed · ${closed.length}` },
          ]}
        />
      </div>
      <div className="card overflow-hidden">
        {isLoading && <Skeleton className="m-5 h-24" />}
        {error && (
          <div className="p-4">
            <ErrorNote error={error} retry={() => void refetch()} />
          </div>
        )}
        {data && list.length === 0 && (
          <Empty
            icon={<LineChart size={20} />}
            title={current === "open" ? "No open positions" : "No closed positions yet"}
            body={current === "open" ? "Pick a direction and a loss budget on the trade page. It takes a few minutes with test USDC." : "Positions you close, or that reach their term, are kept here with their full record."}
            action={
              <div className="flex flex-wrap justify-center gap-2">
                <Link to="/trade" className="btn btn-primary">
                  Open a position
                </Link>
                {closed.length > 0 && current === "open" ? (
                  <button className="btn btn-secondary" onClick={() => setTab("closed")}>
                    See closed ({closed.length})
                  </button>
                ) : (
                  <FundsLink what="usdc" className="btn btn-secondary" />
                )}
              </div>
            }
          />
        )}
        {list.length > 0 && (
          <>
            <div className="hidden grid-cols-[minmax(0,2.2fr)_minmax(0,0.8fr)_minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1.1fr)_20px] gap-4 border-b border-line px-5 py-2.5 text-[11px] uppercase tracking-wider text-text-3 lg:grid">
              <span>Position</span>
              <span>Budget</span>
              <span>{current === "open" ? "Budget used · time left" : "How it ended"}</span>
              <span className="text-right">Result</span>
              <span>Status</span>
              <span />
            </div>
            <ul>
              {list.map((p) => (
                <PositionRow key={p.positionId} p={p} />
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}

function Summary({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="card px-4 py-3.5">
      <div className="text-[12px] text-text-3">{label}</div>
      <div className="num mt-1 text-[20px] text-text">{value}</div>
      {sub && <div className="mt-0.5 text-[12px] text-text-3">{sub}</div>}
    </div>
  );
}

function PositionRow({ p }: { p: PositionView }) {
  const isOpen = OPEN.has(p.state);
  const pctOfBudget = p.pnl !== null && p.budget ? (p.pnl / p.budget) * 100 : null;
  return (
    <li className="border-b border-line last:border-0">
      <Link
        to="/positions/$id"
        params={{ id: p.positionId }}
        className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-3 px-5 py-4 transition-colors hover:bg-white/[0.025] lg:grid-cols-[minmax(0,2.2fr)_minmax(0,0.8fr)_minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1.1fr)_20px]"
      >
        <div className="flex min-w-0 items-center gap-3">
          <MarketGlyph market={p.market} side={p.side} />
          <div className="min-w-0">
            <div className="truncate text-[14px] text-text">
              {p.market} {sideWord(p.side)} <span className="text-text-3">· {p.side}</span>
            </div>
            <div className="num truncate text-[12px] text-text-3">
              strike {fmtPrice(p.strike)} · {p.termDays}d · opened {dateShort(p.openedAt ?? p.createdAt)}
            </div>
          </div>
        </div>
        <div className="text-right lg:hidden">
          <div className={cx("num text-[15px]", pnlTone(p.pnl))}>{p.pnl === null ? "—" : fmtSigned(p.pnl, fmtUsd)}</div>
          <div className="text-[11px] text-text-3">of {fmtUsd(p.budget)} budget</div>
        </div>
        <div className="num hidden text-[13px] text-text-2 lg:block">{fmtUsd(p.budget)}</div>
        <div className="col-span-2 min-w-0 lg:col-span-1">
          {isOpen ? (
            <div className="flex items-center gap-3">
              <div className="flex-1">
                <RiskMeter pct={p.riskUsedPct} compact />
              </div>
              <span className={cx("num w-12 text-right text-[12px]", p.riskUsedPct >= 70 ? "text-warn" : "text-text-2")}>{fmtPct(p.riskUsedPct, 0)}</span>
              <span className="num w-16 text-right text-[12px] text-text-3">{p.state !== "created" && p.timeLeftSec ? fmtDuration(p.timeLeftSec) : "—"}</span>
            </div>
          ) : (
            <div className="text-[13px] text-text-2">
              {closeReason(p.closeReason) || (p.state === "failed-open" ? "Did not open" : "—")}
              <span className="text-text-3"> · {dateShort(p.settledAt ?? p.closingAt)}</span>
            </div>
          )}
        </div>
        <div className="hidden text-right lg:block">
          <div className={cx("num text-[15px]", pnlTone(p.pnl))}>{p.pnl === null ? "—" : fmtSigned(p.pnl, fmtUsd)}</div>
          {pctOfBudget !== null && <div className="num text-[11px] text-text-3">{fmtSigned(pctOfBudget, (v) => `${v.toFixed(1)}%`)} of budget</div>}
        </div>
        <div className="max-lg:hidden">
          <StatusPill state={p.state} />
        </div>
        <ChevronRight size={16} className="text-text-3 max-lg:hidden" />
      </Link>
    </li>
  );
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Detail                                                                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

interface Detail {
  position: PositionView;
  timeline: Array<{ chain_id: number; contract: string; event: string; block_number: number; tx_hash: string; finality: string; ts: number; args: Record<string, unknown> }>;
  decisions: Array<{ kind: string; detail: Record<string, unknown> | null; ts: number }>;
  fills: Array<{ side: string; px: number; sz: number; fee: number; reason: string; simulated: number; ts: number; venue_oid?: string | null; venue_tid?: string | null; venue_hash?: string | null }>;
  ledger: Array<{ kind: string; amount: number; asset: string; ts: number }>;
  asOf: number;
}

/** What the engine is doing on Hyperliquid while a real position opens or closes. */
const VENUE_STAGE: Record<string, string> = {
  fund: "Moving your deposit to Hyperliquid…",
  perp: "Moving funds to trading margin…",
  agent: "Approving the trading key…",
  lev: "Setting leverage…",
  open: "Placing the opening order…",
  unwind: "Closing the hedge on Hyperliquid…",
  "to-spot": "Releasing margin…",
  "to-evm": "Bringing USDC back to HyperEVM…",
  settle: "Settling on chain…",
};

const STEPS: Array<[string, string]> = [
  ["created", "Account"],
  ["opening", "Opening"],
  ["active", "Open"],
  ["closing", "Closing"],
  ["settled", "Settled"],
  ["withdrawn", "Withdrawn"],
];

export function PositionPage() {
  const { id } = useParams({ from: "/positions/$id" });
  const { address } = useAccount();
  const { data: cfg } = useAppConfig();
  const now = useNow();
  const tx = useTxRunner();
  const [level, setLevel] = useState<"key" | "all">("key");
  const { data, error, refetch } = useQuery({ queryKey: ["position", id], queryFn: () => api<Detail>(`/positions/${id}`), refetchInterval: 3_000 });
  if (error) return <ErrorNote error={error} retry={() => void refetch()} />;
  if (!data) return <Skeleton className="h-64" />;
  const p = data.position;
  const hlExplorer = cfg?.execution?.explorer ?? null;
  const mine = address && p.owner.toLowerCase() === address.toLowerCase();
  const isOpen = OPEN.has(p.state);
  const canClose = mine && (p.state === "active" || p.state === "opening");
  const canWithdraw = mine && (p.state === "settled" || p.state === "failed-open" || p.state === "created");
  const stepIdx = p.state === "failed-open" ? 4 : STEPS.findIndex(([s]) => s === p.state);
  const run = (fn: "requestClose" | "withdraw", label: string) =>
    tx
      .run({ chainId: p.chainId, address: p.account, abi: simAccountAbi as Abi, functionName: fn, args: [], label })
      .then(() => refetch())
      .catch(() => undefined);

  const story: TimelineEntry[] = [
    ...data.timeline.map((e, i) => ({ key: `c${i}`, ts: e.ts, e: explainChain(e.event, e.args), chainId: e.chain_id, txHash: e.tx_hash })),
    ...data.decisions.map((d, i) => ({ key: `d${i}`, ts: d.ts, e: explainDecision(d.kind, d.detail), simulated: p.simulated })),
    ...data.fills.map((f, i) => ({
      key: `f${i}`,
      ts: f.ts,
      e: explainFill(f.side, f.sz, f.px, f.fee, f.reason, p.market),
      simulated: Boolean(f.simulated),
      link: !f.simulated && f.venue_hash && hlExplorer ? { href: `${hlExplorer}/tx/${f.venue_hash}`, label: `Hyperliquid fill ${f.venue_tid ?? f.venue_oid ?? ""}`.trim() } : undefined,
    })),
  ]
    .filter((x) => level === "all" || x.e.level === "key")
    .sort((a, b) => a.ts - b.ts || a.key.localeCompare(b.key));

  const deposited = p.e0 ?? p.deposit;
  const back = p.finalEquity ?? p.equity;
  // Everything that left and came back to the wallet, in USDC.
  const usdcFee = p.feeToken === "USDC" ? p.engineFee : 0;
  // Hyperliquid's one-time account setup comes out of the deposit before trading starts (ledger: activation-fee).
  const setup = (data.ledger ?? []).filter((l) => l.kind === "activation-fee").reduce((a, l) => a + Math.abs(l.amount), 0);
  const putIn = (deposited ?? 0) + setup + usdcFee;
  // The hedge line is whatever moved the account besides fees and funding (closed and still-open trades), so the panel adds up.
  const hedgeResult = back !== null && deposited !== null ? back - deposited + (p.fees ?? 0) - (p.funding ?? 0) : (p.realized ?? 0);
  const returned = p.finalEquity !== null ? p.finalEquity + (p.feeRefund ?? 0) : null;
  const net = returned !== null ? returned - putIn : null;
  const heldFor = p.openedAt ? (p.settledAt ?? p.closingAt ?? now) - p.openedAt : null;

  return (
    <div className="flex flex-col gap-5">
      <Link to="/positions" className="inline-flex w-fit items-center gap-1.5 text-sm text-text-3 hover:text-text">
        <ArrowLeft size={14} /> Positions
      </Link>

      <header className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-4">
          <MarketGlyph market={p.market} side={p.side} size={48} />
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-[26px] font-medium tracking-[-0.02em]">
                {p.market} {sideWord(p.side)}
              </h1>
              <StatusPill state={p.state} />
              {p.simulated && <SimBadge />}
              {p.venue === "hyperliquid" && <Badge tone="warn" title="Hedged with real orders on Hyperliquid">Hyperliquid{cfg?.execution?.network === "testnet" ? " testnet" : ""}</Badge>}
              {p.venue === "hyperliquid" && p.venueStage && (p.state === "opening" || p.state === "closing") && (
                <span className="text-[12px] text-text-3">{VENUE_STAGE[p.venueStage] ?? p.venueStage}</span>
              )}
            </div>
            <div className="num mt-1 text-[13px] text-text-3">
              {p.side} · strike {fmtPrice(p.strike)} · {p.termDays}-day term · opened {p.openedAt ? fmtUtc(p.openedAt) : "—"}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {canClose && (
            <button className="btn btn-danger" disabled={Boolean(tx.busy)} onClick={() => run("requestClose", "Request close")}>
              Close now
            </button>
          )}
          {canWithdraw && (
            <button className="btn btn-primary" disabled={Boolean(tx.busy)} onClick={() => run("withdraw", "Withdraw")}>
              Withdraw {returned !== null ? fmtUsd(returned) : ""}
            </button>
          )}
          {p.state === "created" && p.market && (
            <Link
              className="btn btn-primary"
              to="/trade"
              search={{ market: p.market, side: p.side, budget: p.budget, term: p.termDays, strike: p.strike, position: p.positionId } as never}
            >
              Finish opening
            </Link>
          )}
          <a className="btn btn-secondary" href={`/api/v1/positions/${p.positionId}/receipt`}>
            <Download size={14} /> Receipt
          </a>
        </div>
      </header>

      {/* Progress */}
      <ol className="card flex items-center gap-1 overflow-x-auto px-4 py-3">
        {STEPS.map(([s, label], i) => {
          const done = i < stepIdx || (p.state === "withdrawn" && i === stepIdx);
          const cur = i === stepIdx && !done;
          return (
            <li key={s} className={cx("flex items-center gap-2 whitespace-nowrap", i < STEPS.length - 1 && "flex-1")}>
              <span className={cx("flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-[11px]", done ? "border-white/30 bg-white/10 text-text" : cur ? "border-white text-text" : "border-line text-text-3")}>
                {done ? <Check size={12} /> : i + 1}
              </span>
              <span className={cx("text-[13px]", cur ? "text-text" : done ? "text-text-2" : "text-text-3")}>{s === "settled" && p.state === "failed-open" ? "Did not open" : label}</span>
              {i < STEPS.length - 1 && <span className={cx("mx-1 h-px min-w-4 flex-1", i < stepIdx ? "bg-white/25" : "bg-line")} />}
            </li>
          );
        })}
      </ol>

      {p.state === "closing" && <Callout tone="warn">Closing ({closeReason(p.closeReason)}): the engine is unwinding the hedge. This usually takes under a minute.</Callout>}
      {p.state === "settled" && mine && <Callout tone="warn">Settled. {returned !== null ? `${fmtUsd(returned)} is` : "Your funds are"} waiting in the position account; press Withdraw to move it to your wallet.</Callout>}

      {/* Result */}
      <section className="card grid gap-px overflow-hidden bg-line lg:grid-cols-[1.1fr_1.3fr_1fr]">
        <div className="bg-bg-raised p-5">
          <div className="text-[12px] text-text-3">{isOpen ? "Result so far" : "Result"}</div>
          <div className={cx("num mt-1 text-[34px] font-medium leading-tight tracking-tight", pnlTone(p.pnl))}>{p.pnl === null ? "—" : fmtSigned(p.pnl, fmtUsd)}</div>
          <p className="mt-2 text-[13px] leading-5 text-text-2">
            {deposited !== null && back !== null ? (
              isOpen ? (
                <>
                  The account holds <span className="num text-text">{fmtUsd(back)}</span> of the <span className="num text-text">{fmtUsd(deposited)}</span> you deposited, after fees and funding.
                </>
              ) : (
                <>
                  You put in <span className="num text-text">{fmtUsd(putIn)}</span> and {p.state === "withdrawn" ? "got back" : "can withdraw"} <span className="num text-text">{fmtUsd(returned)}</span>
                  {net !== null && Math.abs(net - (p.pnl ?? 0)) > 0.005 ? (
                    <>
                      : <span className={cx("num", pnlTone(net))}>{fmtSigned(net, fmtUsd)}</span> after fees
                    </>
                  ) : null}
                  .
                </>
              )
            ) : (
              "Waiting for the position to open."
            )}
          </p>
        </div>
        <div className="bg-bg-raised p-5">
          <div className="flex items-baseline justify-between">
            <span className="text-[12px] text-text-3">Loss budget used</span>
            <span className={cx("num text-[13px]", p.riskUsedPct >= 70 ? "text-warn" : "text-text")}>
              {fmtPct(p.riskUsedPct, 1)} · {fmtUsd(p.loss ?? 0)} of {fmtUsd(p.budget)}
            </span>
          </div>
          <div className="mt-3">
            <RiskMeter pct={p.riskUsedPct} />
          </div>
          <p className="mt-2 text-[12px] leading-5 text-text-3">At 70% and 90% of the budget the engine trims the position; at 97% it closes it, so a loss stays near the budget.</p>
        </div>
        <div className="bg-bg-raised p-5">
          {isOpen ? (
            <>
              <div className="text-[12px] text-text-3">{p.state === "created" ? "Term" : "Time left"}</div>
              <div className="num mt-1 text-[22px] text-text">{p.state === "created" ? `${p.termDays} days` : p.timeLeftSec ? fmtDuration(p.timeLeftSec) : "—"}</div>
              <p className="mt-2 text-[12px] leading-5 text-text-3">
                {p.state === "created" ? "The term starts when the position opens. Finish opening from the Trade page, or withdraw anything you deposited." : `Closes by itself on ${fmtUtc(p.expiryTs)}. You can close it any time before that.`}
              </p>
            </>
          ) : (
            <>
              <div className="text-[12px] text-text-3">How it ended</div>
              <div className="mt-1 text-[17px] text-text">{closeReason(p.closeReason) || (p.state === "failed-open" ? "Did not open" : "—")}</div>
              <p className="mt-2 text-[12px] leading-5 text-text-3">
                {heldFor !== null ? `Held for ${fmtDuration(heldFor)}` : ""}
                {p.settledAt ? ` · settled ${fmtUtc(p.settledAt)}` : ""}
              </p>
            </>
          )}
        </div>
      </section>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
        <section className="card">
          <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3.5">
            <h2 className="text-[15px] font-medium">What happened</h2>
            <Segmented label="Detail" value={level} onChange={setLevel} options={[{ value: "key", label: "Key events" }, { value: "all", label: "Everything" }]} />
          </header>
          <div className="px-5 py-5">{story.length ? <Timeline items={story} /> : <p className="text-sm text-text-2">Waiting for the first on-chain record…</p>}</div>
          {data.fills.length > 0 && (
            <details className="border-t border-line">
              <summary className="cursor-pointer px-5 py-3 text-[13px] text-text-2 hover:text-text">Hedge trades ({data.fills.length})</summary>
              <div className="overflow-x-auto border-t border-line">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Side</th>
                      <th>Size</th>
                      <th>Price</th>
                      <th>Fee</th>
                      <th>Why</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.fills.map((f, i) => (
                      <tr key={i}>
                        <td className="font-mono text-[11px] text-text-3">{fmtUtc(f.ts)}</td>
                        <td className={f.side === "buy" ? "text-up" : "text-down"}>{f.side}</td>
                        <td className="num">{fmtUnits(f.sz)}</td>
                        <td className="num">{fmtPrice(f.px)}</td>
                        <td className="num">{fmtUsd(f.fee)}</td>
                        <td className="text-text-2">{f.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
        </section>

        <div className="flex flex-col gap-5">
          <section className="card p-5">
            <h2 className="mb-3 text-[15px] font-medium">Where the money went</h2>
            <div className="eyebrow mb-1">In</div>
            <Row label="Trading deposit" value={fmtUsd(deposited)} />
            {setup > 0 && <Row label="Hyperliquid account setup (one-time)" value={fmtUsd(setup)} />}
            <Row label="Engine fee, prepaid" value={p.feeToken === "STRIKE" ? <span className="text-text-3">paid in STRIKE</span> : fmtUsd(p.engineFee)} />
            <Row label={<span className="text-text">You put in</span>} value={<span className="text-text">{fmtUsd(putIn)}</span>} />
            <div className="eyebrow mb-1 mt-4">Inside the account</div>
            <Row label={isOpen ? "Hedge result, including open trades" : "Hedge result"} value={<span className={pnlTone(hedgeResult)}>{fmtSigned(hedgeResult, fmtUsd)}</span>} />
            <Row label="Trading and opening fees" value={`−${fmtUsd(p.fees ?? 0)}`} />
            <Row label="Funding" value={fmtSigned(p.funding ?? 0, fmtUsd)} />
            <Row label={isOpen ? "In the account now" : "Account at close"} value={fmtUsd(back)} />
            <div className="eyebrow mb-1 mt-4">Out</div>
            {p.feeToken === "USDC" && <Row label={isOpen ? "Engine fee refundable if closed now" : "Unused engine fee refunded"} value={fmtUsd(p.engineFeeRefundable)} />}
            <div className="mt-2 border-t border-line pt-2">
              <Row
                label={<span className="text-text">{isOpen ? "If closed at this value" : p.state === "withdrawn" ? "Back to your wallet" : "Ready to withdraw"}</span>}
                value={<span className="font-medium text-text">{fmtUsd(returned ?? (back !== null ? back + (p.engineFeeRefundable ?? 0) : null))}</span>}
              />
              {net !== null && <Row label="Net change" value={<span className={cx("font-medium", pnlTone(net))}>{fmtSigned(net, fmtUsd)}</span>} />}
            </div>
            {p.feeToken === "STRIKE" && <p className="mt-2 text-[12px] leading-5 text-text-3">The engine fee was reserved in STRIKE on Elysium; only the time-open part is used, the rest is released.</p>}
          </section>

          <details className="card group">
            <summary className="flex cursor-pointer items-center justify-between px-5 py-4 text-[15px] font-medium">
              Technical detail <ChevronRight size={16} className="text-text-3 transition-transform group-open:rotate-90" />
            </summary>
            <div className="border-t border-line px-5 py-4">
              <Row label="Option units" value={`${fmtUnits(p.units)} (opened ${fmtUnits(p.unitsInitial)})`} />
              <Row label="Hedge" value={`${fmtSigned(p.hedge ?? 0, fmtUnits)} ${p.market} · ${fmtUsd(Math.abs(p.hedgeUsd))}`} />
              <Row label="Average entry" value={p.avgPx ? fmtPrice(p.avgPx) : "—"} />
              <Row label="Delta" value={p.delta?.toFixed(4) ?? "—"} />
              <Row label="Oracle / mark" value={`${fmtPrice(p.lastOracle)} / ${fmtPrice(p.lastMark)}`} />
              <div className="mt-2 border-t border-line pt-2">
                <Row label="Position ID" value={<Address address={p.positionId} />} />
                <Row label="Account" value={<Address address={p.account} chainId={p.chainId} />} />
                <Row label="Owner" value={<Address address={p.owner} chainId={p.chainId} />} />
                <Row label="Manifest" value={<span className="text-xs">{p.manifestVersion}</span>} />
              </div>
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}
