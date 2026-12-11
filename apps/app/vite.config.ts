import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          web3: ["wagmi", "viem", "@tanstack/react-query"],
          charts: ["lightweight-charts"],
        },
      },
    },
  },
  server: { proxy: { "/api": { target: "https://strike-app-testnet.zeronym.workers.dev", changeOrigin: true } } },
  preview: { proxy: { "/api": { target: "https://strike-app-testnet.zeronym.workers.dev", changeOrigin: true } } },
});
