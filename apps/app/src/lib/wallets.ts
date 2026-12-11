import list from "./wallets.json";

/** A wallet from the Reown registry, with its official logo stored in /public/wallets. */
export interface RegistryWallet {
  id: string;
  name: string;
  logo: string;
  native: string | null;
  universal: string | null;
  rdns: string | null;
}

export const REGISTRY: RegistryWallet[] = (list as RegistryWallet[]).map((w) => ({ ...w, name: w.name.replace(" (formerly Coinbase Wallet)", "") }));

/** Wallets a phone can open with a WalletConnect link. */
export const MOBILE_WALLETS = REGISTRY.filter((w) => w.native || w.universal);

export const isMobile = (): boolean =>
  /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

const isHttp = (u: string) => /^https?:\/\//.test(u);

function base(link: string): string {
  let u = link;
  if (!isHttp(u) && !u.includes("://")) u = `${u.replaceAll("/", "").replaceAll(":", "")}://`;
  return u.endsWith("/") ? u : `${u}/`;
}

/** The app's own link first (it opens the installed app directly), then its universal link. */
export function walletLinks(w: RegistryWallet, uri?: string): { connect: string; open: string } | null {
  const link = w.native || w.universal;
  if (!link) return null;
  const b = base(link);
  return { connect: uri ? `${b}wc?uri=${encodeURIComponent(uri)}` : b, open: b };
}

/** Matches a connected WalletConnect peer to a registry wallet, for its logo and app link. */
export function matchPeer(name: string | undefined): RegistryWallet | undefined {
  if (!name) return undefined;
  const n = name.toLowerCase();
  return REGISTRY.find((w) => n.includes(w.name.toLowerCase().split(" ")[0]!));
}
