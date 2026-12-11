import { FundsLink } from "../components/funds";
import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useAccount, useReadContracts } from "wagmi";
import { erc20Abi, formatEther, parseEther, type Abi, type Address } from "viem";
import { Check, Coins, Gift, Percent, Timer } from "lucide-react";
import { stakingAbi } from "@strike/chains/abis";
import { fmtDuration, fmtUnits, fmtUsd, fmtUtc } from "@strike/core";
import type { ChainId } from "../lib/wagmi";
import { api } from "../lib/api";
import { useAppConfig, useNow, useTxRunner } from "../lib/hooks";
import { Callout, ConnectPrompt, cx, Explainer, PageHeader, Segmented, Skeleton } from "../components/ui";

interface Overview {
  enabled: boolean;
  overview: null | {
    contract: { address: Address; chainId: number };
    totalStaked: number;
    cooldownSec: number;
    tiers: Array<{ tier: number; minStake: number; discountPct: number }>;
    streams: Record<string, { perSecond: number; finish: number; remaining: number }>;
    usdcPaidToStakers: number;
  };
  asOf: number;
}

type Acc = readonly [bigint, bigint, bigint, number, bigint, bigint, bigint];
const toNum = (v: bigint) => Number(formatEther(v));

export function StakePage() {
  const { data: cfg } = useAppConfig();
  const { address } = useAccount();
  const now = useNow();
  const tx = useTxRunner();
  const [mode, setMode] = useState<"stake" | "unstake">("stake");
  const [amount, setAmount] = useState("");
  const { data: ov } = useQuery({ queryKey: ["stake-overview"], queryFn: () => api<Overview>("/stake/overview"), refetchInterval: 15_000 });
  const s = ov?.overview;
  const token = cfg?.manifest.tokens.strike.address as Address | undefined;
  const reads = useReadContracts({
    allowFailure: true,
    contracts:
      s && address && token
        ? [
            { chainId: s.contract.chainId as ChainId, address: s.contract.address, abi: stakingAbi, functionName: "account", args: [address] },
            { chainId: s.contract.chainId as ChainId, address: token, abi: erc20Abi, functionName: "balanceOf", args: [address] },
            { chainId: s.contract.chainId as ChainId, address: token, abi: erc20Abi, functionName: "allowance", args: [address, s.contract.address] },
          ]
        : [],
    query: { enabled: Boolean(s && address), refetchInterval: 6_000 },
  });
  const acc = reads.data?.[0]?.result as Acc | undefined;
  const bal = (reads.data?.[1]?.result as bigint | undefined) ?? 0n;
  const allowance = (reads.data?.[2]?.result as bigint | undefined) ?? 0n;

  if (!ov) return <Skeleton className="h-64" />;
  if (!ov.enabled || !s) return <Callout>Staking opens when the STRIKE token launches. Stake STRIKE for a discount on the engine fee and a share of engine fees paid in USDC.</Callout>;

  const sym = cfg?.manifest.tokens.strike.symbol ?? "STRIKE";
  const step = async (fn: string, args: unknown[], label: string) => {
    await tx.run({ chainId: s.contract.chainId as ChainId, address: s.contract.address, abi: stakingAbi as Abi, functionName: fn, args, label }).catch(() => undefined);
    await reads.refetch();
  };
  const amt = (() => {
    try {
      return amount ? parseEther(amount) : 0n;
    } catch {
      return 0n;
    }
  })();
  const staked = acc ? toNum(acc[0]) : 0;
  const cooling = acc ? toNum(acc[1]) : 0;
  const readyAt = acc ? Number(acc[2]) : 0;
  const tier = acc ? Number(acc[3]) : 0;
  const rewards = { usdc: acc ? Number(acc[4]) / 1e6 : 0, incentive: acc ? toNum(acc[5]) : 0, fees: acc ? toNum(acc[6]) : 0 };
  const hasRewards = rewards.usdc > 0 || rewards.incentive > 0 || rewards.fees > 0;
  const wallet = toNum(bal);
  const tiers = s.tiers;
  const discountOf = (t: number) => (t ? (tiers[t - 1]?.discountPct ?? 0) : 0);
  const tierFor = (x: number) => tiers.reduce((t, row) => (x >= row.minStake ? row.tier : t), 0);
  const after = mode === "stake" ? staked + Number(amount || 0) : Math.max(0, staked - Number(amount || 0));
  const afterTier = amount ? tierFor(after) : tier;
  const next = tiers.find((t) => t.minStake > staked);
  const ready = cooling > 0 && readyAt <= now;
  const stake = async () => {
    if (!token) return;
    if (allowance < amt) await tx.run({ chainId: s.contract.chainId as ChainId, address: token, abi: erc20Abi as Abi, functionName: "approve", args: [s.contract.address, amt], label: `Approve ${sym}` }).catch(() => undefined);
    await step("stake", [amt], "Stake");
    setAmount("");
  };
  const max = mode === "stake" ? wallet : staked;
  const bad = mode === "stake" ? amt > bal : Number(amount) > staked;

  const explainer = (
    <Explainer
      items={[
        { icon: <Coins size={14} />, title: "Earn USDC", body: `20% of every engine fee goes to stakers, plus a launch incentive paid in ${sym}.` },
        { icon: <Percent size={14} />, title: "Trade for less", body: "Higher tiers cut the engine fee on your positions." },
        { icon: <Timer size={14} />, title: "Unstake with a cooldown", body: `Unstaked ${sym} waits ${fmtDuration(s.cooldownSec)} before you can withdraw it, with no rewards meanwhile.` },
      ]}
    />
  );

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Stake" lead={`Stake ${sym} to earn a share of engine fees in USDC and to pay less when you trade.`} />
      {explainer}
      <section>
        <div className="eyebrow mb-3">Staking across STRIKE</div>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Fact label="Total staked" value={`${fmtUnits(s.totalStaked)} ${sym}`} />
          <Fact label="USDC paid to stakers" value={fmtUsd(s.usdcPaidToStakers)} sub="20% of engine fees" />
          <Fact label="Launch incentive left" value={`${fmtUnits(s.streams.launchIncentive?.remaining ?? 0)} ${sym}`} sub={s.streams.launchIncentive?.finish ? `until ${fmtUtc(s.streams.launchIncentive.finish).slice(0, 10)}` : undefined} />
          <Fact label="Unstake wait" value={fmtDuration(s.cooldownSec)} sub="test value" />
        </div>
      </section>

      {!address ? (
        <ConnectPrompt icon={<Coins size={20} />} title="Connect a wallet to stake" body={`You will see your ${sym} balance, your tier and what you have earned.`} />
      ) : (
        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_400px] lg:grid-rows-[auto_1fr]">
            {/* Your position in the tier ladder */}
            <section className="card relative overflow-hidden p-5 sm:p-6 lg:col-start-1 lg:row-start-1">
              <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(70%_90%_at_0%_0%,rgb(255_255_255/0.05),transparent_65%)]" />
              <div className="relative flex flex-wrap items-start justify-between gap-4">
                <div>
                  <div className="text-[12px] text-text-3">You have staked</div>
                  <div className="num mt-1 text-[34px] font-medium leading-tight tracking-tight">
                    {fmtUnits(staked)} <span className="text-[18px] text-text-2">{sym}</span>
                  </div>
                  <div className="mt-1 text-[13px] text-text-2">
                    {tier ? (
                      <>
                        Tier {tier} · you pay <span className="text-up">{discountOf(tier)}% less</span> on engine fees
                      </>
                    ) : (
                      "No tier yet"
                    )}
                  </div>
                </div>
                <div className="sm:text-right">
                  <div className="text-[12px] text-text-3">In your wallet</div>
                  <div className="num mt-1 text-[17px] text-text">
                    {fmtUnits(wallet)} {sym}
                  </div>
                  {wallet === 0 && (
                    <FundsLink what="token" symbol={sym} className="text-[12px] text-text underline decoration-white/30 underline-offset-2" />
                  )}
                </div>
              </div>
              <TierLadder tiers={tiers} staked={staked} preview={amount && !bad ? after : null} sym={sym} />
              <p className="relative mt-3 text-[13px] text-text-2">
                {next ? (
                  <>
                    Stake <span className="num text-text">{fmtUnits(next.minStake - staked)} {sym}</span> more to reach Tier {next.tier} and pay {next.discountPct}% less.
                  </>
                ) : (
                  "You are on the top tier."
                )}
                <span className="block text-[12px] text-text-3">Tier thresholds are test values.</span>
              </p>
            </section>

          {/* Action */}
          <aside className="flex flex-col gap-5 lg:sticky lg:top-[116px] lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:self-start">
            <section className="card overflow-hidden">
              <header className="border-b border-line p-3">
                <Segmented
                  full
                  label="Action"
                  value={mode}
                  onChange={(m) => {
                    setMode(m);
                    setAmount("");
                  }}
                  options={[
                    { value: "stake", label: "Stake" },
                    { value: "unstake", label: "Unstake" },
                  ]}
                />
              </header>
              <div className="flex flex-col gap-4 p-5">
                <div>
                  <div className="mb-1.5 flex justify-between text-[12px] text-text-3">
                    <span>Amount</span>
                    <span className="num">
                      {mode === "stake" ? "Wallet" : "Staked"}: {fmtUnits(max)} {sym}
                    </span>
                  </div>
                  <div className="relative">
                    <input className="field pr-20 text-[16px]" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} placeholder="0" aria-label={`Amount of ${sym}`} />
                    <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 font-mono text-[12px] text-text-3">{sym}</span>
                  </div>
                  <div className="mt-2 grid grid-cols-4 gap-1.5">
                    {[25, 50, 75, 100].map((pc) => (
                      <button
                        key={pc}
                        type="button"
                        disabled={max === 0}
                        onClick={() => setAmount(pc === 100 ? formatEther(mode === "stake" ? bal : (acc?.[0] ?? 0n)) : String(Number(((max * pc) / 100).toFixed(4))))}
                        className="rounded-[var(--radius-control)] border border-line bg-bg-inset py-1.5 font-mono text-[12px] text-text-2 hover:text-text disabled:opacity-40"
                      >
                        {pc === 100 ? "Max" : `${pc}%`}
                      </button>
                    ))}
                  </div>
                </div>

                {amount && !bad && afterTier !== tier && (
                  <div className={cx("rounded-[var(--radius-control)] border px-3 py-2.5 text-[13px]", afterTier > tier ? "border-up/30 bg-up/5 text-up" : "border-warn/30 bg-warn/5 text-warn")}>
                    {afterTier > tier ? `This moves you to Tier ${afterTier}: ${discountOf(afterTier)}% off fees.` : `This drops you to ${afterTier ? `Tier ${afterTier}` : "no tier"} once the unstake starts.`}
                  </div>
                )}
                {bad && <p className="text-[12px] text-warn">That is more than you have {mode === "stake" ? "in your wallet" : "staked"}.</p>}

                {mode === "stake" ? (
                  <button className="btn btn-primary h-11" disabled={!amt || bad || Boolean(tx.busy)} onClick={stake}>
                    {allowance < amt && amt > 0n ? `Approve and stake` : "Stake"}
                  </button>
                ) : (
                  <button className="btn btn-primary h-11" disabled={!amt || bad || Boolean(tx.busy)} onClick={() => step("requestUnstake", [amt], "Request unstake").then(() => setAmount(""))}>
                    Start unstaking
                  </button>
                )}
                <p className="text-[12px] leading-5 text-text-3">
                  {mode === "stake"
                    ? "Rewards start right away. Your tier applies to positions you open from now on."
                    : `Unstaking takes ${fmtDuration(s.cooldownSec)}. The amount earns nothing and gives no tier meanwhile; a new request restarts the wait for the whole amount.`}
                </p>
              </div>
            </section>

            {cooling > 0 && (
              <section className="card p-5">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[12px] text-text-3">Unstaking</div>
                    <div className="num mt-0.5 text-[17px]">
                      {fmtUnits(cooling)} {sym}
                    </div>
                    <div className="text-[12px] text-text-3">{ready ? "Ready to withdraw" : `Ready in ${fmtDuration(readyAt - now)}`}</div>
                  </div>
                  <button className="btn btn-primary" disabled={!ready || Boolean(tx.busy)} onClick={() => step("withdraw", [], "Withdraw")}>
                    Withdraw
                  </button>
                </div>
              </section>
            )}
          </aside>
            {/* Rewards */}
            <section className="card p-5 sm:p-6 lg:col-start-1 lg:row-start-2 lg:self-start">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <span className="flex h-9 w-9 items-center justify-center rounded-full border border-line bg-bg-inset text-text-2">
                    <Gift size={16} />
                  </span>
                  <div>
                    <h2 className="text-[15px] font-medium">Rewards to claim</h2>
                    <p className="text-[12px] text-text-3">They build up every second while you are staked.</p>
                  </div>
                </div>
                <button className="btn btn-primary" disabled={!hasRewards || Boolean(tx.busy)} onClick={() => step("claim", [], "Claim rewards")}>
                  Claim all
                </button>
              </div>
              <div className={cx("mt-4 grid gap-3", rewards.fees > 0 ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
                <Reward label="Share of engine fees" value={fmtUsd(rewards.usdc)} unit="USDC" />
                <Reward label="Launch incentive" value={fmtUnits(rewards.incentive)} unit={sym} />
                {/* Left over from the retired STRIKE fee payment; shown only while some is still unclaimed. */}
                {rewards.fees > 0 && <Reward label={`Earlier ${sym} fee share`} value={fmtUnits(rewards.fees)} unit={sym} />}
              </div>
            </section>
        </div>
      )}


    </div>
  );
}

function TierLadder({ tiers, staked, preview, sym }: { tiers: Array<{ tier: number; minStake: number; discountPct: number }>; staked: number; preview: number | null; sym: string }) {
  // Equal-width segments between thresholds, so small tiers stay visible next to large ones.
  const stops = [0, ...tiers.map((t) => t.minStake)];
  const pos = (x: number) => {
    const i = stops.findIndex((v, k) => k === stops.length - 1 || x < stops[k + 1]!);
    const lo = stops[i]!;
    const hi = stops[i + 1] ?? lo * 1.6;
    const frac = Math.min(1, (x - lo) / Math.max(1, hi - lo));
    return Math.min(100, ((i + frac) / (stops.length - 1 + 0.6)) * 100);
  };
  const cur = pos(staked);
  return (
    <div className="relative mt-6">
      <div className="relative h-2 rounded-full bg-white/[0.06]">
        {preview !== null && <div className="absolute inset-y-0 left-0 rounded-full bg-white/20" style={{ width: `${pos(preview)}%` }} />}
        <div className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-white/40 to-white" style={{ width: `${Math.max(cur, 1)}%` }} />
        <span className="absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-bg bg-white shadow-[0_0_0_4px_rgb(255_255_255/0.08)]" style={{ left: `${Math.max(cur, 1)}%` }} />
      </div>
      <div className="mt-4 grid grid-cols-3 gap-2 sm:hidden">
        {tiers.map((t) => (
          <div key={t.tier} className={cx("rounded-[var(--radius-control)] border px-2 py-1.5 text-center", staked >= t.minStake ? "border-white/25 text-text" : "border-line text-text-3")}>
            <div className="text-[12px]">Tier {t.tier} · −{t.discountPct}%</div>
            <div className="num text-[10px] text-text-3">{fmtUnits(t.minStake)}</div>
          </div>
        ))}
      </div>
      <div className="relative mt-3 hidden h-12 sm:block">
        {tiers.map((t) => {
          const reached = staked >= t.minStake;
          return (
            <div key={t.tier} className="absolute -translate-x-1/2 text-center" style={{ left: `${pos(t.minStake)}%` }}>
              <div className={cx("mx-auto -mt-[22px] mb-1.5 h-2.5 w-px", reached ? "bg-white/70" : "bg-white/25")} />
              <div className={cx("flex items-center justify-center gap-1 whitespace-nowrap text-[12px]", reached ? "text-text" : "text-text-3")}>
                {reached && <Check size={11} />} Tier {t.tier} · −{t.discountPct}%
              </div>
              <div className="num whitespace-nowrap text-[11px] text-text-3">
                {fmtUnits(t.minStake)} {sym}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Reward({ label, value, unit }: { label: string; value: string; unit: string }) {
  return (
    <div className="inset px-3.5 py-3">
      <div className="text-[12px] text-text-3">{label}</div>
      <div className="num mt-1 text-[17px] text-text">
        {value} <span className="text-[12px] text-text-3">{unit === "USDC" ? "" : unit}</span>
      </div>
    </div>
  );
}

function Fact({ label, value, sub }: { label: string; value: ReactNode; sub?: string }) {
  return (
    <div className="rounded-[var(--radius-card)] border border-line px-4 py-3">
      <div className="text-[12px] text-text-3">{label}</div>
      <div className="num mt-1 text-[15px] text-text">{value}</div>
      {sub && <div className="text-[11px] text-text-3">{sub}</div>}
    </div>
  );
}
