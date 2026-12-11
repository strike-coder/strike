import { useEffect, useRef, type ReactNode } from "react";
import { Check, Copy, ExternalLink, Info, Wallet, X } from "lucide-react";
import { useWalletModal } from "../lib/hooks";
import { tokenLogo } from "../lib/tokens";
import { explorerAddress } from "@strike/chains";
import { fmtAgo, shortAddress } from "@strike/core";
import { useCopy } from "../lib/hooks";

export function cx(...c: Array<string | false | null | undefined>) {
  return c.filter(Boolean).join(" ");
}

export function Badge({ tone = "neutral", children, title }: { tone?: "neutral" | "accent" | "up" | "down" | "warn" | "sim"; children: ReactNode; title?: string }) {
  const tones: Record<string, string> = {
    neutral: "bg-white/5 text-text-2 border-line",
    accent: "bg-accent-soft text-accent border-accent/30",
    up: "bg-up/10 text-up border-up/30",
    down: "bg-down/10 text-down border-down/30",
    warn: "bg-warn/10 text-warn border-warn/30",
    sim: "bg-warn/10 text-warn border-warn/40",
  };
  return (
    <span title={title} className={cx("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[11px] uppercase tracking-wider", tones[tone])}>
      {children}
    </span>
  );
}

export const SimBadge = () => (
  <Badge tone="sim" title="Produced by the simulated hedge engine on testnet, not a venue fill">
    Simulated
  </Badge>
);

const STATE_TONE: Record<string, "neutral" | "accent" | "up" | "down" | "warn"> = {
  created: "neutral",
  opening: "accent",
  active: "up",
  closing: "warn",
  settled: "neutral",
  withdrawn: "neutral",
  "failed-open": "down",
};
export const StateChip = ({ state }: { state: string }) => <Badge tone={STATE_TONE[state] ?? "neutral"}>{state.replace("-", " ")}</Badge>;

export function Direction({ side }: { side: "call" | "put" | string }) {
  return side === "call" ? <span className="font-medium text-up">↑ Up · call</span> : <span className="font-medium text-down">↓ Down · put</span>;
}

export function Card({ title, eyebrow, right, children, className }: { title?: ReactNode; eyebrow?: string; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx("card", className)}>
      {(title || eyebrow || right) && (
        <header className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div>
            {eyebrow && <div className="eyebrow mb-1">{eyebrow}</div>}
            {title && <h2 className="text-[15px] font-medium text-text">{title}</h2>}
          </div>
          {right}
        </header>
      )}
      {/* A table runs edge to edge: its header band and row lines meet the card's borders. */}
      <div className="p-5 has-[>table.table]:overflow-x-auto has-[>table.table]:p-0">{children}</div>
    </section>
  );
}

export function WindowCard({ title, status, children }: { title: string; status?: ReactNode; children: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-[var(--radius-card)] border border-line bg-bg-raised">
      <div className="flex items-center gap-3 border-b border-line bg-bg-inset px-4 py-2.5">
        <span className="flex gap-1.5">
          <i className="h-2.5 w-2.5 rounded-full bg-white/10" />
          <i className="h-2.5 w-2.5 rounded-full bg-white/10" />
          <i className="h-2.5 w-2.5 rounded-full bg-white/10" />
        </span>
        <span className="font-mono text-xs text-text-2">{title}</span>
        <span className="ml-auto">{status}</span>
      </div>
      <div className="p-4">{children}</div>
    </div>
  );
}

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: "up" | "down" | "warn" }) {
  return (
    <div className="card p-4">
      <div className="eyebrow">{label}</div>
      <div className={cx("num mt-2 text-xl", tone === "up" && "text-up", tone === "down" && "text-down", tone === "warn" && "text-warn")}>{value}</div>
      {sub && <div className="mt-1 text-xs text-text-3">{sub}</div>}
    </div>
  );
}

export function Row({ label, value, hint }: { label: ReactNode; value: ReactNode; hint?: string }) {
  return (
    <div className="flex items-center justify-between gap-4 py-1.5 text-sm">
      <span className="flex items-center gap-1 text-text-2" title={hint}>
        {label}
        {hint && <Info size={12} className="text-text-3" />}
      </span>
      <span className="num text-right text-text">{value}</span>
    </div>
  );
}

export function Segmented<T extends string | number>({ value, options, onChange, label, full }: { value: T; options: Array<{ value: T; label: ReactNode; disabled?: boolean }>; onChange: (v: T) => void; label: string; full?: boolean }) {
  return (
    <div role="radiogroup" aria-label={label} className={cx("rounded-[var(--radius-control)] border border-line bg-bg-inset p-1", full ? "grid auto-cols-fr grid-flow-col" : "inline-flex")}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          role="radio"
          aria-checked={o.value === value}
          disabled={o.disabled}
          onClick={() => onChange(o.value)}
          className={cx("h-8 rounded-md px-3 text-sm transition-colors disabled:opacity-40", o.value === value ? "bg-white/10 text-text" : "text-text-2 hover:text-text")}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Address({ address, chainId, short = true }: { address: string | null | undefined; chainId?: number; short?: boolean }) {
  const { copied, copy } = useCopy();
  if (!address) return <span className="text-text-3">—</span>;
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-xs">
      <span title={address}>{short ? shortAddress(address) : address}</span>
      <button aria-label="Copy address" className="text-text-3 hover:text-text" onClick={() => copy(address)}>
        {copied === address ? <Check size={13} /> : <Copy size={13} />}
      </button>
      {chainId && (
        <a aria-label="Open in explorer" className="text-text-3 hover:text-text" href={explorerAddress(chainId, address)} target="_blank" rel="noreferrer">
          <ExternalLink size={13} />
        </a>
      )}
    </span>
  );
}

export function Fresh({ asOf, staleAfter = 60, source }: { asOf: number | null | undefined; staleAfter?: number; source?: string }) {
  if (!asOf) return null;
  const age = Date.now() / 1000 - asOf;
  return (
    <span className={cx("font-mono text-[11px]", age > staleAfter ? "text-warn" : "text-text-3")} title={source ? `Source: ${source}` : undefined}>
      {age > staleAfter ? "stale · " : ""}
      {fmtAgo(asOf)}
    </span>
  );
}

export const Skeleton = ({ className }: { className?: string }) => <div className={cx("skeleton h-4", className)} />;

export function Empty({ title, body, action, icon }: { title: string; body?: ReactNode; action?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
      {icon && <div className="mb-2 flex h-12 w-12 items-center justify-center rounded-2xl border border-line bg-bg-inset text-text-2">{icon}</div>}
      <div className="text-[15px] text-text">{title}</div>
      {body && <p className="max-w-md text-sm text-text-2">{body}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function ErrorNote({ error, retry }: { error: unknown; retry?: () => void }) {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    <div className="rounded-[var(--radius-control)] border border-down/30 bg-down/5 p-3 text-sm text-down">
      {msg}
      {retry && (
        <button className="ml-2 underline" onClick={retry}>
          Try again
        </button>
      )}
    </div>
  );
}

export function Callout({ tone = "accent", children }: { tone?: "accent" | "warn"; children: ReactNode }) {
  return <div className={cx("rounded-[var(--radius-control)] border p-3 text-sm", tone === "warn" ? "border-warn/30 bg-warn/5 text-warn" : "border-accent/30 bg-accent-soft text-text")}>{children}</div>;
}

/** Page title with a one-line explanation of what the page is for, and an optional action on the right. */
export function PageHeader({ title, lead, right, eyebrow }: { title: ReactNode; lead?: ReactNode; right?: ReactNode; eyebrow?: ReactNode }) {
  return (
    <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div className="max-w-2xl">
        {eyebrow && <div className="eyebrow mb-2">{eyebrow}</div>}
        <h1 className="text-[26px] font-medium tracking-[-0.02em] text-text">{title}</h1>
        {lead && <p className="mt-2 text-[15px] leading-6 text-text-2">{lead}</p>}
      </div>
      {right && <div className="shrink-0">{right}</div>}
    </header>
  );
}

/** Three short "how it works" points shown above a feature. */
export function Explainer({ items }: { items: Array<{ title: string; body: ReactNode; icon?: ReactNode }> }) {
  return (
    <div className="grid gap-px overflow-hidden rounded-[var(--radius-card)] border border-line bg-line sm:grid-cols-3">
      {items.map((it, i) => (
        <div key={it.title} className="flex gap-3 bg-bg-raised p-4">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-white/15 font-mono text-[11px] text-text">{it.icon ?? `0${i + 1}`}</span>
          <div>
            <div className="text-sm text-text">{it.title}</div>
            <p className="mt-1 text-[13px] leading-5 text-text-2">{it.body}</p>
          </div>
        </div>
      ))}
    </div>
  );
}

/** Modal dialog: Escape and the backdrop close it, focus moves inside, the page behind stops scrolling. */
export function Dialog({ open, onClose, title, subtitle, right, children, footer, wide }: { open: boolean; onClose: () => void; title: ReactNode; subtitle?: ReactNode; right?: ReactNode; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    panel.current?.focus();
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 backdrop-blur-sm sm:items-center sm:p-4" onClick={onClose}>
      <div
        ref={panel}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === "string" ? title : undefined}
        onClick={(e) => e.stopPropagation()}
        className={cx("flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-[var(--radius-card)] border border-line bg-bg-raised shadow-2xl outline-none sm:rounded-[var(--radius-card)]", wide ? "sm:max-w-[640px]" : "sm:max-w-[520px]")}
      >
        <header className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-[17px] font-medium text-text">{title}</h2>
            {subtitle && <div className="mt-0.5 text-sm text-text-2">{subtitle}</div>}
          </div>
          <div className="flex items-center gap-3">
            {right}
            <button aria-label="Close" className="text-text-3 hover:text-text" onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <footer className="border-t border-line bg-bg-inset/60 px-5 py-4">{footer}</footer>}
      </div>
    </div>
  );
}

/** Small on/off switch. */
export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx("relative h-6 w-10 shrink-0 rounded-full border transition-colors disabled:opacity-40", checked ? "border-white/40 bg-white/80" : "border-line bg-bg-inset")}
    >
      <span className={cx("absolute top-0.5 h-[18px] w-[18px] rounded-full transition-[left,background]", checked ? "left-[19px] bg-bg" : "left-0.5 bg-text-3")} />
    </button>
  );
}

/** Shown where a page needs a wallet: says what the page is for, then one button. */
export function ConnectPrompt({ title, body, icon }: { title: string; body: ReactNode; icon?: ReactNode }) {
  const open = useWalletModal((st) => st.setOpen);
  return (
    <div className="card relative overflow-hidden">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(60%_80%_at_50%_0%,rgb(255_255_255/0.05),transparent_70%)]" />
      <Empty icon={icon ?? <Wallet size={20} />} title={title} body={body} action={<button className="btn btn-primary" onClick={() => open(true)}>Connect wallet</button>} />
    </div>
  );
}

/** A market's official logo as a round badge; falls back to its ticker letters. */
export function TokenIcon({ symbol, size = 24, className }: { symbol: string | null | undefined; size?: number; className?: string }) {
  const src = symbol ? tokenLogo(symbol) : null;
  return src ? (
    <img src={src} alt="" width={size} height={size} loading="lazy" decoding="async" draggable={false} className={cx("shrink-0 rounded-full ring-1 ring-white/10", className)} style={{ width: size, height: size }} />
  ) : (
    <span className={cx("inline-flex shrink-0 items-center justify-center rounded-full bg-bg-inset font-mono text-[10px] text-text-2 ring-1 ring-white/10", className)} style={{ width: size, height: size }}>
      {(symbol ?? "·").slice(0, 3)}
    </span>
  );
}

/** Market logo with a direction arrow: a quick visual anchor in lists. */
export function MarketGlyph({ market, side, size = 36 }: { market: string; side?: "call" | "put" | string; size?: number }) {
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      <TokenIcon symbol={market} size={size} />
      {side && (
        <span className={cx("absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full border-2 border-bg-raised text-[9px] font-bold leading-none", side === "call" ? "bg-up text-bg" : "bg-down text-bg")}>
          {side === "call" ? "↑" : "↓"}
        </span>
      )}
    </span>
  );
}

const PILL: Record<string, { label: string; dot: string; cls: string }> = {
  created: { label: "Waiting for deposit", dot: "bg-text-3", cls: "text-text-2" },
  opening: { label: "Opening", dot: "bg-accent animate-pulse", cls: "text-text" },
  active: { label: "Open", dot: "bg-up animate-pulse", cls: "text-up" },
  closing: { label: "Closing", dot: "bg-warn animate-pulse", cls: "text-warn" },
  settled: { label: "Ready to withdraw", dot: "bg-warn", cls: "text-warn" },
  withdrawn: { label: "Closed", dot: "bg-text-3", cls: "text-text-2" },
  "failed-open": { label: "Did not open", dot: "bg-down", cls: "text-down" },
};
/** Position state in plain words with a status dot. */
export function StatusPill({ state }: { state: string }) {
  const p = PILL[state] ?? { label: state, dot: "bg-text-3", cls: "text-text-2" };
  return (
    <span className={cx("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-line bg-bg-inset px-2.5 py-1 text-[12px]", p.cls)}>
      <span className={cx("h-1.5 w-1.5 rounded-full", p.dot)} />
      {p.label}
    </span>
  );
}

/** Horizontal meter for how much of the loss budget is used, with the engine's 70/90/97% marks. */
export function RiskMeter({ pct, compact }: { pct: number; compact?: boolean }) {
  const v = Math.max(0, Math.min(100, pct));
  return (
    <div className="w-full">
      <div className={cx("relative rounded-full bg-white/[0.06]", compact ? "h-1.5" : "h-2")}>
        <div className={cx("absolute inset-y-0 left-0 rounded-full transition-[width]", v >= 90 ? "bg-down" : v >= 70 ? "bg-warn" : "bg-white/70")} style={{ width: `${Math.max(v, 1.5)}%` }} />
        {!compact && [70, 90, 97].map((b) => <i key={b} className="absolute -top-1 h-4 w-px bg-white/25" style={{ left: `${b}%` }} />)}
      </div>
    </div>
  );
}
