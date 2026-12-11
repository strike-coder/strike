import { Link } from "@tanstack/react-router";
import { IS_TESTNET } from "../lib/network";
import { SITE } from "./Shell";

type What = "usdc" | "gas" | "token";

const MAINNET: Record<What, { label: string; href: string }> = {
  usdc: { label: "How to get USDC", href: "/docs/quickstart#before-you-start" },
  gas: { label: "How to get HYPE on HyperEVM", href: "/docs/quickstart#before-you-start" },
  token: { label: "Where to get", href: "/docs/token" },
};

const TESTNET: Record<What, string> = {
  usdc: "Get test USDC",
  gas: "Get test HYPE on the Faucet page",
  token: "Get test",
};

/** Where to get funds: the Faucet page on testnet, the docs on mainnet. `symbol` is appended for the token. */
export function FundsLink({ what, symbol, className, onClick }: { what: What; symbol?: string; className?: string; onClick?: () => void }) {
  const suffix = what === "token" && symbol ? ` ${symbol}` : "";
  if (IS_TESTNET)
    return (
      <Link to="/faucet" className={className} onClick={onClick}>
        {TESTNET[what]}
        {suffix}
      </Link>
    );
  const m = MAINNET[what];
  return (
    <a href={`${SITE}${m.href}`} target="_blank" rel="noreferrer" className={className}>
      {m.label}
      {suffix}
    </a>
  );
}
