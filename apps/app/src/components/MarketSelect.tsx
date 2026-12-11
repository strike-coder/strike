import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { fmtPrice, fmtSigned } from "@strike/core";
import type { MarketRow } from "../lib/api";
import { CATEGORY_LABEL, TOKENS, tokenName, type TokenCategory } from "../lib/tokens";
import { cx, TokenIcon } from "./ui";

type Cat = TokenCategory | "all";
const CATS: Cat[] = ["all", "major", "l1", "defi", "ai", "meme"];

const pct = (v: number | null) => (v === null ? "—" : fmtSigned(v, (x) => `${x.toFixed(2)}%`));

/** Searchable market picker: type to filter by ticker or name, arrows to move, Enter to pick, Esc to close. */
export function MarketSelect({ value, markets, onChange }: { value: string; markets: MarketRow[]; onChange: (symbol: string) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cat, setCat] = useState<Cat>("all");
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();
  const current = markets.find((m) => m.symbol === value);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return markets.filter((m) => {
      const t = TOKENS[m.symbol];
      if (cat !== "all" && t?.category !== cat) return false;
      if (!q) return true;
      return m.symbol.toLowerCase().includes(q) || (t?.name ?? "").toLowerCase().includes(q);
    });
  }, [markets, query, cat]);

  // Open with the current market highlighted; reset the search each time.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCat("all");
    const i = markets.findIndex((m) => m.symbol === value);
    setActive(Math.max(0, i));
    requestAnimationFrame(() => input.current?.focus());
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setActive(0), [query, cat]);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [open]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const pick = (s: string) => {
    onChange(s);
    setOpen(false);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") (e.preventDefault(), setActive((i) => Math.min(shown.length - 1, i + 1)));
    else if (e.key === "ArrowUp") (e.preventDefault(), setActive((i) => Math.max(0, i - 1)));
    else if (e.key === "Home") (e.preventDefault(), setActive(0));
    else if (e.key === "End") (e.preventDefault(), setActive(shown.length - 1));
    else if (e.key === "Enter" && shown[active]) (e.preventDefault(), pick(shown[active]!.symbol));
    else if (e.key === "Escape") (e.preventDefault(), setOpen(false));
  };

  return (
    <div className="relative" ref={root}>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cx("flex items-center gap-2.5 rounded-[var(--radius-control)] border px-2.5 py-1.5 text-left transition-colors", open ? "border-white/30 bg-white/[0.06]" : "border-line bg-bg-inset hover:border-line-strong")}
      >
        <TokenIcon symbol={value} size={30} />
        <span className="min-w-0">
          <span className="block text-[15px] font-medium leading-5 text-text">{value}-USD</span>
          <span className="block max-w-[150px] truncate text-[11px] leading-4 text-text-3">{tokenName(value)}</span>
        </span>
        <ChevronDown size={16} className={cx("ml-1 text-text-3 transition-transform", open && "rotate-180")} />
      </button>

      {open && <div className="fixed inset-0 z-[60] bg-black/60 sm:hidden" onClick={() => setOpen(false)} aria-hidden />}
      {open && (
        // Phones: a bottom sheet above the sticky trade bar. Larger screens: a dropdown under the button.
        <div className="fixed inset-x-0 bottom-0 z-[61] overflow-hidden rounded-t-[var(--radius-card)] border border-line-strong bg-bg-raised shadow-[0_24px_60px_-12px_rgb(0_0_0/0.7)] sm:absolute sm:inset-x-auto sm:bottom-auto sm:left-0 sm:top-[calc(100%+8px)] sm:z-50 sm:w-[440px] sm:rounded-[var(--radius-card)]">
          <div className="mx-auto mt-2 h-1 w-10 rounded-full bg-white/20 sm:hidden" aria-hidden />
          <div className="border-b border-line p-3">
            <label className="relative block">
              <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-3" />
              <input
                ref={input}
                role="combobox"
                aria-expanded
                aria-controls={`${id}-list`}
                aria-activedescendant={shown[active] ? `${id}-${shown[active]!.symbol}` : undefined}
                aria-label="Search markets"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={onKey}
                placeholder={`Search ${markets.length} markets`}
                className="field !pl-9 !pr-9"
              />
              {query && (
                <button type="button" aria-label="Clear search" onClick={() => (setQuery(""), input.current?.focus())} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-text-3 hover:text-text">
                  <X size={14} />
                </button>
              )}
            </label>
            <div className="mt-2.5 flex gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none]">
              {CATS.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setCat(c)}
                  className={cx("shrink-0 rounded-full border px-2.5 py-1 text-[12px] transition-colors", cat === c ? "border-white/30 bg-white/10 text-text" : "border-line text-text-2 hover:text-text")}
                >
                  {CATEGORY_LABEL[c]}
                </button>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-[1fr_auto_72px] gap-3 border-b border-line px-4 py-2 text-[11px] uppercase tracking-wider text-text-3">
            <span>Market</span>
            <span className="text-right">Price</span>
            <span className="text-right">24h</span>
          </div>
          <ul ref={list} id={`${id}-list`} role="listbox" aria-label="Markets" className="max-h-[55vh] overflow-y-auto py-1 sm:max-h-[min(380px,55vh)]">
            {shown.map((m, i) => {
              const sel = m.symbol === value;
              return (
                <li
                  key={m.symbol}
                  id={`${id}-${m.symbol}`}
                  data-index={i}
                  role="option"
                  aria-selected={sel}
                  onPointerMove={() => setActive(i)}
                  onClick={() => pick(m.symbol)}
                  className={cx("grid cursor-pointer grid-cols-[1fr_auto_72px] items-center gap-3 px-4 py-2", i === active && "bg-white/[0.06]")}
                >
                  <span className="flex min-w-0 items-center gap-3">
                    <TokenIcon symbol={m.symbol} size={28} />
                    <span className="min-w-0">
                      <span className="flex items-center gap-1.5 text-[14px] text-text">
                        {m.symbol}
                        <span className="text-text-3">-USD</span>
                        {sel && <Check size={13} className="text-text-2" />}
                      </span>
                      <span className="block truncate text-[12px] text-text-3">{tokenName(m.symbol)}</span>
                    </span>
                  </span>
                  <span className="num text-right text-[13px] text-text-2">{fmtPrice(m.markPx, m.tick)}</span>
                  <span className={cx("num text-right text-[13px]", (m.change24hPct ?? 0) > 0 ? "text-up" : (m.change24hPct ?? 0) < 0 ? "text-down" : "text-text-2")}>{pct(m.change24hPct)}</span>
                </li>
              );
            })}
            {shown.length === 0 && <li className="px-4 py-8 text-center text-sm text-text-3">No market matches “{query}”.</li>}
          </ul>
          {current && (
            <div className="hidden border-t border-line px-4 py-2 text-[11px] text-text-3 sm:block">
              ↑↓ to move · Enter to pick · Esc to close
            </div>
          )}
        </div>
      )}
    </div>
  );
}
