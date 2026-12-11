import { Link } from "@tanstack/react-router";
import { useMarkets } from "../lib/hooks";
import type { MarketRow } from "../lib/api";
import { cx, TokenIcon } from "./ui";

function Item({ m }: { m: MarketRow }) {
  const v = m.change24hPct;
  const up = (v ?? 0) > 0;
  const down = (v ?? 0) < 0;
  return (
    <Link to="/trade" search={{ market: m.symbol } as never} className="group flex shrink-0 items-center gap-2 px-4 text-[12px]" title={`Trade ${m.symbol}-USD`}>
      <TokenIcon symbol={m.symbol} size={16} />
      <span className="text-text-2 transition-colors group-hover:text-text">{m.symbol}-USD</span>
      <span className={cx("num", up ? "text-up" : down ? "text-down" : "text-text-3")}>
        {v === null ? "—" : `${up ? "▲" : down ? "▼" : ""} ${Math.abs(v).toFixed(2)}%`}
      </span>
    </Link>
  );
}

/** 24-hour change for every listed market, scrolling under the navbar. Hover pauses it; reduced motion makes it a scrollable row. */
export function Ticker() {
  const { data } = useMarkets();
  const markets = data?.markets ?? [];
  if (!markets.length) return <div className="h-8 border-t border-line" aria-hidden />;
  // Roughly 2.4 s per item keeps the pace readable whatever the number of markets.
  const duration = `${Math.max(40, markets.length * 2.4)}s`;
  return (
    <div className="ticker relative h-8 overflow-hidden border-t border-line bg-bg/60" aria-label="24-hour change by market">
      <div className="ticker-track flex h-full w-max items-center" style={{ animationDuration: duration }}>
        {[0, 1].map((copy) => (
          <div key={copy} className="flex items-center" aria-hidden={copy === 1}>
            {markets.map((m) => (
              <Item key={`${copy}-${m.symbol}`} m={m} />
            ))}
          </div>
        ))}
      </div>
      <div className="pointer-events-none absolute inset-y-0 left-0 w-12 bg-gradient-to-r from-bg to-transparent" />
      <div className="pointer-events-none absolute inset-y-0 right-0 w-12 bg-gradient-to-l from-bg to-transparent" />
    </div>
  );
}
