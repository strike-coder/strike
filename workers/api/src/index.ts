import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Env } from "./env";
import { api, engineStub } from "./routes/public";
import { admin } from "./routes/admin";
import { enabledMarkets, loadConfig } from "./config";
import { backfill, getSnapshot, recordObservations, storeVolEstimate, volatility } from "./oracle";
import { kickIndexer } from "./indexer";

export { SimEngine } from "./engine";
export { MarketFeed } from "./market-feed";
export { ChainIndexer } from "./indexer";

const app = new Hono<{ Bindings: Env }>();

/** api.<domain> and testnet-api.<domain> serve only the API: anything else there points to it. */
const isApiHost = (host: string) => /^(testnet-)?api\./.test(host);
app.use("*", async (c, next) => {
  const url = new URL(c.req.url);
  if (isApiHost(url.hostname) && !url.pathname.startsWith("/api")) {
    if (url.pathname === "/") return c.redirect("/api", 302);
    return c.json({ code: "not-found", message: "This host serves the STRIKE API under /api/v1.", details: { docs: `${c.env.SITE_ORIGIN}/docs/public-api`, app: c.env.APP_ORIGIN } }, 404);
  }
  return next();
});

app.use("/api/*", async (c, next) => {
  const allowed = [c.env.APP_ORIGIN, c.env.SITE_ORIGIN].filter(Boolean);
  return cors({ origin: (o) => (allowed.includes(o) ? o : allowed[0]!), allowMethods: ["GET", "POST", "PUT", "DELETE"], credentials: true, maxAge: 600 })(c, next);
});

app.use("/api/*", async (c, next) => {
  await next();
  c.header("x-strike-env", c.env.STRIKE_ENV);
  c.header("cache-control", "no-store");
});

app.route("/api/v1/admin", admin);
app.route("/api/v1", api);

app.get("/api", (c) => c.json({ name: "STRIKE API", version: "v1", env: c.env.STRIKE_ENV, base: `${new URL(c.req.url).origin}/api/v1`, app: c.env.APP_ORIGIN, docs: `${c.env.SITE_ORIGIN}/docs/public-api` }));
app.notFound(async (c) => {
  if (c.req.path.startsWith("/api/")) return c.json({ code: "not-found", message: "No such endpoint.", details: null }, 404);
  if (c.env.ASSETS) return c.env.ASSETS.fetch(c.req.raw);
  return c.text("Not found", 404);
});

async function everyMinute(env: Env) {
  const cfg = await loadConfig(env);
  const markets = enabledMarkets(cfg).map((m) => m.symbol);
  if (markets.length) {
    const snap = await getSnapshot(env, markets);
    if (!snap.stale) await recordObservations(env, snap);
  }
  await kickIndexer(env).catch((e) => console.error("indexer", e));
  if (env.ENGINE_MODE !== "off") await engineStub(env).poke(1_000);
}

async function hourly(env: Env) {
  const cfg = await loadConfig(env);
  for (const m of cfg.manifest.markets) {
    if (env.STRIKE_ENV === "testnet") await backfill(env, m.symbol).catch((e) => console.error("backfill", e));
    await storeVolEstimate(env, await volatility(env, m.symbol));
  }
}

async function daily(env: Env) {
  if (env.ENGINE_MODE !== "sim") return;
  const stub = engineStub(env);
  await (stub.feeBatch() as unknown as Promise<unknown>).catch((e: unknown) => console.error("fee batch", e));
  await (stub.tierSnapshot() as unknown as Promise<unknown>).catch((e: unknown) => console.error("tier snapshot", e));
}

export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (event.cron === "* * * * *") ctx.waitUntil(everyMinute(env));
    else if (event.cron === "0 * * * *") ctx.waitUntil(hourly(env));
    else if (event.cron === "5 0 * * *") ctx.waitUntil(daily(env));
  },
} satisfies ExportedHandler<Env>;
