import { createWalletClient, formatEther, getAddress, isAddress, type Address, type Hex } from "viem";
import { faucetAbi } from "@strike/chains/abis";
import type { Env } from "./env";
import { loadConfig } from "./config";
import { chainOf, contractOf, faucetSignerAccount, hasContract, publicClient, rpcTransport } from "./lib/chain";
import { ApiError, nowSec, sha256Hex } from "./lib/http";

export const FAUCET_ASSETS = {
  tSTRIKE: { amount: 300_000n * 10n ** 18n, display: "300,000 tSTRIKE", faucet: "faucetElysium", token: "strike" },
  tUSDC: { amount: 5_000n * 10n ** 6n, display: "5,000 test USDC", faucet: "faucetHyperEvm", token: "usdcHyperEvm" },
} as const;
export type FaucetAsset = keyof typeof FAUCET_ASSETS;

const DAY = 86_400;
const IP_DAILY_LIMIT = 6;

async function turnstileOk(env: Env, token: string | undefined, ip: string): Promise<boolean> {
  if (!env.TURNSTILE_SECRET) return true;
  if (!token) return false;
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);
  form.append("remoteip", ip);
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
  const j = (await r.json()) as { success: boolean };
  return Boolean(j.success);
}

/**
 * FCT-01: checks Turnstile, the per-wallet (24 h) and per-IP limits, then signs a voucher the wallet
 * submits itself. The faucet contract enforces the 24 h limit again on chain.
 */
export async function faucetVoucher(env: Env, body: { address: string; asset: string; turnstileToken?: string }, ip: string) {
  const cfg = await loadConfig(env);
  if (env.STRIKE_ENV !== "testnet" || cfg.flags["faucet.enabled"] === false) throw new ApiError(403, "faucet-off", "The faucet is off.");
  if (!isAddress(body.address)) throw new ApiError(400, "bad-address", "Enter a valid wallet address.");
  const asset = FAUCET_ASSETS[body.asset as FaucetAsset];
  if (!asset) throw new ApiError(400, "bad-asset", "Unknown faucet asset.");
  if (!(await turnstileOk(env, body.turnstileToken, ip))) throw new ApiError(400, "turnstile", "The bot check failed. Reload and try again.");
  const to = getAddress(body.address) as Address;
  const ipHash = await sha256Hex(`${ip}:${env.SESSION_SECRET ?? "strike"}`);
  const since = nowSec() - DAY;
  const [mine, fromIp] = await Promise.all([
    env.DB.prepare("SELECT MAX(ts) AS last FROM faucet_claims WHERE address = ? AND asset = ? AND ts > ?").bind(to.toLowerCase(), body.asset, since).first<{ last: number | null }>(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM faucet_claims WHERE ip_hash = ? AND ts > ?").bind(ipHash, since).first<{ n: number }>(),
  ]);
  if (mine?.last) throw new ApiError(429, "faucet-wallet-limit", `This wallet already claimed ${body.asset} today. Next claim after ${new Date((mine.last + DAY) * 1000).toISOString().slice(11, 16)} UTC.`, { readyAt: mine.last + DAY });
  if ((fromIp?.n ?? 0) >= IP_DAILY_LIMIT) throw new ApiError(429, "faucet-ip-limit", "Too many faucet claims from this network today.");

  if (!hasContract(cfg.manifest, asset.faucet)) throw new ApiError(503, "faucet-missing", "The faucet contract is not deployed yet.");
  const faucet = contractOf(cfg.manifest, asset.faucet);
  const token = asset.token === "strike" ? cfg.manifest.tokens.strike.address : cfg.manifest.tokens.usdc.hyperEvm;
  if (!token) throw new ApiError(503, "faucet-missing", "The faucet token is not deployed yet.");
  const last = await publicClient(env, faucet.chainId).readContract({ address: faucet.address, abi: faucetAbi, functionName: "lastClaim", args: [to, token as Address] });
  if (last > 0n && Number(last) + DAY > nowSec()) throw new ApiError(429, "faucet-wallet-limit", "This wallet already claimed today.", { readyAt: Number(last) + DAY });

  const deadline = BigInt(nowSec() + 600);
  const signature = await faucetSignerAccount(env).signTypedData({
    domain: { name: "STRIKE Faucet", version: "1", chainId: faucet.chainId, verifyingContract: faucet.address },
    types: { Claim: [{ name: "to", type: "address" }, { name: "token", type: "address" }, { name: "amount", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Claim",
    message: { to, token: token as Address, amount: asset.amount, deadline },
  });
  await env.DB.prepare("INSERT INTO faucet_claims (address, asset, amount, ip_hash, ts) VALUES (?, ?, ?, ?, ?)").bind(to.toLowerCase(), body.asset, asset.amount.toString(), ipHash, nowSec()).run();
  return { chainId: faucet.chainId, faucet: faucet.address, token, amount: asset.amount.toString(), display: asset.display, deadline: deadline.toString(), signature };
}

/**
 * Testnet gas drip: sends a little HyperEVM test HYPE to a wallet that has none, so testers can claim test USDC and
 * trade without hunting for a gas faucet. Paid from the faucet signer's own balance. Limits: one drip per wallet per
 * 24 h, two per network per 24 h, a daily cap across everyone, never to a contract, never to a wallet that already
 * has gas, and a reserve that stays untouched so a drained drip says so instead of failing half-way.
 */
export const GAS_DRIP = {
  wei: 1_000_000_000_000_000n, // 0.001 HYPE: about 100 transactions at HyperEVM testnet gas prices (5 Dec 2026)
  display: "0.001 HYPE",
  minBalance: 300_000_000_000_000n, // wallets with 0.0003 HYPE or more already have enough
  reserve: 2_000_000_000_000_000n,
  dailyCap: 40,
  ipDaily: 2,
} as const;

export function gasDripChain(cfg: Awaited<ReturnType<typeof loadConfig>>): number {
  return cfg.manifest.contracts.accountFactory?.chainId ?? cfg.manifest.chains.hyperEvm;
}

export async function gasDripStatus(env: Env) {
  const cfg = await loadConfig(env);
  const chainId = gasDripChain(cfg);
  const enabled = env.STRIKE_ENV === "testnet" && cfg.flags["faucet.enabled"] !== false && cfg.flags["faucet.gas"] !== false && Boolean(env.FAUCET_SIGNER_PRIVATE_KEY);
  if (!enabled) return { enabled: false as const, chainId };
  const funder = faucetSignerAccount(env).address;
  const balance = await publicClient(env, chainId).getBalance({ address: funder });
  const used = await env.DB.prepare("SELECT COUNT(*) AS n FROM faucet_claims WHERE asset = 'gas' AND ts > ?").bind(nowSec() - DAY).first<{ n: number }>();
  const dripsLeft = balance > GAS_DRIP.reserve ? Number((balance - GAS_DRIP.reserve) / GAS_DRIP.wei) : 0;
  return { enabled: true as const, chainId, funder, balance: formatEther(balance), dripsLeft, today: used?.n ?? 0, dailyCap: GAS_DRIP.dailyCap, display: GAS_DRIP.display };
}

export async function faucetGas(env: Env, body: { address: string; turnstileToken?: string }, ip: string) {
  const cfg = await loadConfig(env);
  if (env.STRIKE_ENV !== "testnet" || cfg.flags["faucet.enabled"] === false || cfg.flags["faucet.gas"] === false) throw new ApiError(403, "faucet-off", "The gas drip is off.");
  const chainId = gasDripChain(cfg);
  if (chainId === 999 || chainId === 99901) throw new ApiError(403, "mainnet-refused", "The gas drip never runs on mainnet.");
  if (!isAddress(body.address)) throw new ApiError(400, "bad-address", "Enter a valid wallet address.");
  if (!(await turnstileOk(env, body.turnstileToken, ip))) throw new ApiError(400, "turnstile", "The bot check failed. Reload and try again.");
  const to = getAddress(body.address) as Address;
  const ipHash = await sha256Hex(`${ip}:${env.SESSION_SECRET ?? "strike"}`);
  const since = nowSec() - DAY;
  const [mine, fromIp, all] = await Promise.all([
    env.DB.prepare("SELECT MAX(ts) AS last FROM faucet_claims WHERE address = ? AND asset = 'gas' AND ts > ?").bind(to.toLowerCase(), since).first<{ last: number | null }>(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM faucet_claims WHERE ip_hash = ? AND asset = 'gas' AND ts > ?").bind(ipHash, since).first<{ n: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM faucet_claims WHERE asset = 'gas' AND ts > ?").bind(since).first<{ n: number }>(),
  ]);
  if (mine?.last) throw new ApiError(429, "faucet-wallet-limit", `This wallet already received gas today. Next drip after ${new Date((mine.last + DAY) * 1000).toISOString().slice(11, 16)} UTC.`, { readyAt: mine.last + DAY });
  if ((fromIp?.n ?? 0) >= GAS_DRIP.ipDaily) throw new ApiError(429, "faucet-ip-limit", "Too many gas drips from this network today.");
  if ((all?.n ?? 0) >= GAS_DRIP.dailyCap) throw new ApiError(429, "faucet-gas-cap", "The gas drip has reached today's limit. Try again tomorrow, or use a HyperEVM testnet faucet.");

  const client = publicClient(env, chainId);
  const [code, balance] = await Promise.all([client.getCode({ address: to }).catch(() => undefined), client.getBalance({ address: to })]);
  if (code && code !== "0x") throw new ApiError(400, "faucet-gas-contract", "Gas is only sent to wallet addresses, not contracts.");
  if (balance >= GAS_DRIP.minBalance) throw new ApiError(409, "faucet-gas-not-needed", `This wallet already has ${Number(formatEther(balance)).toFixed(4)} HYPE for gas.`, { balance: formatEther(balance) });

  const funder = faucetSignerAccount(env);
  const funds = await client.getBalance({ address: funder.address });
  if (funds < GAS_DRIP.reserve + GAS_DRIP.wei) throw new ApiError(503, "faucet-gas-empty", "The gas drip is empty for now. Use a HyperEVM testnet faucet instead.");

  // The claim is recorded before sending so a double click cannot drip twice; it is removed again if sending fails.
  const row = await env.DB.prepare("INSERT INTO faucet_claims (address, asset, amount, ip_hash, ts) VALUES (?, 'gas', ?, ?, ?)").bind(to.toLowerCase(), GAS_DRIP.wei.toString(), ipHash, nowSec()).run();
  const wallet = createWalletClient({ account: funder, chain: chainOf(chainId), transport: rpcTransport(env, chainId, 20_000) });
  let hash: Hex | undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3 && !hash; attempt++) {
    try {
      hash = await wallet.sendTransaction({ to, value: GAS_DRIP.wei, chain: chainOf(chainId), account: funder });
    } catch (e) {
      lastError = e;
      // Two drips at the same moment can race for a nonce; wait and retry with a fresh one.
      if (!/nonce|underpriced|already known/i.test(String((e as Error)?.message ?? e))) break;
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
  }
  if (!hash) {
    await env.DB.prepare("DELETE FROM faucet_claims WHERE rowid = ?").bind(row.meta.last_row_id).run();
    console.warn("gas drip failed", lastError);
    throw new ApiError(502, "faucet-gas-failed", "Sending gas failed. Try again in a minute.");
  }
  return { chainId, hash, to, amount: GAS_DRIP.wei.toString(), display: GAS_DRIP.display };
}
