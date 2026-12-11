import { describe, expect, it } from "vitest";
import { formatPx, formatSz, formatUsd } from "../src/lib/hlexec";

describe("Hyperliquid formatting", () => {
  it("keeps 5 significant figures and the decimal cap", () => {
    expect(formatPx(3456.789, 4)).toBe("3456.8"); // ETH: szDecimals 4 -> max 2 decimals, 5 sig figs
    expect(formatPx(97123.456, 5)).toBe("97123"); // BTC
    expect(formatPx(123456.7, 5)).toBe("123457"); // integers above 5 digits are valid
    expect(formatPx(187.4567, 2)).toBe("187.46"); // SOL
    expect(formatPx(0.123456, 0)).toBe("0.12346");
  });
  it("rounds buys up and sells down", () => {
    expect(formatPx(3456.701, 4, "buy")).toBe("3456.8");
    expect(formatPx(3456.799, 4, "sell")).toBe("3456.7");
  });
  it("truncates sizes to the lot", () => {
    expect(formatSz(0.012349, 4)).toBe("0.0123");
    expect(formatSz(-1.999, 2)).toBe("1.99");
    expect(formatSz(0.00001, 4)).toBe("0");
  });
  it("formats USDC micro amounts", () => {
    expect(formatUsd(25_500_000n)).toBe("25.5");
    expect(formatUsd(2_000_000n)).toBe("2");
    expect(formatUsd(1n)).toBe("0.000001");
  });
});

import { redact } from "../src/lib/http";
describe("redact", () => {
  it("removes RPC secrets from error text", () => {
    const m = "HTTP request failed.\nStatus: 401\nURL: https://edge.goldsky.com/standard/evm/998?secret=gs_edge_abc123XYZ";
    expect(redact(m)).not.toContain("abc123XYZ");
    expect(redact("https://x.io/rpc?key=supersecret&x=1")).toBe("https://x.io/rpc?key=***&x=1");
  });
});
