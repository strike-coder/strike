import { createConfig, http } from "wagmi";
import { injected, walletConnect } from "wagmi/connectors";
import { elysium, elysiumTestnet, hyperEvm, hyperEvmTestnet } from "@strike/chains";
import { IS_TESTNET } from "./network";

/** Reown (WalletConnect) project ID. Public by design: it identifies the app to the relay, it is not a secret. */
export const REOWN_PROJECT_ID = (import.meta.env.VITE_REOWN_PROJECT_ID as string | undefined) ?? "972ae484dd974f1c5e2c08b056586b70";

const origin = typeof location === "undefined" ? "https://app.trystrike.pro" : location.origin;

/**
 * Wallets: EIP-6963 discovery of installed browser wallets (MetaMask, Rabby and others), plus WalletConnect for
 * mobile wallets and phones scanning a QR code. Reown's own modal is off (showQrModal: false); STRIKE draws its
 * own dialog from the pairing URI. Browser reads use the public RPCs; the paid RPC key stays on the server.
 */
export const wagmiConfig = createConfig({
  chains: IS_TESTNET ? [hyperEvmTestnet, elysiumTestnet] : [hyperEvm, elysium],
  connectors: [
    injected({ shimDisconnect: true }),
    walletConnect({
      projectId: REOWN_PROJECT_ID,
      showQrModal: false,
      metadata: {
        name: "STRIKE",
        description: "Synthetic calls and puts with a USDC loss budget, hedged on Hyperliquid.",
        url: origin,
        icons: [`${origin}/icon-512.png`],
        redirect: { universal: origin },
      },
    }),
  ],
  multiInjectedProviderDiscovery: true,
  transports: {
    [elysium.id]: http(),
    [hyperEvm.id]: http(),
    [elysiumTestnet.id]: http(),
    [hyperEvmTestnet.id]: http(),
  },
});

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}

export type ChainId = (typeof wagmiConfig)["chains"][number]["id"];
