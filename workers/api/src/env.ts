export interface Env {
  DB: D1Database;
  CONFIG: KVNamespace;
  ASSETS?: Fetcher;
  SIM_ENGINE: DurableObjectNamespace;
  MARKET_FEED: DurableObjectNamespace;
  CHAIN_INDEXER: DurableObjectNamespace;

  STRIKE_ENV: "testnet" | "mainnet";
  ENGINE_MODE: "sim" | "testnet" | "mainnet" | "off";
  APP_ORIGIN: string;
  SITE_ORIGIN: string;
  /** Comma-separated admin wallet addresses (wallet sign-in until Cloudflare Access is enabled). */
  ADMIN_ADDRESSES: string;
  /** Hyperliquid API used for prices and the oracle (mainnet data in sim mode, DEC-16). */
  HL_API: string;
  MANIFEST_SIGNER: string;

  GOLDSKY_API_KEY?: string;
  SESSION_SECRET?: string;
  SIM_OPERATOR_PRIVATE_KEY?: string;
  QUOTE_SIGNER_PRIVATE_KEY?: string;
  FAUCET_SIGNER_PRIVATE_KEY?: string;
  /** Seed for the per-position Hyperliquid API wallets (real execution). */
  /** Page where STRIKE trades, with {address} for the token address (e.g. the launch platform's token page). */
  TOKEN_TRADE_URL?: string;
  ENGINE_AGENT_SEED?: string;
  /** Testnet only: key of the funding account that credits new accounts on Hyperliquid testnet. */
  FUNDING_PRIVATE_KEY?: string;
  TURNSTILE_SECRET?: string;
  TURNSTILE_SITE_KEY?: string;
  ALERT_WEBHOOK_URL?: string;
}
