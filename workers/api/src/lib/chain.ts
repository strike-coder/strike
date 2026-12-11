import { createPublicClient, createWalletClient, fallback, http, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { CHAINS, type ContractKey, type Manifest } from "@strike/chains";
import type { Env } from "../env";
import { ApiError } from "./http";

export function publicRpcUrl(chainId: number): string {
  const c = CHAINS[chainId];
  if (!c) throw new ApiError(500, "unknown-chain", `No RPC for chain ${chainId}`);
  return c.rpcUrls.default.http[0]!;
}

/** The preferred RPC: Goldsky when a key is set, else the network's public RPC. */
export function rpcUrl(env: Env, chainId: number): string {
  if (env.GOLDSKY_API_KEY) return `https://edge.goldsky.com/standard/evm/${chainId}?secret=${env.GOLDSKY_API_KEY}`;
  return publicRpcUrl(chainId);
}

/** HyperEVM networks, whose contracts read HyperCore through precompiles. */
const HYPEREVM = new Set([998, 999]);

/**
 * Goldsky first with the public RPC as fallback, so an expired or rejected key never takes the chain away.
 * `preferPublic` puts the network's own RPC first: on HyperEVM, transactions whose execution reads HyperCore
 * precompiles (settle, failOpen) must be estimated by Hyperliquid's node; a third-party node can answer those
 * reads with a failure, which reverts the estimate instead of erroring, so a fallback would never kick in.
 */
export function rpcTransport(env: Env, chainId: number, timeout = 12_000, preferPublic = false): Transport {
  const pub = http(publicRpcUrl(chainId), { timeout, retryCount: 1 });
  if (!env.GOLDSKY_API_KEY) return pub;
  const gs = http(rpcUrl(env, chainId), { timeout, retryCount: 0 });
  return fallback(preferPublic ? [pub, gs] : [gs, pub], { rank: false, retryCount: 1 });
}

export function chainOf(chainId: number): Chain {
  const c = CHAINS[chainId];
  if (!c) throw new ApiError(500, "unknown-chain", `Unknown chain ${chainId}`);
  return c;
}

/**
 * A new client per call. Never share one across requests: with multicall batching, a shared client merges
 * reads from concurrent requests into one call made from the first request's context, and Workers cancel
 * the other requests as hung ("code had hung and would never generate a response"). Reads made through the
 * same client inside one request still batch.
 */
export function publicClient(env: Env, chainId: number): PublicClient {
  return createPublicClient({ chain: chainOf(chainId), transport: rpcTransport(env, chainId), batch: { multicall: true } }) as PublicClient;
}

function accountFrom(key: string | undefined, name: string): PrivateKeyAccount {
  if (!key) throw new ApiError(503, "key-missing", `${name} is not configured`);
  return privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);
}

export const operatorAccount = (env: Env) => accountFrom(env.SIM_OPERATOR_PRIVATE_KEY, "Operator key");
export const quoteSignerAccount = (env: Env) => accountFrom(env.QUOTE_SIGNER_PRIVATE_KEY, "Quote signer key");
export const faucetSignerAccount = (env: Env) => accountFrom(env.FAUCET_SIGNER_PRIVATE_KEY, "Faucet signer key");

export function operatorWallet(env: Env, chainId: number): WalletClient {
  if (chainId === 999 || chainId === 99901) {
    if (env.ENGINE_MODE === "sim") throw new ApiError(500, "mainnet-refused", "The sim operator never writes to mainnet");
  }
  return createWalletClient({ account: operatorAccount(env), chain: chainOf(chainId), transport: rpcTransport(env, chainId, 20_000, HYPEREVM.has(chainId)) });
}

export function contractOf(m: Manifest, key: ContractKey): { address: Address; chainId: number } {
  const c = m.contracts[key];
  if (!c) throw new ApiError(503, "contract-missing", `Contract ${key} is not in the active manifest`);
  return { address: c.address, chainId: c.chainId };
}

export function hasContract(m: Manifest, key: ContractKey): boolean {
  return Boolean(m.contracts[key]?.address);
}
