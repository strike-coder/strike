import { Hono } from "hono";
import { createPublicClient, encodeFunctionData, erc20Abi, formatEther, http, keccak256, recoverMessageAddress, toBytes, type Address } from "viem";
import type { Manifest } from "@strike/chains";
import { faucetAbi, hyperAccountAbi, hyperFactoryAbi } from "@strike/chains/abis";
import type { Env } from "../env";
import { DEFAULT_FLAGS, invalidateConfig, loadConfig } from "../config";
import { requireAdmin } from "../auth";
import { chainOf, contractOf, hasContract, operatorAccount, publicClient, publicRpcUrl, rpcUrl } from "../lib/chain";
import { ApiError, canonicalJson, errorResponse, nowSec, redact } from "../lib/http";
import { hideToken, publishToken, verifyToken } from "../token";
import { backfill } from "../oracle";
import { engineStub } from "./public";
import { gasDripStatus } from "../faucet";
import { fundingBalances, readAccount } from "../lib/hlexec";

type App = { Bindings: Env; Variables: { actor: string } };
export const admin = new Hono<App>();
admin.onError((e, c) => errorResponse(c, e));
admin.use("*", requireAdmin);

async function audit(env: Env, actor: string, action: string, before: unknown, after: unknown) {
  await env.DB.prepare("INSERT INTO admin_audit (actor, action, before_json, after_json, ts) VALUES (?, ?, ?, ?, ?)").bind(actor, action, JSON.stringify(before ?? null), JSON.stringify(after ?? null), nowSec()).run();
}

admin.get("/overview", async (c) => {
  const env = c.env;
  const cfg = await loadConfig(env, true);
  const auditRows = await env.DB.prepare("SELECT * FROM admin_audit ORDER BY id DESC LIMIT 50").all();
  const balances: Record<string, unknown> = {};
  try {
    const op = operatorAccount(env).address;
    for (const id of [cfg.manifest.chains.hyperEvm, cfg.manifest.chains.elysium]) balances[`operatorGas:${id}`] = Number(formatEther(await publicClient(env, id).getBalance({ address: op })));
    balances.operator = op;
  } catch {
    /* key missing */
  }
  if (hasContract(cfg.manifest, "faucetElysium") && cfg.manifest.tokens.strike.address) {
    const f = contractOf(cfg.manifest, "faucetElysium");
    const b = await publicClient(env, f.chainId).readContract({ address: cfg.manifest.tokens.strike.address as Address, abi: erc20Abi, functionName: "balanceOf", args: [f.address] });
    balances.faucetStrike = Number(formatEther(b));
  }
  const engine = env.ENGINE_MODE !== "off" ? await engineStub(env).status().catch(() => null) : null;
  return c.json({ actor: c.get("actor"), env: env.STRIKE_ENV, engineMode: env.ENGINE_MODE, flags: cfg.flags, defaults: DEFAULT_FLAGS(env), token: cfg.token, manifest: cfg.manifest, params: cfg.params, engine, balances, audit: auditRows.results ?? [] });
});

/**
 * Real-execution reconciliation: every live real position compared with Hyperliquid (hedge size, equity),
 * plus the engine wallets, the testnet funding account and the factory heartbeat.
 */
admin.get("/execution", async (c) => {
  const env = c.env;
  const cfg = await loadConfig(env, true);
  const ex = cfg.manifest.execution;
  if (!ex || !hasContract(cfg.manifest, "hlAccountFactory")) return c.json({ configured: false });
  const f = contractOf(cfg.manifest, "hlAccountFactory");
  const client = publicClient(env, f.chainId);
  const rows = ((await env.DB.prepare("SELECT position_id, account, market, state, hedge, e0, deposit, last_equity, hl_stage, updated_at FROM positions WHERE engine_mode = 'hl' AND state IN ('opening','active','closing') ORDER BY created_at").all()).results ?? []) as Array<Record<string, unknown>>;
  const positions = [];
  let mismatches = 0;
  for (const r of rows) {
    try {
      const acc = await readAccount(ex, r.account as Address);
      const venueSz = acc.positions.find((p) => p.coin === r.market)?.szi ?? 0;
      const drift = Math.abs(venueSz - Number(r.hedge ?? 0));
      const equityGap = Math.abs(acc.perp + acc.spotUsdc - Number(r.last_equity ?? 0));
      const ok = drift < 1e-9 || r.state === "opening";
      if (!ok) mismatches++;
      positions.push({ ...r, venue: { szi: venueSz, perp: acc.perp, spot: acc.spotUsdc, withdrawable: acc.withdrawable }, drift, equityGap, ok });
    } catch (e) {
      positions.push({ ...r, error: e instanceof Error ? e.message.slice(0, 160) : String(e) });
    }
  }
  const op = operatorAccount(env).address;
  const [opHype, lastHeartbeat, silence] = await Promise.all([
    client.getBalance({ address: op }),
    client.readContract({ address: f.address, abi: hyperFactoryAbi, functionName: "lastHeartbeat" }),
    client.readContract({ address: f.address, abi: hyperFactoryAbi, functionName: "silencePeriod" }),
  ]);
  const funding = ex.fundingRecipient && env.FUNDING_PRIVATE_KEY ? await fundingBalances(env, ex).catch((e) => ({ error: String(e) })) : null;
  const totals = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(deposit), 0) AS deposits FROM positions WHERE engine_mode = 'hl' AND state IN ('opening','active','closing')").first();
  return c.json({
    configured: true,
    network: ex.network,
    paused: cfg.flags["execution.paused"] === true,
    limits: ex.limits,
    open: totals,
    mismatches,
    positions,
    operator: { address: op, hype: Number(formatEther(opHype)) },
    heartbeat: { last: Number(lastHeartbeat), ageSec: nowSec() - Number(lastHeartbeat), silencePeriod: Number(silence) },
    funding,
    asOf: nowSec(),
  });
});

/** Diagnostics: runs a HyperCore precompile read (coreBalances) as a call and as a gas estimate through each RPC. */
admin.get("/debug/precompile", async (c) => {
  const account = c.req.query("account") as Address;
  const chainId = Number(c.req.query("chain") ?? 999);
  const op = operatorAccount(c.env).address;
  const urls: Record<string, string> = { public: publicRpcUrl(chainId) };
  if (c.env.GOLDSKY_API_KEY) urls.goldsky = rpcUrl(c.env, chainId);
  const data = encodeFunctionData({ abi: hyperAccountAbi, functionName: "coreBalances" });
  const out: Record<string, unknown> = {};
  for (const [name, url] of Object.entries(urls)) {
    const client = createPublicClient({ chain: chainOf(chainId), transport: http(url, { timeout: 12_000, retryCount: 0 }) });
    const r: Record<string, unknown> = {};
    for (const [label, fn] of [
      ["call", () => client.request({ method: "eth_call", params: [{ to: account, data }, "latest"] })],
      ["estimate", () => client.request({ method: "eth_estimateGas", params: [{ from: op, to: account, data }] })],
      ["estimatePending", () => client.request({ method: "eth_estimateGas", params: [{ from: op, to: account, data }, "pending"] as never })],
    ] as const) {
      try {
        r[label] = await fn();
      } catch (e) {
        r[label] = { error: redact(e instanceof Error ? e.message : String(e)).slice(0, 300) };
      }
    }
    out[name] = r;
  }
  const engine = await (engineStub(c.env) as unknown as { probe(a: Address, ch: number): Promise<unknown> }).probe(account, chainId).catch((e: unknown) => ({ error: String(e) }));
  return c.json({ account, chainId, operator: op, results: out, colo: (c.req.raw as unknown as { cf?: { colo?: string } }).cf?.colo ?? null, engine });
});

admin.put("/flags/:key", async (c) => {
  const key = c.req.param("key");
  const { value } = (await c.req.json()) as { value: boolean | string | number };
  if (!(key in DEFAULT_FLAGS(c.env))) throw new ApiError(400, "unknown-flag", `Unknown flag ${key}.`);
  const raw = await c.env.CONFIG.get("flags");
  const flags = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  const before = flags[key];
  flags[key] = value;
  await c.env.CONFIG.put("flags", JSON.stringify(flags));
  await c.env.DB.prepare("INSERT OR REPLACE INTO feature_flags (key, value_json, updated_by, updated_at) VALUES (?, ?, ?, ?)").bind(key, JSON.stringify(value), c.get("actor"), nowSec()).run();
  await audit(c.env, c.get("actor"), `flag.${key}`, before, value);
  invalidateConfig();
  return c.json({ ok: true, key, value });
});

admin.post("/token/verify", async (c) => {
  const { address } = (await c.req.json()) as { address: string };
  const cfg = await loadConfig(c.env, true);
  const v = await verifyToken(c.env, cfg, address);
  const bound = cfg.manifest.tokens.strike.address;
  return c.json({ ...v, manifestBound: Boolean(bound && v.address && bound.toLowerCase() === v.address.toLowerCase()), preview: { badge: v.address ? `CA ${v.address.slice(0, 6)}…${v.address.slice(-4)}` : null, symbol: v.meta.symbol ?? null } });
});

admin.put("/token", async (c) => {
  const { address, confirm } = (await c.req.json()) as { address: string; confirm?: boolean };
  if (!confirm) throw new ApiError(400, "confirm-required", "Review the preview, then confirm.");
  const rec = await publishToken(c.env, c.get("actor"), address);
  return c.json({ ok: true, token: rec });
});

admin.delete("/token", async (c) => {
  await hideToken(c.env, c.get("actor"));
  return c.json({ ok: true });
});

admin.post("/token/denylist", async (c) => {
  const { address } = (await c.req.json()) as { address: string };
  const list = JSON.parse((await c.env.CONFIG.get("token:denylist")) ?? "[]") as string[];
  if (!list.includes(address.toLowerCase())) list.push(address.toLowerCase());
  await c.env.CONFIG.put("token:denylist", JSON.stringify(list));
  await audit(c.env, c.get("actor"), "token.denylist.add", null, address);
  return c.json({ ok: true, denylist: list });
});

admin.get("/manifests", async (c) => {
  const rows = await c.env.DB.prepare("SELECT version, env, signer, activated_at, created_at FROM manifests ORDER BY created_at DESC").all();
  const active = (await loadConfig(c.env, true)).manifest.version;
  return c.json({ active, manifests: rows.results ?? [] });
});

/** ADM-04: upload a signed manifest; the signature must come from the published manifest signer. */
admin.post("/manifests", async (c) => {
  const m = (await c.req.json()) as Manifest;
  if (!m.signature) throw new ApiError(400, "unsigned", "The manifest must be signed.");
  const { signature, ...unsigned } = m;
  const digest = keccak256(toBytes(canonicalJson(unsigned)));
  if (digest !== signature.digest) throw new ApiError(400, "digest-mismatch", "The manifest digest does not match its content.");
  const signer = await recoverMessageAddress({ message: { raw: digest }, signature: signature.sig });
  if (signer.toLowerCase() !== c.env.MANIFEST_SIGNER.toLowerCase()) throw new ApiError(403, "bad-signer", `Signed by ${signer}, not the manifest signer.`);
  if (m.env !== c.env.STRIKE_ENV) throw new ApiError(400, "wrong-env", `This is a ${m.env} manifest.`);
  for (const [k, v] of Object.entries(m.contracts)) {
    if (!v) continue;
    const code = await publicClient(c.env, v.chainId).getCode({ address: v.address }).catch(() => undefined);
    if (!code || code === "0x") throw new ApiError(422, "no-code", `${k} has no code at ${v.address} on chain ${v.chainId}.`);
  }
  await c.env.DB.prepare("INSERT OR REPLACE INTO manifests (version, env, json, signer, created_at) VALUES (?, ?, ?, ?, ?)").bind(m.version, m.env, JSON.stringify(m), signer, nowSec()).run();
  await audit(c.env, c.get("actor"), "manifest.upload", null, { version: m.version });
  return c.json({ ok: true, version: m.version, signer });
});

admin.post("/manifests/:version/activate", async (c) => {
  const row = await c.env.DB.prepare("SELECT json FROM manifests WHERE version = ?").bind(c.req.param("version")).first<{ json: string }>();
  if (!row) throw new ApiError(404, "not-found", "Manifest not found.");
  const before = (await loadConfig(c.env, true)).manifest.version;
  await c.env.CONFIG.put("manifest:active", row.json);
  await c.env.DB.prepare("UPDATE manifests SET activated_at = ? WHERE version = ?").bind(nowSec(), c.req.param("version")).run();
  await audit(c.env, c.get("actor"), "manifest.activate", before, c.req.param("version"));
  invalidateConfig();
  return c.json({ ok: true, active: c.req.param("version") });
});

admin.post("/engine/:action", async (c) => {
  const action = c.req.param("action");
  const stub = engineStub(c.env);
  let out: unknown;
  if (action === "poke") out = await stub.poke(100);
  else if (action === "close-all") out = { closing: await stub.closeAll(c.get("actor")) };
  else if (action === "fee-batch") out = await stub.feeBatch();
  else if (action === "tier-snapshot") out = await stub.tierSnapshot();
  else throw new ApiError(400, "unknown-action", "Unknown engine action.");
  await audit(c.env, c.get("actor"), `engine.${action}`, null, out ?? null);
  return c.json({ ok: true, result: out ?? null });
});

admin.post("/positions/:id/requeue", async (c) => {
  const id = c.req.param("id");
  if (!/^0x[0-9a-fA-F]{64}$/.test(id)) throw new ApiError(400, "bad-position", "Position IDs are 32-byte hex.");
  const out = (await engineStub(c.env).requeue(id, c.get("actor"))) as { ok: boolean; onchain: string; state: string };
  await audit(c.env, c.get("actor"), "position.requeue", null, { id, ...out });
  return c.json(out, out.ok ? 200 : 409);
});

admin.put("/engine/cost-model", async (c) => {
  const { takerFeeBps, slippageBps } = (await c.req.json()) as { takerFeeBps: number; slippageBps: number };
  if (!(takerFeeBps >= 0 && takerFeeBps < 100 && slippageBps >= 0 && slippageBps < 500)) throw new ApiError(400, "bad-cost-model", "Fees and slippage are out of range.");
  const raw = await c.env.CONFIG.get("params:override");
  const before = raw ? JSON.parse(raw) : {};
  const next = { ...before, sim: { takerFeeBps, slippageBps } };
  await c.env.CONFIG.put("params:override", JSON.stringify(next));
  await audit(c.env, c.get("actor"), "engine.cost-model", before, next);
  invalidateConfig();
  return c.json({ ok: true, sim: next.sim });
});

admin.post("/backfill", async (c) => {
  const cfg = await loadConfig(c.env);
  const out: Record<string, number> = {};
  for (const m of cfg.manifest.markets) out[m.symbol] = await backfill(c.env, m.symbol);
  await audit(c.env, c.get("actor"), "oracle.backfill", null, out);
  return c.json({ ok: true, inserted: out });
});

admin.get("/faucet", async (c) => {
  const cfg = await loadConfig(c.env);
  const out: Record<string, unknown> = {};
  for (const k of ["faucetElysium", "faucetHyperEvm"] as const) {
    if (!hasContract(cfg.manifest, k)) continue;
    const f = contractOf(cfg.manifest, k);
    out[k] = { ...f, cooldown: Number(await publicClient(c.env, f.chainId).readContract({ address: f.address, abi: faucetAbi, functionName: "cooldown" })) };
  }
  const claims = await c.env.DB.prepare("SELECT asset, COUNT(*) AS n FROM faucet_claims WHERE ts > ? GROUP BY asset").bind(nowSec() - 86_400).all();
  const gas = await gasDripStatus(c.env).catch((e) => ({ error: String(e) }));
  return c.json({ faucets: out, gasDrip: gas, claims24h: claims.results ?? [] });
});

admin.get("/audit", async (c) => c.json({ audit: (await c.env.DB.prepare("SELECT * FROM admin_audit ORDER BY id DESC LIMIT 200").all()).results ?? [] }));
