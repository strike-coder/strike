import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useAccount, useBalance, useReadContracts } from "wagmi";
import { formatEther, type Abi, type Address } from "viem";
import { ExternalLink } from "lucide-react";
import { faucetAbi, hyperAccountAbi, simAccountAbi } from "@strike/chains/abis";
import { CHAINS, explorerTx } from "@strike/chains";
import { fmtPct, fmtPrice, fmtSigned, fmtUnits, fmtUsd, fmtUtc } from "@strike/core";
import { api, post, type PositionView } from "../lib/api";
import { useAppConfig, useTxRunner, useWalletModal } from "../lib/hooks";
import type { ChainId } from "../lib/wagmi";
import { Badge, Callout, Card, ConnectPrompt, Direction, Empty, Fresh, PageHeader, Segmented, SimBadge, Skeleton, Stat, StateChip, cx } from "../components/ui";
import { History } from "lucide-react";
import { Timeline, type TimelineEntry } from "../components/timeline";
import { closeReason, explainItem, STATE_LABEL } from "../lib/explain";
import { MarketGlyph } from "../components/ui";
import { IS_TESTNET } from "../lib/network";

// ------------------------------------------------------------------ Activity

export function ActivityPage() {
  const { address } = useAccount();
  const [level, setLevel] = useState<"key" | "all">("key");
  const [shown, setShown] = useState(5);
  const { data, isLoading } = useQuery({
    queryKey: ["activity", address],
    queryFn: () => api<{ items: Array<Record<string, unknown>> }>(`/activity?owner=${address}`),
    enabled: Boolean(address),
    refetchInterval: 8_000,
  });
  const { data: pos } = useQuery({ queryKey: ["positions", address, "all"], queryFn: () => api<{ positions: PositionView[] }>(`/positions?owner=${address}`), enabled: Boolean(address), refetchInterval: 15_000 });
  const lead = "What happened to your positions, in order: what you signed, what the engine did, and when money moved.";
  if (!address)
    return (
      <div className="flex flex-col gap-6">
        <PageHeader title="Activity" lead={lead} />
        <ConnectPrompt icon={<History size={20} />} title="Connect a wallet to see your activity" body="Your transactions and the engine's actions on your positions are listed here." />
      </div>
    );
  const byId = new Map((pos?.positions ?? []).map((p) => [p.positionId.toLowerCase(), p]));
  const groups = new Map<string, TimelineEntry[]>();
  for (const [i, it] of (data?.items ?? []).entries()) {
    const id = it.position_id ? String(it.position_id).toLowerCase() : "wallet";
    const p = byId.get(id);
    const e = explainItem(it, p?.market);
    if (it.event === "OwnerChanged") continue;
    if (level === "key" && e.level !== "key") continue;
    const entry: TimelineEntry = { key: `${i}`, ts: Number(it.ts), e, chainId: it.kind === "chain" ? Number(it.chain_id) : undefined, txHash: it.kind === "chain" ? String(it.tx_hash) : undefined, simulated: it.kind !== "chain" };
    (groups.get(id) ?? groups.set(id, []).get(id)!).push(entry);
  }
  const ordered = [...groups.entries()].sort((x, y) => (y[1][0]?.ts ?? 0) - (x[1][0]?.ts ?? 0));
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Activity" lead={lead} right={<Segmented label="Detail" value={level} onChange={setLevel} options={[{ value: "key", label: "Key events" }, { value: "all", label: "Everything" }]} />} />
      {isLoading && <Skeleton className="h-40" />}
      {data && ordered.length === 0 && (
        <div className="card">
          <Empty icon={<History size={20} />} title="Nothing here yet" body="Open a position and its steps, hedges and closes appear here as they happen." action={<Link to="/trade" className="btn btn-secondary">Go to Trade</Link>} />
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        {ordered.slice(0, shown).map(([id, entries]) => (
          <ActivityGroup key={id} id={id} p={byId.get(id)} entries={entries} />
        ))}
      </div>
      {ordered.length > shown && (
        <button className="btn btn-secondary mx-auto" onClick={() => setShown((n) => n + 6)}>
          Show older ({ordered.length - shown} more)
        </button>
      )}
    </div>
  );
}

function ActivityGroup({ id, p, entries }: { id: string; p?: PositionView; entries: TimelineEntry[] }) {
  const [all, setAll] = useState(false);
  const list = all ? entries : entries.slice(0, 6);
  return (
    <section className="card flex flex-col">
      <header className="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
        {p ? (
          <Link to="/positions/$id" params={{ id }} className="group flex min-w-0 items-center gap-3">
            <MarketGlyph market={p.market} side={p.side} />
            <div className="min-w-0">
              <div className="truncate text-sm text-text group-hover:underline">
                {p.market} {p.side === "call" ? "Up" : "Down"} · strike {fmtPrice(p.strike)}
              </div>
              <div className="text-[12px] text-text-3">
                {STATE_LABEL[p.state] ?? p.state}
                {p.closeReason ? ` · ${closeReason(p.closeReason)}` : ""}
              </div>
            </div>
          </Link>
        ) : (
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-full border border-line bg-bg-inset text-text-2">
              <History size={15} />
            </span>
            <div>
              <div className="text-sm text-text">{id === "wallet" ? "Wallet" : `Position ${id.slice(0, 10)}…`}</div>
              <div className="text-[12px] text-text-3">Staking and faucet</div>
            </div>
          </div>
        )}
        {p && p.pnl !== null && (
          <div className="text-right">
            <div className={cx("num text-[15px]", p.pnl > 0 ? "text-up" : p.pnl < 0 ? "text-down" : "text-text")}>{fmtSigned(p.pnl, fmtUsd)}</div>
            <div className="text-[11px] text-text-3">result</div>
          </div>
        )}
      </header>
      <div className="flex-1 px-5 py-4">
        <Timeline items={list} dense />
      </div>
      {entries.length > 6 && (
        <button className="border-t border-line px-5 py-2.5 text-left text-[12px] text-text-2 hover:text-text" onClick={() => setAll((v) => !v)}>
          {all ? "Show fewer" : `Show all ${entries.length} events`}
        </button>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ Stats

interface Summary {
  positions: Record<string, number>;
  howEnded: Record<string, number>;
  volumeNotionalUsd: number;
  positionsOpened: number;
  trackingError: { meanAbsUsd: number; samples: number } | null;
  fees: { engineFeesAccrued: number; engineFeesBatched: number } | null;
  burn: { strikeBurned: number; burnQueueUsdc: number; burnUsdcIn: number } | null;
  stakerPayoutsUsdc: number;
  feeBatches: number;
  stake: { totalStaked: number } | null;
  engineMode: string;
  source: string;
  asOf: number;
}

const ENDED_LABEL: Record<string, string> = {
  owner: "Closed early by the trader",
  floor: "Budget floor reached",
  expiry: "Held to expiry",
  liquidation: "Venue liquidation",
  "failed-open": "Failed to open (refunded)",
  failed_open: "Failed to open (refunded)",
};

export function StatsPage() {
  const { data: s } = useQuery({ queryKey: ["stats"], queryFn: () => api<Summary>("/stats/summary"), refetchInterval: 30_000 });
  const { data: latest } = useQuery({ queryKey: ["latest"], queryFn: () => api<{ positions: PositionView[] }>("/stats/latest"), refetchInterval: 30_000 });
  const { data: batches } = useQuery({ queryKey: ["batches"], queryFn: () => api<{ batches: Array<Record<string, string | number>> }>("/stats/fee-batches"), refetchInterval: 60_000 });
  const { data: cfg } = useAppConfig();
  if (!s) return <Skeleton className="h-64" />;
  const open = (s.positions.opening ?? 0) + (s.positions.active ?? 0) + (s.positions.closing ?? 0);
  const ended = Object.values(s.howEnded).reduce((a, b) => a + b, 0) || 1;
  const sym = cfg?.manifest.tokens.strike.symbol ?? "STRIKE";
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={<span className="flex items-center gap-3">Stats {s.engineMode === "sim" && <SimBadge />}</span>}
        lead="How STRIKE is being used: positions opened, how they ended, and and what the engine has done."
        right={<Fresh asOf={s.asOf} staleAfter={300} source={s.source} />}
      />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Positions opened" value={s.positionsOpened} sub={`${open} open now`} />
        <Stat label="Face notional" value={fmtUsd(s.volumeNotionalUsd)} />
        <Stat label="Engine fees accrued" value={fmtUsd(s.fees?.engineFeesAccrued ?? 0)} sub={`batched ${fmtUsd(s.fees?.engineFeesBatched ?? 0)}`} />
        <Stat label={`${sym} burned`} value={fmtUnits(s.burn?.strikeBurned ?? 0)} sub={s.burn?.burnQueueUsdc ? `burn queue ${fmtUsd(s.burn.burnQueueUsdc)}` : "no queue"} />
        <Stat label="USDC paid to stakers" value={fmtUsd(s.stakerPayoutsUsdc)} sub={`${s.feeBatches} fee batches`} />
        <Stat label="Total staked" value={`${fmtUnits(s.stake?.totalStaked ?? 0)} ${sym}`} />
        <Stat label="Positions closed" value={Object.values(s.howEnded).reduce((a, b) => a + b, 0)} sub={`${s.howEnded.floor ?? 0} at the budget floor`} />
        <Stat label="Tracking error" value={s.trackingError ? fmtUsd(s.trackingError.meanAbsUsd) : "—"} sub={s.trackingError ? `mean abs vs model, ${s.trackingError.samples} expiries` : "needs positions held to expiry"} />
      </div>
      <div className="grid gap-4 lg:grid-cols-[360px_1fr]">
        <Card title="How positions ended">
          {Object.keys(s.howEnded).length === 0 && <p className="text-sm text-text-2">No closed positions yet.</p>}
          {Object.entries(s.howEnded).map(([k, n]) => (
            <div key={k} className="mb-2">
              <div className="flex justify-between text-sm">
                <span className="text-text-2">{ENDED_LABEL[k] ?? k.charAt(0).toUpperCase() + k.slice(1).replace(/[-_]/g, " ")}</span>
                <span className="num">
                  {n} · {fmtPct((n / ended) * 100, 0)}
                </span>
              </div>
              <div className="mt-1 h-1.5 rounded-full bg-white/5">
                <div className={cx("h-full rounded-full", k === "floor" ? "bg-warn" : k === "liquidation" ? "bg-down" : "bg-accent")} style={{ width: `${(n / ended) * 100}%` }} />
              </div>
            </div>
          ))}
        </Card>
        <Card title="Latest positions">
          {!latest?.positions.length ? (
            <p className="text-sm text-text-2">Nothing yet.</p>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Market</th>
                  <th>Direction</th>
                  <th>Budget</th>
                  <th>Risk used</th>
                  <th>State</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {latest.positions.map((p) => (
                  <tr key={p.positionId}>
                    <td>
                      <Link to="/positions/$id" params={{ id: p.positionId }} className="underline-offset-4 hover:underline">
                        {p.market} {p.strike ? fmtPrice(p.strike) : ""}
                      </Link>
                    </td>
                    <td>{p.side ? <Direction side={p.side} /> : "—"}</td>
                    <td className="num">{fmtUsd(p.budget)}</td>
                    <td className="num">{fmtPct(p.riskUsedPct, 1)}</td>
                    <td>
                      <StateChip state={p.state} />
                    </td>
                    <td className="font-mono text-[11px] text-text-3">{fmtUtc(p.settledAt ?? p.openedAt ?? p.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>
      <Card title="Engine-fee batches" eyebrow="80% buy-and-burn · 20% stakers">
        {!batches?.batches.length ? (
          <p className="text-sm text-text-2">The first batch runs at 00:05 UTC after fees accrue.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Day</th>
                <th>USDC</th>
                <th>Burn share</th>
                <th>Staker share</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {batches.batches.map((b) => (
                <tr key={String(b.batch_id)}>
                  <td>{b.period}</td>
                  <td className="num">{fmtUsd(Number(b.usdc_total))}</td>
                  <td className="num">{fmtUsd(Number(b.burn_share))}</td>
                  <td className="num">{fmtUsd(Number(b.staker_share))}</td>
                  <td>
                    <Badge tone="warn">{String(b.status)}</Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}

// ------------------------------------------------------------------ Faucet

export function FaucetPage() {
  const { data: cfg } = useAppConfig();
  const { address } = useAccount();
  const openWallet = useWalletModal((s) => s.setOpen);
  const tx = useTxRunner();
  const [msg, setMsg] = useState<Record<string, string>>({});
  const [gasHash, setGasHash] = useState<string | null>(null);
  const gasChain = cfg?.manifest.contracts.accountFactory?.chainId ?? cfg?.manifest.chains.hyperEvm;
  const gas = useBalance({ address, chainId: gasChain as ChainId | undefined, query: { enabled: Boolean(address && gasChain), refetchInterval: 6_000 } });
  if (!cfg) return <Skeleton className="h-40" />;
  if (cfg.env !== "testnet") return <Callout>The faucet exists only on testnet.</Callout>;
  const minGas = cfg.gasDrip ? BigInt(cfg.gasDrip.minBalance) : 0n;
  const needsGas = Boolean(cfg.gasDrip && address && gas.data && gas.data.value < minGas);

  /** Asks the STRIKE faucet for a little HyperEVM gas and waits until it lands. */
  const dripGas = async (): Promise<boolean> => {
    if (!address || !cfg.gasDrip) return false;
    setMsg((m) => ({ ...m, gas: `Sending ${cfg.gasDrip!.display} for gas…` }));
    try {
      const r = await post<{ hash: string; chainId: number; display: string }>("/faucet/gas", { address });
      setGasHash(explorerTx(r.chainId, r.hash));
      for (let i = 0; i < 20; i++) {
        await new Promise((res) => setTimeout(res, 1500));
        const b = await gas.refetch();
        if (b.data && b.data.value >= minGas) break;
      }
      setMsg((m) => ({ ...m, gas: `Sent ${r.display} for gas.` }));
      return true;
    } catch (e) {
      setMsg((m) => ({ ...m, gas: e instanceof Error ? e.message : String(e) }));
      return false;
    }
  };

  const claim = async (asset: "tSTRIKE" | "tUSDC") => {
    if (!address) return openWallet(true);
    // Claiming test USDC needs HyperEVM gas; a wallet without any gets the drip first, then the claim continues.
    if (asset === "tUSDC" && needsGas) {
      setMsg((m) => ({ ...m, tUSDC: "Getting you some gas first…" }));
      if (!(await dripGas())) return setMsg((m) => ({ ...m, tUSDC: "You need a little HyperEVM test HYPE for gas first." }));
    }
    setMsg((m) => ({ ...m, [asset]: "Requesting a voucher…" }));
    try {
      const v = await post<{ chainId: number; faucet: Address; token: Address; amount: string; deadline: string; signature: `0x${string}`; display: string }>("/faucet", { address, asset });
      await tx.run({ chainId: v.chainId, address: v.faucet, abi: faucetAbi as Abi, functionName: "claim", args: [v.token, BigInt(v.amount), BigInt(v.deadline), v.signature], label: `Claim ${v.display}` });
      setMsg((m) => ({ ...m, [asset]: `Sent ${v.display}.` }));
    } catch (e) {
      setMsg((m) => ({ ...m, [asset]: e instanceof Error ? e.message : String(e) }));
    }
  };
  const strikeChain = cfg.manifest.tokens.strike.chainId;
  const usdcChain = cfg.manifest.contracts.usdcHyperEvm?.chainId;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Testnet faucet" lead="Free test tokens to try STRIKE. Test USDC is what you trade with; test STRIKE is for staking and fee discounts. One claim per wallet per asset every 24 hours." />
      <Callout>You sign each claim yourself, so it needs a little gas. A wallet with no HyperEVM gas gets some from STRIKE before it claims test USDC; test STRIKE needs Elysium testnet HYPE.</Callout>
      <div className="grid gap-4 md:grid-cols-3">
        <Card title="Test STRIKE" eyebrow={CHAINS[strikeChain]?.name}>
          <p className="text-sm text-text-2">{cfg.faucet.tSTRIKE} for staking: earn a share of engine fees and unlock fee discounts.</p>
          <button className="btn btn-primary mt-4 w-full" disabled={Boolean(tx.busy)} onClick={() => claim("tSTRIKE")}>
            Claim tSTRIKE
          </button>
          {msg.tSTRIKE && <p className="mt-2 text-xs text-text-2">{msg.tSTRIKE}</p>}
        </Card>
        <Card title="Test USDC" eyebrow={usdcChain ? CHAINS[usdcChain]?.name : ""}>
          <p className="text-sm text-text-2">{cfg.faucet.tUSDC} for trading deposits.</p>
          <button className="btn btn-primary mt-4 w-full" disabled={Boolean(tx.busy)} onClick={() => claim("tUSDC")}>
            Claim test USDC
          </button>
          {msg.tUSDC && <p className="mt-2 text-xs text-text-2">{msg.tUSDC}</p>}
        </Card>
        <Card title="Gas and official faucets">
          {cfg.gasDrip && gasChain && (
            <div className="mb-4 border-b border-line pb-4">
              <div className="flex items-baseline justify-between gap-3 text-sm">
                <span className="text-text">{CHAINS[gasChain]?.name ?? "HyperEVM"} gas</span>
                {address && gas.data && <span className="font-mono text-xs text-text-3">{Number(formatEther(gas.data.value)).toFixed(4)} HYPE</span>}
              </div>
              <p className="mt-1 text-xs text-text-3">No gas yet? STRIKE sends {cfg.gasDrip.display} once a day to a wallet that has none, enough for dozens of transactions.</p>
              <button className="btn btn-secondary mt-3 w-full" disabled={Boolean(address) && (!needsGas || msg.gas?.startsWith("Sending"))} onClick={() => (address ? void dripGas() : openWallet(true))}>
                {!address ? "Connect a wallet" : needsGas ? `Send me ${cfg.gasDrip.display}` : "This wallet has gas"}
              </button>
              {msg.gas && (
                <p className="mt-2 text-xs text-text-2">
                  {msg.gas}{" "}
                  {gasHash && msg.gas.startsWith("Sent") && (
                    <a className="underline decoration-white/30 underline-offset-4" href={gasHash} target="_blank" rel="noreferrer">
                      View
                    </a>
                  )}
                </p>
              )}
            </div>
          )}
          <ul className="flex flex-col gap-2 text-sm">
            <li>
              <a className="inline-flex items-center gap-1 text-accent underline decoration-white/30 underline-offset-4 hover:decoration-white" href="https://testnet.elysium.kinetiq.xyz/faucet" target="_blank" rel="noreferrer">
                Elysium testnet HYPE <ExternalLink size={12} />
              </a>
            </li>
            <li>
              <span className="text-text">HyperEVM testnet HYPE</span>
              <span className="text-text-3"> (gas for trading and test USDC): </span>
              <a className="inline-flex items-center gap-1 text-accent underline decoration-white/30 underline-offset-4 hover:decoration-white" href="https://faucet.quicknode.com/hyperliquid" target="_blank" rel="noreferrer">
                QuickNode <ExternalLink size={12} />
              </a>
              <span className="text-text-3"> · </span>
              <a className="inline-flex items-center gap-1 text-accent underline decoration-white/30 underline-offset-4 hover:decoration-white" href="https://www.alchemy.com/faucets/hyperliquid-testnet" target="_blank" rel="noreferrer">
                Alchemy <ExternalLink size={12} />
              </a>
              <div className="text-xs text-text-3">Other HyperEVM gas faucets, if the drip is empty.</div>
            </li>
            <li>
              <a className="inline-flex items-center gap-1 text-accent underline decoration-white/30 underline-offset-4 hover:decoration-white" href="https://app.hyperliquid-testnet.xyz/drip" target="_blank" rel="noreferrer">
                Hyperliquid testnet USDC <ExternalLink size={12} />
              </a>
              <div className="text-xs text-text-3">Needs a prior mainnet deposit from the same wallet.</div>
            </li>
          </ul>
        </Card>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Limited mode (degraded mode, T22)

const ACCOUNT_STATES = ["Created", "Opening", "Active", "Closing", "Settled", "Withdrawn", "Failed open"];

/**
 * Close and withdraw straight from chain, with no STRIKE API: reads the account over the network's public RPC and
 * sends the owner's own transactions. Works when the API, the indexer or the engine is unreachable.
 */
export function RescuePage() {
  const { address } = useAccount();
  const openWallet = useWalletModal((s) => s.setOpen);
  const tx = useTxRunner();
  const [account, setAccount] = useState("");
  const [chainId, setChainId] = useState<number>(IS_TESTNET ? 998 : 999);
  const valid = /^0x[0-9a-fA-F]{40}$/.test(account);
  const reads = useReadContracts({
    allowFailure: true,
    contracts: valid
      ? ([
          { chainId: chainId as never, address: account as Address, abi: simAccountAbi, functionName: "state" },
          { chainId: chainId as never, address: account as Address, abi: simAccountAbi, functionName: "owner" },
        ] as const)
      : [],
    query: { enabled: valid, refetchInterval: 6_000 },
  });
  const state = reads.data?.[0]?.result as number | undefined;
  const owner = reads.data?.[1]?.result as string | undefined;
  const mine = Boolean(owner && address && owner.toLowerCase() === address.toLowerCase());
  const run = (fn: "requestClose" | "withdraw", label: string) => tx.run({ chainId, address: account as Address, abi: simAccountAbi as Abi, functionName: fn, args: [], label }).then(() => reads.refetch()).catch(() => undefined);
  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4">
      <PageHeader title="Close or withdraw from chain" lead="Use this when the STRIKE API is unreachable. It reads your position account from the network's public RPC and sends your own transactions. The account address is on the position page and in its receipt." />
      <Card title="Position account">
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5 text-xs text-text-3">
            Network
            <select className="field" value={chainId} onChange={(e) => setChainId(Number(e.target.value))}>
              {(IS_TESTNET ? [998, 99801] : [999, 99901]).map((id) => (
                <option key={id} value={id}>
                  {CHAINS[id]?.name ?? id} ({id})
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1.5 text-xs text-text-3">
            Account address
            <input className="field font-mono" placeholder="0x…" value={account} onChange={(e) => setAccount(e.target.value.trim())} />
          </label>
          {valid && (
            <div className="inset flex flex-col gap-1 p-3 font-mono text-xs">
              <div>State: {state === undefined ? (reads.isLoading ? "reading…" : "not a position account on this network") : ACCOUNT_STATES[state]}</div>
              <div>Owner: {owner ?? "—"}</div>
            </div>
          )}
          {!address ? (
            <button className="btn btn-primary" onClick={() => openWallet(true)}>
              Connect wallet
            </button>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <button className="btn btn-danger" disabled={!mine || !(state === 1 || state === 2) || Boolean(tx.busy)} onClick={() => run("requestClose", "Request close")}>
                Request close
              </button>
              <button className="btn btn-primary" disabled={!mine || !(state === 0 || state === 4 || state === 6) || Boolean(tx.busy)} onClick={() => run("withdraw", "Withdraw")}>
                Withdraw
              </button>
            </div>
          )}
          {valid && owner && address && !mine && <p className="text-xs text-down">This account belongs to {owner}. Only that wallet can close or withdraw.</p>}
          <p className="text-[11px] text-text-3">A close request settles once the engine posts the result; withdraw works once the account reads Settled, Failed open or Created.</p>
        </div>
      </Card>
      {valid && mine && state !== undefined && <HyperliquidEscape chainId={chainId} account={account as Address} state={state} onDone={() => void reads.refetch()} />}
    </div>
  );
}

/** Hyperliquid price rule: 5 significant figures, at most (6 - szDecimals) decimals; returned in CoreWriter units (×1e8). */
function corePx(px: number, szDecimals: number, isBuy: boolean): bigint {
  const maxDec = Math.max(0, 6 - szDecimals);
  const dec = Math.min(maxDec, Math.max(0, 5 - (Math.floor(Math.log10(px)) + 1)));
  const f = 10 ** dec;
  const v = (isBuy ? Math.ceil(px * f) : Math.floor(px * f)) / f;
  return BigInt(Math.round(v * 1e8));
}

interface VenueView {
  positions: Array<{ coin: string; szi: number; asset: number; szDecimals: number; mark: number }>;
  withdrawable: number;
  perp: number;
  spot: number;
}

/**
 * Owner escape for real positions: when the engine has missed its heartbeat (or left the position past expiry),
 * the owner closes the hedge with reduce-only orders, brings the USDC back to HyperEVM and settles, all from
 * their own wallet through the account contract. Needs no STRIKE server.
 */
function HyperliquidEscape({ chainId, account, state, onDone }: { chainId: number; account: Address; state: number; onDone: () => void }) {
  const tx = useTxRunner();
  const live = state === 1 || state === 2 || state === 3;
  const reads = useReadContracts({
    allowFailure: true,
    contracts: [
      { chainId: chainId as never, address: account, abi: hyperAccountAbi, functionName: "engineSilent" },
      { chainId: chainId as never, address: account, abi: hyperAccountAbi, functionName: "coreBalances" },
    ] as const,
    query: { enabled: live, refetchInterval: 6_000 },
  });
  const silent = reads.data?.[0]?.result as boolean | undefined;
  const testnet = chainId === 998;
  const venue = useQuery({
    queryKey: ["hl-escape", chainId, account],
    enabled: live && silent !== undefined,
    refetchInterval: 6_000,
    queryFn: async (): Promise<VenueView> => {
      const base = testnet ? "https://api.hyperliquid-testnet.xyz" : "https://api.hyperliquid.xyz";
      const info = (body: unknown) => fetch(`${base}/info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
      const [ch, sp, mc] = await Promise.all([info({ type: "clearinghouseState", user: account }), info({ type: "spotClearinghouseState", user: account }), info({ type: "metaAndAssetCtxs" })]);
      const universe = mc[0].universe as Array<{ name: string; szDecimals: number }>;
      const ctxs = mc[1] as Array<{ markPx: string }>;
      return {
        positions: (ch.assetPositions as Array<{ position: { coin: string; szi: string } }>)
          .map((p) => {
            const asset = universe.findIndex((u) => u.name === p.position.coin);
            return { coin: p.position.coin, szi: Number(p.position.szi), asset, szDecimals: universe[asset]?.szDecimals ?? 0, mark: Number(ctxs[asset]?.markPx ?? 0) };
          })
          .filter((p) => p.szi !== 0 && p.asset >= 0),
        withdrawable: Number(ch.withdrawable),
        perp: Number(ch.marginSummary.accountValue),
        spot: Number((sp.balances as Array<{ coin: string; total: string }>).find((b) => b.coin === "USDC")?.total ?? 0),
      };
    },
  });
  if (!live || silent === undefined) return null;
  const v = venue.data;
  const send = (functionName: string, args: unknown[], label: string) =>
    tx
      .run({ chainId, address: account, abi: hyperAccountAbi as Abi, functionName, args, label })
      .then(() => {
        onDone();
        void venue.refetch();
        void reads.refetch();
      })
      .catch(() => undefined);
  const pos = v?.positions[0];
  return (
    <Card title="Hyperliquid escape hatch">
      <div className="flex flex-col gap-3 text-[13px]">
        {!silent ? (
          <p className="text-text-2">The engine is running (its heartbeat is recent), so it closes and settles this position itself. These steps unlock if it stays silent for 30 minutes, or 2 hours past expiry.</p>
        ) : (
          <p className="text-warn">The engine has gone silent. You can finish the position yourself, step by step, from your wallet.</p>
        )}
        {v && (
          <div className="inset grid grid-cols-2 gap-1 p-3 font-mono text-xs">
            <div>Hedge: {pos ? `${pos.szi} ${pos.coin}` : "none"}</div>
            <div>Margin: {v.perp.toFixed(2)} USDC</div>
            <div>Spot: {v.spot.toFixed(2)} USDC</div>
            <div>Network: Hyperliquid {testnet ? "testnet" : "mainnet"}</div>
          </div>
        )}
        <div className="grid gap-2 sm:grid-cols-2">
          <button
            className="btn btn-danger"
            disabled={!silent || !pos || Boolean(tx.busy)}
            onClick={() => pos && send("emergencyOrder", [pos.asset, pos.szi < 0, corePx(pos.mark * (pos.szi < 0 ? 1.05 : 0.95), pos.szDecimals, pos.szi < 0), BigInt(Math.round(Math.abs(pos.szi) * 1e8))], "Close the hedge")}
          >
            1 · Close the hedge
          </button>
          <button className="btn btn-secondary" disabled={!silent || !v || Boolean(pos) || v.withdrawable <= 0.000001 || Boolean(tx.busy)} onClick={() => v && send("classTransfer", [BigInt(Math.floor(v.withdrawable * 1e6)), false], "Release margin")}>
            2 · Release margin
          </button>
          <button className="btn btn-secondary" disabled={!silent || !v || v.perp > 0.000001 || v.spot <= 0.000001 || Boolean(tx.busy)} onClick={() => v && send("returnToEvm", [BigInt(Math.floor(v.spot * 1e6 + 1e-6)) * 100n], "Return USDC")}>
            3 · Bring USDC to HyperEVM
          </button>
          <button className="btn btn-primary" disabled={!silent || !v || v.perp > 0.000001 || v.spot > 0.000001 || Boolean(tx.busy)} onClick={() => send("emergencySettle", [], "Settle")}>
            4 · Settle, then withdraw above
          </button>
        </div>
        <p className="text-[11px] text-text-3">The engine fee is refunded in full when you settle this way. Each step is a transaction from your wallet to your own account contract.</p>
      </div>
    </Card>
  );
}
