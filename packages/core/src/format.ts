/** Number formatting rules from PRD section 15, shared by the site and the app. */

const usdFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function fmtUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return usdFmt.format(v);
}

/** Option and hedge units to 4 significant digits. */
export function fmtUnits(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  if (v === 0) return "0";
  return Number(v.toPrecision(4)).toLocaleString("en-US", { maximumSignificantDigits: 4 });
}

export function fmtPct(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${v.toFixed(digits)}%`;
}

/** Prices to the venue tick; without a tick, to about five significant figures (two decimals at least). */
export function fmtPrice(v: number | null | undefined, tick?: number): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const decimals = tick ? Math.max(0, Math.min(8, Math.round(-Math.log10(tick)))) : v === 0 ? 2 : Math.max(2, Math.min(8, 4 - Math.floor(Math.log10(Math.abs(v)))));
  return v.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

export function fmtSigned(v: number, fmt: (n: number) => string): string {
  const body = fmt(Math.abs(v));
  // A value that rounds to zero ("−$0.00") carries no sign.
  if (v === 0 || body === fmt(0)) return fmt(0);
  return v > 0 ? `+${body}` : `−${body}`;
}

/** Freshness as relative time: "12 s ago". */
export function fmtAgo(unixSeconds: number | null | undefined, nowSec = Date.now() / 1000): string {
  if (!unixSeconds) return "—";
  const d = Math.max(0, Math.round(nowSec - unixSeconds));
  if (d < 60) return `${d} s ago`;
  if (d < 3_600) return `${Math.floor(d / 60)} min ago`;
  if (d < 86_400) return `${Math.floor(d / 3_600)} h ago`;
  return `${Math.floor(d / 86_400)} d ago`;
}

export function fmtUtc(unixSeconds: number | null | undefined): string {
  if (!unixSeconds) return "—";
  return new Date(unixSeconds * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

export function fmtDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

export function shortAddress(a: string | null | undefined): string {
  if (!a) return "—";
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}
