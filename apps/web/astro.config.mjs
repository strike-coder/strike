import { defineConfig } from "astro/config";
import mdx from "@astrojs/mdx";
import sitemap from "@astrojs/sitemap";
import tailwindcss from "@tailwindcss/vite";

// The site is fully static and served by the assets-only Worker `strike-web`.
export default defineConfig({
  site: process.env.SITE_URL ?? "https://trystrike.pro",
  trailingSlash: "never",
  build: { format: "file", inlineStylesheets: "never" },
  integrations: [mdx(), sitemap({ filter: (page) => !page.includes("/404") })],
  // No inline scripts, so the CSP can stay script-src 'self'.
  vite: { plugins: [tailwindcss()], build: { assetsInlineLimit: 0 } },
  markdown: { shikiConfig: { theme: "github-dark-default" } },
});
