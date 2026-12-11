import { ZodError } from "zod";
import type { Context } from "hono";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const nowSec = () => Math.floor(Date.now() / 1000);

export function source<T extends object>(data: T, src: string, asOf = nowSec()): T & { source: string; asOf: number } {
  return { ...data, source: src, asOf };
}

/** Removes credentials that RPC and HTTP libraries put into error text (URLs with ?secret=, api keys, bearer tokens). */
export function redact(text: string): string {
  return text
    .replace(/([?&](?:secret|key|apikey|api_key|token)=)[^&\s"']+/gi, "$1***")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/g, "$1***")
    .replace(/gs_edge_[A-Za-z0-9]+/g, "gs_edge_***");
}

export function errorResponse(c: Context, e: unknown) {
  if (e instanceof ApiError) return c.json({ code: e.code, message: redact(e.message), details: e.details ?? null }, e.status as 400);
  // A request body that fails validation is the caller's mistake: say which field and why.
  if (e instanceof ZodError) {
    const first = e.issues[0];
    const field = first?.path.join(".") || "body";
    return c.json({ code: "bad-request", message: `${field}: ${first?.message ?? "invalid value"}`, details: e.issues.slice(0, 5) }, 400);
  }
  if (e instanceof Error && /^hyperliquid /.test(e.message)) {
    console.warn("venue busy", e.message);
    return c.json({ code: "venue-busy", message: "Hyperliquid's prices are briefly unavailable. Try again in a few seconds.", details: null }, 503);
  }
  console.error("unhandled", e);
  const message = e instanceof Error ? e.message : String(e);
  return c.json({ code: "internal", message: "Something went wrong on our side. Try again in a moment.", details: redact(message).slice(0, 300) }, 500);
}

export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomHex(bytes = 32): `0x${string}` {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return `0x${[...a].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function clientIp(c: Context): string {
  return c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for") ?? "0.0.0.0";
}

/** Stable JSON (sorted keys) for hashing documents such as quotes and manifests. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .filter((k) => o[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}
