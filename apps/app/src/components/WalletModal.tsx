import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import QRCode from "qrcode";
import { useAccount, useConnect, useConnectors, useSignMessage } from "wagmi";
import type { Connector } from "wagmi";
import { createSiweMessage } from "viem/siwe";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, Copy, Loader2, ShieldCheck, Wallet, X } from "lucide-react";
import { MARK_PATH, MARK_VIEWBOX } from "@strike/ui/logo";
import { api, post } from "../lib/api";
import { useToasts, useWalletModal } from "../lib/hooks";
import { MOBILE_WALLETS, REGISTRY, isMobile, matchPeer, walletLinks, type RegistryWallet } from "../lib/wallets";

/**
 * STRIKE's own wallet dialog (DEC-05). Installed browser wallets connect through EIP-6963; every other wallet
 * connects through WalletConnect (Reown) with a QR code on desktop and an app link on phones. Reown's modal is
 * never shown. Once the wallet approves the connection, the sign-in request (EIP-4361) follows by itself: no
 * second button. Logos come from each wallet: the browser extension's own icon, or the Reown registry.
 */

type Who = { label: string; logo?: string; wallet?: RegistryWallet };
type Step = { kind: "pick" } | ({ kind: "connecting" } & Who) | ({ kind: "sign"; status: "waiting" | "error"; error?: string } & Who);

const rejected = (e: unknown) => {
  const err = e as { code?: number; name?: string; message?: string; cause?: { code?: number } };
  return err?.code === 4001 || err?.cause?.code === 4001 || err?.name === "UserRejectedRequestError" || /reject|denied|declined|cancel/i.test(err?.message ?? "");
};
const firstLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 160);

/** Navigates to a wallet app link. Only custom schemes are opened without a tap, so the page never leaves for a website. */
function go(href: string, userTap: boolean) {
  if (userTap || !/^https?:/.test(href)) window.location.href = href;
}

export function WalletModal() {
  const { open, setOpen } = useWalletModal();
  const connectors = useConnectors();
  const { connectAsync } = useConnect();
  const { address, isConnected, connector: active, chainId } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const qc = useQueryClient();
  const toasts = useToasts();
  const mobile = useMemo(isMobile, []);

  const [step, setStep] = useState<Step>({ kind: "pick" });
  const [uri, setUri] = useState<string | null>(null);
  const [qr, setQr] = useState("");
  const [showQr, setShowQr] = useState(false);
  const [focus, setFocus] = useState<RegistryWallet | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wcError, setWcError] = useState<string | null>(null);
  const fails = useRef(0);
  const who = useRef<Who | null>(null);
  const pendingTap = useRef<RegistryWallet | null>(null);
  const gen = useRef(0);
  const wasConnected = useRef(isConnected);

  const wc = connectors.find((c) => c.id === "walletConnect");
  const discovered = connectors.filter((c) => c.type === "injected" && c.id !== "injected");
  const browserWallets: Connector[] =
    discovered.length > 0 ? discovered : connectors.filter((c) => c.id === "injected" && typeof window !== "undefined" && "ethereum" in window);
  const installedRdns = new Set(discovered.map((c) => c.id));
  const moreWallets = REGISTRY.filter((w) => !w.rdns || !installedRdns.has(w.rdns));

  const close = useCallback(() => {
    gen.current++;
    setOpen(false);
  }, [setOpen]);

  // A WalletConnect pairing link is prepared as soon as the dialog opens, so a tap can open the wallet at once
  // (phones only follow app links that come straight from a tap). Expired or declined links are replaced.
  const startWc = useCallback(async () => {
    if (!wc) return;
    const my = ++gen.current;
    setUri(null);
    setWcError(null);
    const provider = (await wc.getProvider()) as { on: (e: string, f: (u: string) => void) => void; removeListener: (e: string, f: (u: string) => void) => void };
    const onUri = (u: string) => {
      if (gen.current !== my) return;
      fails.current = 0;
      clearTimeout(watchdog);
      setWcError(null);
      setUri(u);
      if (pendingTap.current) {
        const links = walletLinks(pendingTap.current, u);
        pendingTap.current = null;
        if (links) go(links.connect, false);
      }
    };
    provider.on("display_uri", onUri);
    // The relay can refuse a site (for example when the Reown project's domain allowlist leaves it out) without
    // the connect call ever settling, so a code that has not arrived after 12 s is reported.
    const watchdog = setTimeout(() => {
      if (gen.current === my) setWcError("The WalletConnect relay did not answer. If this keeps happening, this site may be missing from the Reown project's allowed domains.");
    }, 12_000);
    try {
      await connectAsync({ connector: wc });
    } catch (e) {
      if (gen.current !== my) return;
      if (rejected(e)) {
        setError("The wallet declined the connection.");
        setStep({ kind: "pick" });
      } else {
        console.warn("[wallet] WalletConnect pairing failed", e);
        fails.current++;
      }
      // A failing relay is retried a few times, then the reason is shown with a retry button.
      if (fails.current >= 3) setWcError(firstLine(e));
      else setTimeout(() => gen.current === my && void startWc(), 800 * 2 ** fails.current);
    } finally {
      clearTimeout(watchdog);
      provider.removeListener("display_uri", onUri);
    }
  }, [wc, connectAsync]);

  useEffect(() => {
    if (!open) return;
    setStep({ kind: "pick" });
    setError(null);
    setFocus(null);
    setShowQr(!mobile);
    wasConnected.current = isConnected;
    fails.current = 0;
    if (!isConnected) void startWc();
    return () => {
      gen.current++;
      // Drop an unused pairing so a late scan cannot connect after the dialog is gone.
      void wc?.getProvider().then((p) => (p as { signer?: { abortPairingAttempt?: () => void } }).signer?.abortPairingAttempt?.()).catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!uri) return void setQr("");
    void QRCode.toString(uri, { type: "svg", margin: 0, errorCorrectionLevel: "H", color: { dark: "#0b0c0e", light: "#ffffff" } }).then(setQr);
  }, [uri]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  // The moment a wallet connects from this dialog, ask it to sign in.
  const signIn = useCallback(
    async (w: Who) => {
      if (!address) return;
      setStep({ kind: "sign", status: "waiting", ...w });
      try {
        const me = await api<{ address: string | null }>("/auth/me").catch(() => ({ address: null }));
        if (me.address?.toLowerCase() !== address.toLowerCase()) {
          const { nonce } = await post<{ nonce: string }>("/auth/nonce");
          const message = createSiweMessage({
            address,
            chainId: chainId ?? 99801,
            domain: location.host,
            uri: location.origin,
            nonce,
            version: "1",
            statement: "Sign in to STRIKE. This free signature proves you own this wallet. It sends no transaction and moves no funds.",
            issuedAt: new Date(),
            expirationTime: new Date(Date.now() + 10 * 60_000),
          });
          const signing = signMessageAsync({ message });
          // A phone wallet gets the request over WalletConnect; bring its app forward when it has an app link.
          if (mobile && active?.id === "walletConnect" && w.wallet) {
            const links = walletLinks(w.wallet);
            if (links) setTimeout(() => go(links.open, false), 350);
          }
          const signature = await signing;
          await post("/auth/verify", { message, signature });
          await qc.invalidateQueries({ queryKey: ["me"] });
        }
        toasts.push({ kind: "success", title: "Wallet connected and signed in" });
        setOpen(false);
      } catch (e) {
        setStep({
          kind: "sign",
          status: "error",
          error: rejected(e) ? "The sign-in was declined. You are connected; signing in only links this browser to your wallet." : firstLine(e),
          ...w,
        });
      }
    },
    [address, chainId, active, mobile, signMessageAsync, qc, toasts, setOpen],
  );

  useEffect(() => {
    if (!open) return;
    if (isConnected && !wasConnected.current) {
      wasConnected.current = true;
      void (async () => {
        let w = who.current;
        if (active?.id === "walletConnect") {
          const p = (await active.getProvider()) as { session?: { peer?: { metadata?: { name?: string; icons?: string[] } } } };
          const peer = p.session?.peer?.metadata;
          const reg = w?.wallet ?? matchPeer(peer?.name);
          w = { label: reg?.name ?? peer?.name ?? "your wallet", logo: reg?.logo, wallet: reg };
        }
        void signIn(w ?? { label: active?.name ?? "your wallet", logo: active?.icon });
      })();
    }
    if (!isConnected) wasConnected.current = false;
  }, [open, isConnected, active, signIn]);

  if (!open) return null;

  const connectBrowser = async (c: Connector) => {
    setError(null);
    who.current = { label: c.name === "Injected" ? "your browser wallet" : c.name, logo: c.icon };
    setStep({ kind: "connecting", ...who.current });
    gen.current++;
    try {
      await connectAsync({ connector: c });
    } catch (e) {
      setStep({ kind: "pick" });
      setError(rejected(e) ? "The wallet declined the connection." : firstLine(e));
      void startWc();
    }
  };

  const tapMobile = (w: RegistryWallet) => {
    setError(null);
    who.current = { label: w.name, logo: w.logo, wallet: w };
    setStep({ kind: "connecting", ...who.current });
    const links = uri ? walletLinks(w, uri) : null;
    if (links) go(links.connect, true);
    else pendingTap.current = w;
  };

  const copy = async () => {
    if (!uri) return;
    await navigator.clipboard.writeText(uri).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const qrCard = (
    <div className="flex flex-col items-center gap-4">
      <div className="relative flex h-[236px] w-[236px] items-center justify-center rounded-2xl bg-white p-3.5 shadow-[0_0_80px_rgb(255_255_255_/_0.08)]">
        {qr ? (
          <>
            <div className="h-full w-full [&_svg]:h-full [&_svg]:w-full" dangerouslySetInnerHTML={{ __html: qr }} />
            <span className="absolute flex h-[50px] w-[50px] items-center justify-center rounded-xl bg-white p-1">
              {focus ? (
                <img src={focus.logo} alt="" className="h-full w-full rounded-[10px]" />
              ) : (
                <span className="flex h-full w-full items-center justify-center rounded-[10px] bg-[#0b0c0e]">
                  <svg viewBox={MARK_VIEWBOX} className="h-[22px] w-[26px]" aria-hidden="true">
                    <path fill="#fff" fillRule="evenodd" d={MARK_PATH} />
                  </svg>
                </span>
              )}
            </span>
          </>
        ) : wcError ? (
          <div className="flex flex-col items-center gap-3 px-3 text-center text-xs text-[#3b3f46]">
            <span>Could not reach WalletConnect.</span>
            <span className="text-[#767c88]">{wcError}</span>
            <button type="button" className="rounded-md bg-[#0b0c0e] px-3 py-1.5 text-white" onClick={() => { fails.current = 0; void startWc(); }}>
              Try again
            </button>
          </div>
        ) : (
          <Loader2 size={26} className="animate-spin text-[#767c88]" aria-label="Preparing the connection code" />
        )}
      </div>
      <div className="text-center">
        <div className="text-sm text-text">{focus ? `Scan with ${focus.name}` : "Scan with your phone"}</div>
        <p className="mt-1 text-xs text-text-3">Open your wallet app and scan, or use its WalletConnect scanner.</p>
      </div>
      <button type="button" disabled={!uri} onClick={copy} className="flex items-center gap-1.5 text-xs text-text-2 hover:text-text disabled:opacity-40">
        {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "Link copied" : "Copy link"}
      </button>
    </div>
  );

  const header = (title: string, back?: () => void) => (
    <div className="mb-5 flex items-center justify-between gap-3">
      <div className="flex items-center gap-2">
        {back && (
          <button type="button" aria-label="Back" onClick={back} className="text-text-3 hover:text-text">
            <ArrowLeft size={18} />
          </button>
        )}
        <h2 className="text-lg font-medium">{title}</h2>
      </div>
      <button type="button" aria-label="Close" className="text-text-3 hover:text-text" onClick={close}>
        <X size={18} />
      </button>
    </div>
  );

  const logo = (src: string | undefined, size = 56) =>
    src ? <img src={src} alt="" style={{ width: size, height: size }} className="rounded-2xl" /> : <Wallet size={size * 0.6} className="text-text-2" />;

  let body: React.ReactNode;
  if (step.kind === "connecting" || step.kind === "sign") {
    const signing = step.kind === "sign";
    const links = step.wallet && active?.id !== "injected" ? walletLinks(step.wallet, signing ? undefined : uri ?? undefined) : null;
    body = (
      <div className="p-6">
        {header(signing ? "Sign in" : "Connect", signing ? undefined : () => { setStep({ kind: "pick" }); void startWc(); })}
        <div className="flex flex-col items-center gap-5 py-4 text-center">
          <div className="relative">
            {logo(step.logo, 64)}
            {(!signing || step.status === "waiting") && <span className="absolute -inset-2 animate-ping rounded-[22px] border border-white/25" aria-hidden="true" />}
          </div>
          <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.08em] text-text-3">
            <span className={signing ? "text-up" : "text-text"}>1 · Connect{signing ? " ✓" : ""}</span>
            <span>→</span>
            <span className={signing ? "text-text" : ""}>2 · Sign in</span>
          </div>
          {!signing && (
            <p className="max-w-xs text-sm text-text-2">
              Approve the connection in {step.label}. The sign-in request follows by itself.
            </p>
          )}
          {signing && step.status === "waiting" && (
            <p className="max-w-xs text-sm text-text-2">
              Confirm the sign-in message in {step.label}. It is a free signature: no transaction, no funds moved.
            </p>
          )}
          {signing && step.status === "error" && <p className="max-w-xs text-sm text-down">{step.error}</p>}
          {!signing && wcError && !uri && <p className="max-w-xs text-sm text-down">{wcError}</p>}
          <div className="flex w-full max-w-xs flex-col gap-2">
            {mobile && links && (!signing || step.status === "waiting") && (
              <button type="button" className="btn btn-primary w-full" onClick={() => go(links.connect, true)}>
                Open {step.label}
              </button>
            )}
            {signing && step.status === "error" && (
              <button type="button" className="btn btn-primary w-full" onClick={() => void signIn(step)}>
                Try again
              </button>
            )}
            {signing && (
              <button type="button" className="btn btn-secondary w-full" onClick={() => setOpen(false)}>
                Skip for now
              </button>
            )}
          </div>
        </div>
      </div>
    );
  } else if (mobile) {
    body = (
      <div className="max-h-[85dvh] overflow-y-auto p-6">
        {header(showQr ? "Scan or copy" : "Connect a wallet", showQr ? () => setShowQr(false) : undefined)}
        {showQr ? (
          qrCard
        ) : (
          <>
            {browserWallets.length > 0 && (
              <div className="mb-5 flex flex-col gap-2">
                {browserWallets.map((c) => (
                  <button key={c.uid} type="button" onClick={() => void connectBrowser(c)} className="flex items-center gap-3 rounded-[var(--radius-control)] border border-line-strong bg-bg-inset px-3 py-3 text-left text-sm">
                    {c.icon ? <img src={c.icon} alt="" className="h-8 w-8 rounded-lg" /> : <Wallet size={22} className="text-text-2" />}
                    <span>{c.name === "Injected" ? "This browser's wallet" : c.name}</span>
                    <span className="ml-auto font-mono text-[10px] uppercase tracking-[0.08em] text-text-3">in this app</span>
                  </button>
                ))}
              </div>
            )}
            <div className="grid grid-cols-3 gap-2">
              {MOBILE_WALLETS.map((w) => (
                <button key={w.id} type="button" onClick={() => tapMobile(w)} className="flex flex-col items-center gap-2 rounded-[var(--radius-control)] border border-line bg-bg-inset px-2 py-3 text-xs text-text-2 active:border-line-strong">
                  <img src={w.logo} alt="" className="h-12 w-12 rounded-xl" />
                  <span className="w-full truncate text-center">{w.name}</span>
                </button>
              ))}
            </div>
            <button type="button" onClick={() => setShowQr(true)} className="mt-4 w-full rounded-[var(--radius-control)] border border-line px-3 py-3 text-sm text-text-2">
              Other wallet: show QR code or copy link
            </button>
          </>
        )}
        {error && <p className="mt-4 text-sm text-down">{error}</p>}
        {!showQr && wcError && <p className="mt-4 text-sm text-down">{wcError}</p>}
        <p className="mt-5 flex items-center justify-center gap-2 text-xs text-text-3">
          <ShieldCheck size={14} /> STRIKE never asks for your recovery phrase.
        </p>
      </div>
    );
  } else {
    body = (
      <div className="grid md:grid-cols-[1fr_300px]">
        <div className="border-b border-line p-6 md:border-b-0 md:border-r">
          {header("Connect a wallet")}
          <div className="eyebrow mb-2">Installed</div>
          <div className="flex flex-col gap-2">
            {browserWallets.length === 0 && <p className="text-sm text-text-2">No browser wallet found. Scan the code with a phone wallet, or install a browser wallet and reload.</p>}
            {browserWallets.map((c) => (
              <button key={c.uid} type="button" onClick={() => void connectBrowser(c)} className="flex items-center gap-3 rounded-[var(--radius-control)] border border-line bg-bg-inset px-3 py-2.5 text-left text-sm hover:border-line-strong">
                {c.icon ? <img src={c.icon} alt="" className="h-7 w-7 rounded-lg" /> : <Wallet size={20} className="text-text-2" />}
                <span>{c.name === "Injected" ? "Browser wallet" : c.name}</span>
                <span className="ml-auto font-mono text-[10px] uppercase tracking-[0.08em] text-up">detected</span>
              </button>
            ))}
          </div>
          <div className="eyebrow mb-2 mt-6">Phone wallets · scan the code</div>
          <div className="grid grid-cols-4 gap-2">
            {moreWallets.map((w) => (
              <button
                key={w.id}
                type="button"
                onClick={() => setFocus(focus?.id === w.id ? null : w)}
                aria-pressed={focus?.id === w.id}
                title={`Scan with ${w.name}`}
                className="flex flex-col items-center gap-1.5 rounded-[var(--radius-control)] border border-line bg-bg-inset px-1 py-2.5 text-[11px] text-text-3 hover:border-line-strong hover:text-text-2 aria-pressed:border-white/50 aria-pressed:text-text"
              >
                <img src={w.logo} alt="" className="h-9 w-9 rounded-[10px]" />
                <span className="w-full truncate text-center">{w.name.replace(" Wallet", "")}</span>
              </button>
            ))}
          </div>
          {error && <p className="mt-4 text-sm text-down">{error}</p>}
        </div>
        <div className="flex flex-col items-center justify-center gap-5 p-6">
          {qrCard}
          <p className="mt-auto flex items-center gap-2 text-xs text-text-3">
            <ShieldCheck size={14} /> STRIKE never asks for your recovery phrase.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Connect a wallet"
      onClick={close}
    >
      <div
        className="w-full overflow-hidden rounded-t-[var(--radius-frame)] border border-line bg-bg-raised sm:rounded-[var(--radius-frame)] md:max-w-[760px]"
        style={step.kind !== "pick" || mobile ? { maxWidth: 440 } : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        {body}
      </div>
    </div>
  );
}
