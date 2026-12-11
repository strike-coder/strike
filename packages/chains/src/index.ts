import { defineChain, type Address, type Chain } from "viem";

/**
 * Custom chain definitions. viem's built-in "elysium" presets point at Vulcan Forged's
 * chains (1338/1339), not Kinetiq's Elysium, so every chain here is defined explicitly.
 */
export const hyperEvmTestnet = defineChain({
  id: 998,
  name: "HyperEVM Testnet",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.hyperliquid-testnet.xyz/evm"] } },
  blockExplorers: { default: { name: "Purrsec", url: "https://testnet.purrsec.com" } },
  testnet: true,
});

export const hyperEvm = defineChain({
  id: 999,
  name: "HyperEVM",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.hyperliquid.xyz/evm"] } },
  blockExplorers: { default: { name: "HyperEVMScan", url: "https://hyperevmscan.io" } },
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
});

export const elysiumTestnet = defineChain({
  id: 99801,
  name: "Elysium Testnet",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet-rpc.elysium.kinetiq.xyz"] } },
  blockExplorers: { default: { name: "Elysium Testnet Explorer", url: "https://explorer-elysium-testnet.t.conduit.xyz" } },
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
  testnet: true,
});

export const elysium = defineChain({
  id: 99901,
  name: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.elysium.kinetiq.xyz"] } },
  blockExplorers: { default: { name: "Elysium Explorer", url: "https://elysium.kinetiq.xyz/explorer" } },
});

export const CHAINS: Record<number, Chain> = {
  998: hyperEvmTestnet,
  999: hyperEvm,
  99801: elysiumTestnet,
  99901: elysium,
};

export type Env = "testnet" | "mainnet";
export type EngineMode = "sim" | "testnet" | "mainnet" | "off";

export const ENV_CHAINS: Record<Env, { hyperEvm: number; elysium: number; hyperliquidApi: string }> = {
  testnet: { hyperEvm: 998, elysium: 99801, hyperliquidApi: "https://api.hyperliquid-testnet.xyz" },
  mainnet: { hyperEvm: 999, elysium: 99901, hyperliquidApi: "https://api.hyperliquid.xyz" },
};

export function explorerTx(chainId: number, hash: string): string {
  const c = CHAINS[chainId];
  return c?.blockExplorers ? `${c.blockExplorers.default.url}/tx/${hash}` : hash;
}

export function explorerAddress(chainId: number, address: string): string {
  const c = CHAINS[chainId];
  return c?.blockExplorers ? `${c.blockExplorers.default.url}/address/${address}` : address;
}

export type ContractKey =
  | "strikeToken"
  | "usdcElysium"
  | "faucetElysium"
  | "staking"
  | "feeReservation"
  | "burn"
  | "usdcHyperEvm"
  | "faucetHyperEvm"
  | "accountFactory"
  | "feeEscrow"
  | "simLiquidity"
  // Real execution on Hyperliquid (HyperAccount stack, Circle USDC).
  | "usdcCircle"
  | "hlAccountFactory"
  | "hlFeeEscrow";

/** Real-execution settings: positions hedged with real orders on Hyperliquid through HyperAccount contracts. */
export interface ExecutionConfig {
  venue: "hyperliquid";
  network: "testnet" | "mainnet";
  /** Hyperliquid API that prices and fills these positions (testnet prices differ from mainnet). */
  api: string;
  coreDepositWallet: Address;
  /** Hyperliquid token id of USDC, e.g. "USDC:0x6d1e7cde53ba9467b783cb7c530ce054". */
  usdcToken: string;
  /** Testnet only: STRIKE's funding account that credits new accounts on Hyperliquid. */
  fundingRecipient: Address | null;
  /** Who may open real positions: everyone when public, otherwise the allow list. */
  access: { public: boolean; allow: Address[] };
  markets: string[];
  limits: { maxBudgetUsd: number; maxOpenPositions: number; maxTotalDepositUsd: number; minDepositUsd: number; minOrderUsd: number; leverage: number };
  /** HYPE sent with activate() before the deposit, to activate the account with HYPE (0: the deposit activates it). */
  activationHype: number;
  /**
   * Hyperliquid's one-time activation fee taken from a new account's first deposit (1 USDC on mainnet). Quotes add it
   * to the deposit as "Hyperliquid account setup", so the trading equity is what the quote promised. 0 on testnet,
   * where the funding account pays it.
   */
  activationUsd?: number;
  /** HYPE sent to each new testnet account for Core-to-EVM gas (testnet accounts are activated with USDC). */
  gasHype: number;
  slippageBps: { open: number; close: number };
}

export interface ManifestContract {
  chainId: number;
  address: Address;
  version: string;
  abiHash: string;
  deployTx?: string;
  deployBlock?: number;
}

export interface Manifest {
  version: string;
  env: Env;
  engineMode: EngineMode;
  createdAt: string;
  label: string;
  chains: { hyperEvm: number; elysium: number };
  contracts: Partial<Record<ContractKey, ManifestContract>>;
  tokens: {
    strike: { chainId: number; address: Address | null; symbol: string; decimals: number; testToken: boolean };
    usdc: { hyperEvm: Address | null; elysium: Address | null; decimals: number; mock: boolean };
  };
  params: Record<string, unknown>;
  markets: Array<{ symbol: string; enabled: boolean; tick: number; szDecimals: number; maxBudgetUsd: number; volBounds: { min: number; max: number } }>;
  roles: { owner: Address; operator: Address; quoteSigner: Address; faucetSigner: Address };
  execution?: ExecutionConfig;
  notes: string[];
  signature?: { signer: Address; sig: `0x${string}`; digest: `0x${string}` };
}
