import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider } from "wagmi";
import { createRootRoute, createRoute, createRouter, Outlet, redirect, RouterProvider } from "@tanstack/react-router";
import "./styles.css";
import { wagmiConfig } from "./lib/wagmi";
import { Shell } from "./components/Shell";
import { TradePage } from "./routes/Trade";
import { PositionPage, PositionsPage } from "./routes/Positions";
import { StakePage } from "./routes/Stake";
import { ActivityPage, FaucetPage, RescuePage, StatsPage } from "./routes/Misc";
import { AdminPage } from "./routes/Admin";
import { IS_TESTNET } from "./lib/network";

if (IS_TESTNET) document.title = "STRIKE · Testnet app";

const root = createRootRoute({
  component: () => (
    <Shell>
      <Outlet />
    </Shell>
  ),
  notFoundComponent: () => <p className="text-text-2">Page not found.</p>,
});
const r = (path: string, component: () => React.ReactNode) => createRoute({ getParentRoute: () => root, path, component });
const routeTree = root.addChildren([
  createRoute({ getParentRoute: () => root, path: "/", beforeLoad: () => { throw redirect({ to: "/trade" }); } }),
  r("/trade", TradePage),
  r("/positions", PositionsPage),
  r("/positions/$id", PositionPage),
  r("/activity", ActivityPage),
  r("/stake", StakePage),
  r("/stats", StatsPage),
  r("/faucet", FaucetPage),
  r("/admin", AdminPage),
  r("/rescue", RescuePage),
]);
const router = createRouter({ routeTree, defaultPreload: "intent" });
declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </WagmiProvider>
  </StrictMode>,
);
