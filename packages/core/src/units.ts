/** USDC has 6 decimals on HyperEVM and Elysium; STRIKE and HYPE have 18. */
export const USDC_DECIMALS = 6;
export const STRIKE_DECIMALS = 18;

/** Rounds up to micro-USDC so a required deposit is never short. */
export function usdToMicroCeil(usd: number): bigint {
  return BigInt(Math.ceil(usd * 1e6 - 1e-6));
}

export function usdToMicro(usd: number): bigint {
  return BigInt(Math.round(usd * 1e6));
}

export function microToUsd(micro: bigint | number | string): number {
  return Number(BigInt(micro)) / 1e6;
}

export function tokensToWei(amount: number, decimals = STRIKE_DECIMALS): bigint {
  // Split to keep precision for 18 decimals.
  const fixed = amount.toFixed(Math.min(decimals, 12));
  const [whole, frac = ""] = fixed.split(".");
  return BigInt(whole!) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
}

export function weiToTokens(wei: bigint | string, decimals = STRIKE_DECIMALS): number {
  const v = BigInt(wei);
  const base = 10n ** BigInt(decimals);
  return Number(v / base) + Number(v % base) / Number(base);
}
