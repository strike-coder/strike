import { TOKEN_LOGOS } from "./token-logos";

export type TokenCategory = "major" | "l1" | "defi" | "ai" | "meme";

export interface TokenInfo {
  symbol: string;
  name: string;
  category: TokenCategory;
}

/** Display names and groups for the listed markets. Prices, ticks and limits come from /markets. */
export const TOKENS: Record<string, TokenInfo> = Object.fromEntries(
  (
    [
      ["BTC", "Bitcoin", "major"],
      ["ETH", "Ethereum", "major"],
      ["SOL", "Solana", "major"],
      ["HYPE", "Hyperliquid", "major"],
      ["XRP", "XRP", "major"],
      ["BNB", "BNB", "major"],
      ["DOGE", "Dogecoin", "meme"],
      ["ADA", "Cardano", "l1"],
      ["TRX", "TRON", "l1"],
      ["AVAX", "Avalanche", "l1"],
      ["LINK", "Chainlink", "defi"],
      ["DOT", "Polkadot", "l1"],
      ["LTC", "Litecoin", "l1"],
      ["BCH", "Bitcoin Cash", "l1"],
      ["XLM", "Stellar", "l1"],
      ["HBAR", "Hedera", "l1"],
      ["SUI", "Sui", "l1"],
      ["APT", "Aptos", "l1"],
      ["NEAR", "NEAR Protocol", "l1"],
      ["ZEC", "Zcash", "l1"],
      ["XMR", "Monero", "l1"],
      ["AAVE", "Aave", "defi"],
      ["UNI", "Uniswap", "defi"],
      ["CRV", "Curve", "defi"],
      ["ENA", "Ethena", "defi"],
      ["ONDO", "Ondo", "defi"],
      ["ARB", "Arbitrum", "l1"],
      ["TAO", "Bittensor", "ai"],
      ["FET", "Artificial Superintelligence Alliance", "ai"],
      ["RENDER", "Render", "ai"],
      ["INJ", "Injective", "defi"],
      ["TIA", "Celestia", "l1"],
      ["WLD", "Worldcoin", "ai"],
      ["JUP", "Jupiter", "defi"],
      ["TRUMP", "Official Trump", "meme"],
      ["PUMP", "Pump.fun", "meme"],
      ["WIF", "dogwifhat", "meme"],
      ["PENGU", "Pudgy Penguins", "meme"],
      ["POL", "Polygon", "l1"],
      ["ATOM", "Cosmos", "l1"],
    ] as Array<[string, string, TokenCategory]>
  ).map(([symbol, name, category]) => [symbol, { symbol, name, category }]),
);

export const CATEGORY_LABEL: Record<TokenCategory | "all", string> = { all: "All", major: "Majors", l1: "Layer 1 & 2", defi: "DeFi", ai: "AI", meme: "Memes" };

export const tokenName = (symbol: string) => TOKENS[symbol]?.name ?? symbol;
export const tokenLogo = (symbol: string): string | null => TOKEN_LOGOS[symbol] ?? null;
export const isListed = (symbol: string) => symbol in TOKENS;
