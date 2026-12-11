import { useEffect, useRef, useState, type ReactNode } from "react";
import { Ticker } from "./Ticker";
import { Link, useRouterState } from "@tanstack/react-router";
import { useAccount, useDisconnect, useChainId } from "wagmi";
import { useQuery } from "@tanstack/react-query";
import { Bell, CircleAlert, ExternalLink, Menu, X } from "lucide-react";
import { CHAINS } from "@strike/chains";
import { fmtAgo, shortAddress } from "@strike/core";
import { useAppConfig, useHealth, useToasts, useWalletModal } from "../lib/hooks";
import { api, post, type PositionView } from "../lib/api";
import { MARK_ASPECT, MARK_PATH, MARK_VIEWBOX } from "@strike/ui/logo";
import { WalletModal } from "./WalletModal";
import { Address, cx } from "./ui";
import { IS_TESTNET } from "../lib/network";

const NAV = [
  { to: "/trade", label: "Trade" },
  { to: "/positions", label: "Positions" },
  { to: "/activity", label: "Activity" },
  { to: "/stake", label: "Stake" },
  { to: "/stats", label: "Stats" },
  ...(IS_TESTNET ? [{ to: "/faucet", label: "Faucet" }] : []),
];

export const SITE = (import.meta.env.VITE_SITE_ORIGIN as string | undefined) ?? "https://trystrike.pro";

function Logo() {
  return (
    <Link to="/trade" className="flex items-center gap-2.5" aria-label="STRIKE home">
      <svg height="20" width={Math.round(20 * MARK_ASPECT)} viewBox={MARK_VIEWBOX} aria-hidden>
        <path fill="#ffffff" fillRule="evenodd" d={MARK_PATH} />
      </svg>
      <span className="font-medium tracking-[0.04em]">STRIKE</span>
    </Link>
  );
}

function CaBadge() {
  const { data } = useAppConfig();
  const t = data?.token;
  if (!t?.revealed || !t.address)
    return (
      <span className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border border-line bg-bg-inset px-3 py-1 font-mono text-xs text-text-2" title="The STRIKE token address appears here only after a verified launch.">
        <span className="text-accent">CA</span> soon
      </span>
    );
  return (
    <span className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border border-line bg-bg-inset px-3 py-1">
      <span className="font-mono text-xs text-accent">CA</span>
      <Address address={t.address} chainId={t.chainId} />
    </span>
  );
}

/**
 * Outstanding actions (APP-05): unfinished steps for the connected wallet, read from its positions, so a second
 * device shows the same list as soon as the same wallet connects.
 */
function ActionsTray() {
  const { address } = useAccount();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const { data } = useQuery({
    queryKey: ["tray", address],
    queryFn: () => api<{ positions: PositionView[] }>(`/positions?owner=${address}`),
    enabled: Boolean(address),
    refetchInterval: 20_000,
  });
  useEffect(() => {
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);
  const items = (data?.positions ?? []).filter((p) => p.actions.length > 0);
  if (!address || items.length === 0) return null;
  return (
    <div className="relative" ref={ref}>
      <button className="btn btn-secondary h-9 gap-1.5 px-3" aria-expanded={open} aria-label={`${items.length} unfinished steps`} onClick={() => setOpen((o) => !o)}>
        <Bell size={14} />
        <span className="font-mono text-xs">{items.length}</span>
      </button>
      {open && (
        <div className="absolute right-0 top-11 z-50 w-80 overflow-hidden rounded-xl border border-line bg-bg-raised shadow-2xl">
          <div className="border-b border-line px-4 py-2.5 font-mono text-[11px] uppercase tracking-[0.08em] text-text-3">Unfinished steps</div>
          <ul className="max-h-80 overflow-y-auto">
            {items.map((p) => (
              <li key={p.positionId} className="border-b border-line last:border-b-0">
                <Link to="/positions/$id" params={{ id: p.positionId }} className="block px-4 py-3 hover:bg-white/[0.03]" onClick={() => setOpen(false)}>
                  <div className="flex items-center justify-between text-sm">
                    <span>
                      {p.market ?? "—"} {p.side === "call" ? "↑ call" : p.side === "put" ? "↓ put" : ""}
                    </span>
                    <span className="font-mono text-[11px] text-text-3">{p.state}</span>
                  </div>
                  {p.actions.map((a) => (
                    <div key={a.key} className="mt-1 text-xs text-text-2">
                      {a.label}
                    </div>
                  ))}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function WalletButton() {
  const { address, isConnected } = useAccount();
  const chainId = useChainId();
  const { disconnect } = useDisconnect();
  const setOpen = useWalletModal((s) => s.setOpen);
  if (!isConnected || !address)
    return (
      <button className="btn btn-primary h-9" onClick={() => setOpen(true)}>
        Connect wallet
      </button>
    );
  return (
    <div className="flex items-center gap-2">
      <span className="hidden font-mono text-xs text-text-3 lg:inline">{CHAINS[chainId]?.name ?? `chain ${chainId}`}</span>
      <button className="btn btn-secondary h-9 font-mono text-xs" onClick={() => { disconnect(); void post("/auth/logout").catch(() => undefined); }} title="Disconnect" aria-label={`Disconnect ${shortAddress(address)}`}>
        {shortAddress(address)}
      </button>
    </div>
  );
}

function StatusBar() {
  const { data: h } = useHealth();
  const { data: cfg } = useAppConfig();
  if (!h) return null;
  const dot = (ok: boolean | undefined) => <i className={cx("inline-block h-1.5 w-1.5 rounded-full", ok ? "bg-up" : "bg-down")} />;
  const items: ReactNode[] = Object.entries(h.chains).map(([id, c]) => (
    <span key={id} className="flex items-center gap-1.5">
      {dot(c.ok)} {CHAINS[Number(id)]?.name ?? id}
    </span>
  ));
  return (
    <footer className="border-t border-line bg-bg">
      <div className="mx-auto flex max-w-[1400px] flex-wrap items-center gap-x-5 gap-y-1 px-4 py-2 font-mono text-[11px] text-text-3 md:px-6">
        {items}
        <span className="flex items-center gap-1.5">
          {dot(h.venue.ok)} Hyperliquid API {h.venue.oracleAgeSec !== undefined && `· oracle ${h.venue.oracleAgeSec}s`}
        </span>
        <span>last engine tick {fmtAgo(h.engine?.lastTick ?? null)}</span>
        <span>
          engine <span className="text-warn">{h.engineMode}</span>
        </span>
        {h.paused && <span className="text-warn">new exposure paused</span>}
        <span className="ml-auto">manifest {cfg?.manifest.version}</span>
      </div>
    </footer>
  );
}

function Toasts() {
  const { toasts, dismiss } = useToasts();
  return (
    <div className="fixed bottom-14 right-4 z-[70] flex w-[min(340px,calc(100vw-2rem))] flex-col gap-2" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={cx("card flex items-start gap-3 p-3 text-sm", t.kind === "error" && "border-down/40", t.kind === "success" && "border-up/30")}>
          <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <div className={cx(t.kind === "error" ? "text-down" : t.kind === "success" ? "text-up" : "text-text")}>{t.title}</div>
            {t.body && <div className="mt-0.5 text-xs text-text-2">{t.body}</div>}
            {t.href && (
              <a className="mt-1 inline-flex items-center gap-1 text-xs text-accent" href={t.href} target="_blank" rel="noreferrer">
                View transaction <ExternalLink size={11} />
              </a>
            )}
          </div>
          <button aria-label="Dismiss" className="text-text-3 hover:text-text" onClick={() => dismiss(t.id)}>
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const { data: cfg, isError: cfgDown } = useAppConfig();
  const { data: h, isError: healthDown } = useHealth();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const [menu, setMenu] = useState(false);
  const limited = cfgDown && healthDown;
  return (
    <div className="flex min-h-screen flex-col">
      {IS_TESTNET && (
        <div className="bg-accent-soft px-4 py-2 text-center text-sm">
          Testnet: everything here uses test tokens with no value. Get them on the{" "}
          <Link to="/faucet" className="text-accent underline">
            Faucet page
          </Link>
          .
        </div>
      )}
      {cfg?.engineMode === "off" && (
        <div className="bg-accent-soft px-4 py-2 text-center text-sm">
          Trading is paused right now. Open positions keep running, and closing and withdrawing still work.
        </div>
      )}
      {limited && (
        <div className="flex flex-wrap items-center justify-center gap-2 bg-down/10 px-4 py-2 text-sm">
          <CircleAlert size={14} className="text-down" /> Limited mode: the STRIKE API is unreachable. Closing and withdrawing still work from chain.
          <Link to="/rescue" className="text-accent underline">
            Close or withdraw
          </Link>
        </div>
      )}
      {h?.banner && (
        <div className="flex items-center justify-center gap-2 bg-accent-soft px-4 py-2 text-sm">
          <CircleAlert size={14} className="text-accent" /> {h.banner}
        </div>
      )}
      <header className="sticky top-0 z-40 border-b border-line bg-bg/90 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-[1400px] items-center gap-6 px-4 md:px-6">
          <Logo />
          <nav className="hidden items-center gap-1 lg:flex" aria-label="Main">
            {NAV.map((n) => (
              <Link key={n.to} to={n.to} className={cx("rounded-md px-3 py-1.5 text-sm", path.startsWith(n.to) ? "bg-white/5 text-text" : "text-text-2 hover:text-text")}>
                {n.label}
              </Link>
            ))}
            <a href={`${SITE}/docs`} className="rounded-md px-3 py-1.5 text-sm text-text-2 hover:text-text">
              Docs
            </a>
          </nav>
          <div className="ml-auto flex items-center gap-3">
            <div className="hidden md:block">
              <CaBadge />
            </div>
            <ActionsTray />
            <WalletButton />
            <button className="lg:hidden" aria-label="Menu" onClick={() => setMenu(!menu)}>
              {menu ? <X size={20} /> : <Menu size={20} />}
            </button>
          </div>
        </div>
        <Ticker />
        {menu && (
          <nav className="border-t border-line lg:hidden" aria-label="Mobile">
            {NAV.map((n) => (
              <Link key={n.to} to={n.to} onClick={() => setMenu(false)} className="block border-b border-line px-5 py-3 text-sm text-text-2">
                {n.label}
              </Link>
            ))}
            <div className="px-5 py-3">
              <CaBadge />
            </div>
          </nav>
        )}
      </header>
      <main className="mx-auto w-full max-w-[1400px] flex-1 px-4 py-6 md:px-6">{children}</main>
      <StatusBar />
      <WalletModal />
      <Toasts />
    </div>
  );
}
