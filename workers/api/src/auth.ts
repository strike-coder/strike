import type { Context, Next } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { getAddress, recoverMessageAddress, type Hex } from "viem";
import { parseSiweMessage } from "viem/siwe";
import type { Env } from "./env";
import { ApiError, nowSec, randomHex } from "./lib/http";

const COOKIE = "strike_session";
const TTL = 24 * 3_600;

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function secret(env: Env): string {
  if (!env.SESSION_SECRET) throw new ApiError(503, "session-unavailable", "Sign-in is not configured.");
  return env.SESSION_SECRET;
}

export async function issueNonce(env: Env): Promise<string> {
  const nonce = randomHex(16).slice(2);
  await env.DB.prepare("INSERT INTO siwe_nonces (nonce, issued_at) VALUES (?, ?)").bind(nonce, nowSec()).run();
  return nonce;
}

/** EIP-4361 sign-in: checks domain, nonce (single use, 10 min) and the EOA signature; sets a 24 h HttpOnly cookie. */
export async function verifySiwe(c: Context<{ Bindings: Env }>, message: string, signature: Hex): Promise<string> {
  const env = c.env;
  const parsed = parseSiweMessage(message);
  const host = new URL(c.req.url).host;
  if (!parsed.address || !parsed.nonce || parsed.domain !== host) throw new ApiError(400, "siwe-invalid", "The sign-in message is not for this site.");
  if (parsed.expirationTime && parsed.expirationTime.getTime() < Date.now()) throw new ApiError(400, "siwe-expired", "The sign-in message has expired.");
  const row = await env.DB.prepare("SELECT issued_at, used_at FROM siwe_nonces WHERE nonce = ?").bind(parsed.nonce).first<{ issued_at: number; used_at: number | null }>();
  if (!row || row.used_at || nowSec() - row.issued_at > 600) throw new ApiError(400, "siwe-nonce", "The sign-in request expired. Try again.");
  const recovered = await recoverMessageAddress({ message, signature });
  if (recovered.toLowerCase() !== parsed.address.toLowerCase()) throw new ApiError(401, "siwe-signature", "The signature does not match the wallet.");
  await env.DB.prepare("UPDATE siwe_nonces SET used_at = ? WHERE nonce = ?").bind(nowSec(), parsed.nonce).run();
  const address = getAddress(parsed.address);
  const exp = nowSec() + TTL;
  const payload = `${address}.${exp}`;
  setCookie(c, COOKIE, `${payload}.${await hmac(secret(env), payload)}`, { httpOnly: true, secure: true, sameSite: "Lax", path: "/", maxAge: TTL });
  return address;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function sessionAddress(c: Context<any>): Promise<string | null> {
  const raw = getCookie(c, COOKIE);
  const env = c.env as Env;
  if (!raw || !env.SESSION_SECRET) return null;
  const [address, exp, sig] = raw.split(".");
  if (!address || !exp || !sig) return null;
  if (Number(exp) < nowSec()) return null;
  if ((await hmac(env.SESSION_SECRET, `${address}.${exp}`)) !== sig) return null;
  return address;
}

export function logout(c: Context<{ Bindings: Env }>) {
  deleteCookie(c, COOKIE, { path: "/" });
}

export function isAdmin(env: Env, address: string | null): boolean {
  if (!address) return false;
  return env.ADMIN_ADDRESSES.split(",").map((a) => a.trim().toLowerCase()).filter(Boolean).includes(address.toLowerCase());
}

/** Admin routes: wallet sign-in by an address on the admin list (Cloudflare Access replaces this once enabled). */
export async function requireAdmin(c: Context<{ Bindings: Env; Variables: { actor: string } }>, next: Next) {
  const address = await sessionAddress(c);
  if (!isAdmin(c.env, address)) return c.json({ code: "forbidden", message: "Sign in with an admin wallet.", details: null }, 403);
  c.set("actor", address!);
  await next();
}
