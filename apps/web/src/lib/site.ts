import mainnetManifest from "../../../../workers/api/src/manifests/mainnet.json";

/** Markets open for trading in the bundled mainnet manifest (the rest keep their id but are disabled). */
export const MARKET_COUNT = (mainnetManifest.markets as Array<{ enabled: boolean }>).filter((m) => m.enabled).length;

/** Site-wide constants. trystrike.pro (DEC-03): site at the root, the app on app.* and the API on api.*. */
export const SITE = {
  name: "STRIKE",
  tagline: "Synthetic options with a loss budget",
  description:
    "STRIKE sells synthetic calls and puts built from Hyperliquid perps: pick a direction, strike, expiry and USDC loss budget, and a dedicated account delta-hedges until expiry, an early close or the budget floor.",
  /** The app (mainnet). */
  appUrl: "https://app.trystrike.pro",
  /** Production API: the token record and prices on the site come from here (it keeps "CA: soon" until launch). */
  apiBase: "https://api.trystrike.pro/api/v1",
  x: null as string | null,
  elysiumExplorer: "https://elysium.kinetiq.xyz/explorer",
  year: 2026,
} as const;

export const NAV = [
  { href: "/#how-it-works", label: "How it works" },
  { href: "/#token", label: "Token" },
  { href: `${SITE.appUrl}/stats`, label: "Stats" },
  { href: "/docs", label: "Docs" },
] as const;

export const LEGAL = [
  { href: "/legal/terms", label: "Terms" },
  { href: "/legal/risk", label: "Risk disclosure" },
  { href: "/legal/privacy", label: "Privacy" },
] as const;

/** Network facts used on the contracts page and the footer chain line. */
export const NETWORKS = {
  mainnet: [
    { name: "Elysium", chainId: 99901, rpc: "https://rpc.elysium.kinetiq.xyz", explorer: "https://elysium.kinetiq.xyz/explorer", gas: "HYPE", holds: "STRIKE, staking, buy-and-burn" },
    { name: "HyperEVM", chainId: 999, rpc: "https://rpc.hyperliquid.xyz/evm", explorer: "https://hyperevmscan.io", gas: "HYPE", holds: "Position accounts, fee escrow" },
    { name: "HyperCore", chainId: null, rpc: "https://api.hyperliquid.xyz", explorer: "https://app.hyperliquid.xyz", gas: "—", holds: "Trading collateral and perp execution" },
  ],
} as const;
