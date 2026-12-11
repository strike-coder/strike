import type { ReactNode } from "react";
import { ArrowDownToLine, CircleAlert, Clock3, Cpu, FileSignature, Layers, Lock, PlayCircle, Receipt, SquareX, TrendingUp, Wallet } from "lucide-react";
import { explorerTx, CHAINS } from "@strike/chains";
import type { Explained } from "../lib/explain";
import { cx } from "./ui";

const ICONS: Record<Explained["icon"], ReactNode> = {
  account: <Wallet size={13} />,
  sign: <FileSignature size={13} />,
  open: <PlayCircle size={13} />,
  close: <SquareX size={13} />,
  settle: <Receipt size={13} />,
  withdraw: <ArrowDownToLine size={13} />,
  fee: <Lock size={13} />,
  hedge: <TrendingUp size={13} />,
  engine: <Cpu size={13} />,
  stake: <Layers size={13} />,
  wait: <Clock3 size={13} />,
  error: <CircleAlert size={13} />,
};

export interface TimelineEntry {
  key: string;
  ts: number;
  e: Explained;
  chainId?: number;
  txHash?: string;
  simulated?: boolean;
  /** A venue link, e.g. a Hyperliquid fill in its explorer. */
  link?: { href: string; label: string };
}

const time = (ts: number) => {
  const d = new Date(ts * 1000);
  return { day: d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }), hm: d.toISOString().slice(11, 16) };
};

/** Vertical event list with a rail, an icon per event and a link to the transaction when there is one. */
export function Timeline({ items, dense }: { items: TimelineEntry[]; dense?: boolean }) {
  return (
    <ol className="relative">
      {items.map((it, i) => {
        const t = time(it.ts);
        const prev = i > 0 ? time(items[i - 1]!.ts).day : null;
        const tone = it.e.tone;
        return (
          <li key={it.key} className={cx("relative flex gap-3", dense ? "pb-3" : "pb-4", i === items.length - 1 && "pb-0")}>
            {i < items.length - 1 && <span className="absolute left-[13px] top-7 bottom-0 w-px bg-line" aria-hidden />}
            <span
              className={cx(
                "relative z-[1] flex h-7 w-7 shrink-0 items-center justify-center rounded-full border",
                tone === "up" && "border-up/40 bg-up/10 text-up",
                tone === "down" && "border-down/40 bg-down/10 text-down",
                tone === "warn" && "border-warn/40 bg-warn/10 text-warn",
                tone === "neutral" && "border-line-strong bg-bg-inset text-text",
                tone === "muted" && "border-line bg-bg-inset text-text-3",
              )}
            >
              {ICONS[it.e.icon]}
            </span>
            <div className="min-w-0 flex-1 pt-0.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className={cx("text-[13px]", tone === "muted" ? "text-text-2" : "text-text")}>{it.e.title}</span>
                <span className="num shrink-0 text-[11px] text-text-3">
                  {prev !== t.day && <span className="mr-1.5">{t.day}</span>}
                  {t.hm} UTC
                </span>
              </div>
              {(it.e.detail || it.txHash || it.link) && (
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[12px] text-text-3">
                  {it.e.detail && <span className="tabular-nums">{it.e.detail}</span>}
                  {it.txHash && it.chainId && (
                    <a href={explorerTx(it.chainId, it.txHash)} target="_blank" rel="noreferrer" className="text-text-2 underline decoration-white/20 underline-offset-2 hover:text-text">
                      view on {CHAINS[it.chainId]?.name?.replace(" Testnet", "") ?? "explorer"}
                    </a>
                  )}
                  {it.link && (
                    <a href={it.link.href} target="_blank" rel="noreferrer" className="text-text-2 underline decoration-white/20 underline-offset-2 hover:text-text">
                      {it.link.label}
                    </a>
                  )}
                  {it.simulated && <span className="rounded bg-warn/10 px-1 text-[10px] text-warn">simulated</span>}
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
