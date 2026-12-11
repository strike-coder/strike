import { erc20Abi, getAddress, isAddress, type Address } from "viem";
import { burnAbi, feeReservationAbi, stakingAbi } from "@strike/chains/abis";
import type { Env } from "./env";
import { hasContract, contractOf, publicClient } from "./lib/chain";
import { invalidateConfig, loadConfig, type RuntimeConfig, type TokenRecord } from "./config";
import { ApiError, nowSec } from "./lib/http";

const LAUNCH_SUPPLY = 1_000_000_000n;
const LAUNCHCRAFT_API = "https://api-mainnet.uselaunchcraft.xyz";
const LAUNCHCRAFT_HOOK = "0x56b0c93965Ec2107060dDBE2285f920019bce0cc".toLowerCase();

export interface TokenMarket {
  priceUsd: number | null;
  priceHype: number | null;
  marketCapUsd: number | null;
  totalSupply: number | null;
  burned: number | null;
  staked: number | null;
  holders: number | null;
  change24hPct: number | null;
  volume24hHype: number | null;
  marketOk: boolean;
  stale: boolean;
  source: string;
  asOf: number;
}

function hypeUsdOf(meta: unknown): number | null {
  const h = (meta as { hypeUsd?: unknown } | undefined)?.hypeUsd;
  if (typeof h === "number") return h;
  if (h && typeof h === "object") {
    for (const k of ["usd", "price", "value", "hypeUsd"]) {
      const v = (h as Record<string, unknown>)[k];
      if (typeof v === "number") return v;
      if (typeof v === "string" && !Number.isNaN(Number(v))) return Number(v);
    }
  }
  return null;
}

async function launchCraftToken(address: string): Promise<{ launch: Record<string, unknown>; pool: Record<string, unknown>; totalSupply: string; meta?: unknown } | null> {
  const res = await fetch(`${LAUNCHCRAFT_API}/v1/launches/99901/${address}`, { headers: { accept: "application/json" } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`launch platform ${res.status}`);
  return (await res.json()) as never;
}

/** Token market data (TOK-06): LaunchCraft on mainnet, the burn module's mock price on testnet. */
export async function tokenMarket(env: Env, cfg: RuntimeConfig): Promise<TokenMarket | null> {
  if (!cfg.token.revealed || !cfg.token.address) return null;
  const cached = await env.CONFIG.get("token:market");
  if (cached) {
    const m = JSON.parse(cached) as TokenMarket;
    if (nowSec() - m.asOf < 30) return m;
  }
  let m: TokenMarket;
  const token = cfg.token.address as Address;
  const chainId = cfg.token.chainId;
  const client = publicClient(env, chainId);
  const supplyWei = await client.readContract({ address: token, abi: erc20Abi, functionName: "totalSupply" });
  const decimals = cfg.token.decimals ?? 18;
  const supply = Number(supplyWei / 10n ** BigInt(decimals - 6)) / 1e6;
  let staked: number | null = null;
  if (hasContract(cfg.manifest, "staking")) {
    const s = contractOf(cfg.manifest, "staking");
    const t = await client.readContract({ address: s.address, abi: stakingAbi, functionName: "totalStaked" });
    staked = Number(t / 10n ** 12n) / 1e6;
  }
  if (env.STRIKE_ENV === "testnet" && hasContract(cfg.manifest, "burn")) {
    const b = contractOf(cfg.manifest, "burn");
    const [price, ok] = await Promise.all([
      client.readContract({ address: b.address, abi: burnAbi, functionName: "mockPrice" }),
      client.readContract({ address: b.address, abi: burnAbi, functionName: "marketOk" }),
    ]);
    const priceUsd = Number(price) / 1e18;
    m = { priceUsd, priceHype: null, marketCapUsd: priceUsd * supply, totalSupply: supply, burned: 1e9 - supply, staked, holders: null, change24hPct: null, volume24hHype: null, marketOk: ok, stale: !ok, source: "testnet mock price (burn module)", asOf: nowSec() };
  } else {
    const lc = await launchCraftToken(token);
    const hypeUsd = hypeUsdOf(lc?.meta);
    const priceHype = lc ? Number(lc.launch.priceE18) / 1e18 : null;
    const priceUsd = priceHype !== null && hypeUsd !== null ? priceHype * hypeUsd : null;
    const stale = Boolean((lc?.meta as { stale?: boolean } | undefined)?.stale) || priceUsd === null;
    m = {
      priceUsd,
      priceHype,
      marketCapUsd: priceUsd !== null ? priceUsd * supply : null,
      totalSupply: supply,
      burned: 1e9 - supply,
      staked,
      holders: lc ? Number(lc.launch.holders ?? 0) : null,
      change24hPct: lc ? Number(lc.launch.priceChange24hBps ?? 0) / 100 : null,
      volume24hHype: lc ? Number(lc.launch.volume24h ?? 0) / 1e18 : null,
      marketOk: !stale,
      stale,
      source: "Launch platform market data",
      asOf: nowSec(),
    };
  }
  await env.CONFIG.put("token:market", JSON.stringify(m), { expirationTtl: 120 });
  return m;
}

export interface RevealCheck {
  key: string;
  label: string;
  status: "pass" | "fail" | "skipped";
  detail: string;
}

/** TOK-03 reveal checks. Any failure blocks publishing and names the check. */
export async function verifyToken(env: Env, cfg: RuntimeConfig, raw: string): Promise<{ address: Address | null; checks: RevealCheck[]; ok: boolean; meta: { name?: string; symbol?: string; decimals?: number; poolId?: string } }> {
  const checks: RevealCheck[] = [];
  const meta: { name?: string; symbol?: string; decimals?: number; poolId?: string } = {};
  if (!isAddress(raw, { strict: false })) {
    checks.push({ key: "format", label: "Address format", status: "fail", detail: "Not a valid EVM address." });
    return { address: null, checks, ok: false, meta };
  }
  const address = getAddress(raw);
  checks.push({ key: "format", label: "Address format", status: "pass", detail: `Checksummed: ${address}` });
  const chainId = cfg.manifest.chains.elysium;
  const client = publicClient(env, chainId);

  const deny = JSON.parse((await env.CONFIG.get("token:denylist")) ?? "[]") as string[];
  const denied = deny.map((d) => d.toLowerCase()).includes(address.toLowerCase());
  checks.push({ key: "denylist", label: "Not on the deny-list", status: denied ? "fail" : "pass", detail: denied ? "This address is on the deny-list." : "Clear." });

  const code = await client.getCode({ address }).catch(() => undefined);
  const hasCode = Boolean(code && code !== "0x");
  checks.push({ key: "bytecode", label: `Contract exists on chain ${chainId}`, status: hasCode ? "pass" : "fail", detail: hasCode ? `${(code!.length - 2) / 2} bytes of code.` : "No contract code at this address on Elysium." });
  if (!hasCode) return { address, checks, ok: false, meta };

  try {
    const [name, symbol, decimals, supply] = await Promise.all([
      client.readContract({ address, abi: erc20Abi, functionName: "name" }),
      client.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
      client.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
      client.readContract({ address, abi: erc20Abi, functionName: "totalSupply" }),
    ]);
    Object.assign(meta, { name, symbol, decimals });
    checks.push({ key: "erc20", label: "ERC-20 name, symbol and decimals", status: "pass", detail: `${name} (${symbol}), ${decimals} decimals.` });
    const max = LAUNCH_SUPPLY * 10n ** BigInt(decimals);
    const supplyOk = supply > 0n && supply <= max && supply >= max / 2n;
    checks.push({
      key: "supply",
      label: "Total supply matches the 1,000,000,000 launch supply less burns",
      status: supplyOk ? "pass" : "fail",
      detail: `On chain: ${(Number(supply / 10n ** BigInt(decimals))).toLocaleString("en-US")} tokens.`,
    });
  } catch {
    checks.push({ key: "erc20", label: "ERC-20 name, symbol and decimals", status: "fail", detail: "The contract did not answer ERC-20 calls." });
  }

  if (env.STRIKE_ENV === "testnet") {
    checks.push({ key: "launchpad", label: "Listed on the launch platform with its HYPE pool", status: "skipped", detail: "The launch platform has no testnet; the testnet uses the tSTRIKE test token." });
  } else {
    try {
      const lc = await launchCraftToken(address);
      const hook = String(lc?.pool?.hook ?? "").toLowerCase();
      const ok = Boolean(lc && hook === LAUNCHCRAFT_HOOK);
      if (lc?.pool?.poolId) meta.poolId = String(lc.pool.poolId);
      checks.push({ key: "launchpad", label: "Listed on the launch platform with its HYPE pool", status: ok ? "pass" : "fail", detail: ok ? `Pool ${meta.poolId}` : lc ? "The pool is not the launch platform's official pool for this token." : "The launch platform does not list this token." });
    } catch (e) {
      checks.push({ key: "launchpad", label: "Listed on the launch platform with its HYPE pool", status: "fail", detail: `Launch platform API error: ${e instanceof Error ? e.message : String(e)}` });
    }
  }
  const ok = checks.every((c) => c.status !== "fail");
  return { address, checks, ok, meta };
}

export async function publishToken(env: Env, actor: string, raw: string): Promise<TokenRecord> {
  const cfg = await loadConfig(env, true);
  const v = await verifyToken(env, cfg, raw);
  if (!v.ok || !v.address) throw new ApiError(422, "reveal-checks-failed", "Reveal blocked: a check failed.", v.checks);
  const before = cfg.token;
  const now = nowSec();
  await env.DB.prepare(
    `INSERT INTO token_config (env, chain_id, address, revealed, name, symbol, decimals, pool_id, market_source, verification_json, revealed_by, revealed_at, updated_at)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(env) DO UPDATE SET chain_id=excluded.chain_id, address=excluded.address, revealed=1, name=excluded.name, symbol=excluded.symbol, decimals=excluded.decimals,
       pool_id=excluded.pool_id, market_source=excluded.market_source, verification_json=excluded.verification_json, revealed_by=excluded.revealed_by, revealed_at=excluded.revealed_at, updated_at=excluded.updated_at`,
  )
    .bind(env.STRIKE_ENV, cfg.manifest.chains.elysium, v.address, v.meta.name ?? null, v.meta.symbol ?? null, v.meta.decimals ?? null, v.meta.poolId ?? null, env.STRIKE_ENV === "testnet" ? "testnet-mock" : "launch-platform", JSON.stringify(v.checks), actor, now, now)
    .run();
  await env.CONFIG.delete("token:record");
  await env.CONFIG.delete("token:market");
  await env.DB.prepare("INSERT INTO admin_audit (actor, action, before_json, after_json, ts) VALUES (?, 'token.reveal', ?, ?, ?)").bind(actor, JSON.stringify(before), JSON.stringify({ address: v.address, checks: v.checks }), now).run();
  invalidateConfig();
  return (await loadConfig(env, true)).token;
}

export async function hideToken(env: Env, actor: string) {
  const now = nowSec();
  await env.DB.prepare("UPDATE token_config SET revealed = 0, updated_at = ? WHERE env = ?").bind(now, env.STRIKE_ENV).run();
  await env.CONFIG.delete("token:record");
  await env.CONFIG.delete("token:market");
  await env.DB.prepare("INSERT INTO admin_audit (actor, action, before_json, after_json, ts) VALUES (?, 'token.hide', NULL, NULL, ?)").bind(actor, now).run();
  invalidateConfig();
}

export { feeReservationAbi };
