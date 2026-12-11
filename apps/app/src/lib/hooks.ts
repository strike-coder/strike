import { useCallback, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAccount, useConfig, useSwitchChain } from "wagmi";
import { simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { BaseError, ContractFunctionRevertedError, type Abi, type Address } from "viem";
import { create } from "zustand";
import { CHAINS, explorerTx } from "@strike/chains";
import { api, post, type AppConfig, type Health, type MarketRow } from "./api";
import { IS_TESTNET } from "./network";

export const useAppConfig = () => useQuery({ queryKey: ["config"], queryFn: () => api<AppConfig>("/config"), staleTime: 30_000, refetchInterval: 60_000 });
export const useHealth = () => useQuery({ queryKey: ["health"], queryFn: () => api<Health>("/health"), refetchInterval: 15_000 });
export const useMarkets = (fast = false) =>
  useQuery({ queryKey: ["markets"], queryFn: () => api<{ markets: MarketRow[]; stale: boolean; source: string; asOf: number }>("/markets"), refetchInterval: fast ? 2_000 : 10_000 });

export function useNow(intervalMs = 1_000) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

// ------------------------------------------------------------------ toasts

export interface Toast {
  id: number;
  kind: "info" | "success" | "error";
  title: string;
  body?: string;
  href?: string;
}
interface ToastState {
  toasts: Toast[];
  push: (t: Omit<Toast, "id">) => number;
  update: (id: number, t: Partial<Toast>) => void;
  dismiss: (id: number) => void;
}
let toastSeq = 1;
export const useToasts = create<ToastState>((set) => ({
  toasts: [],
  push: (t) => {
    const id = toastSeq++;
    set((s) => ({ toasts: [...s.toasts.slice(-3), { ...t, id }] }));
    if (t.kind !== "error") setTimeout(() => set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) })), 9_000);
    return id;
  },
  update: (id, t) => set((s) => ({ toasts: s.toasts.map((x) => (x.id === id ? { ...x, ...t } : x)) })),
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) })),
}));

// ------------------------------------------------------------------ wallet modal

export const useWalletModal = create<{ open: boolean; setOpen: (o: boolean) => void }>((set) => ({ open: false, setOpen: (open) => set({ open }) }));

// ------------------------------------------------------------------ transactions

export interface TxStep {
  chainId: number;
  address: Address;
  abi: Abi;
  functionName: string;
  args: readonly unknown[];
  label: string;
}

/** Plain-language revert reasons (APP-07): the decoded error name mapped to what to do next. */
const REVERT_HELP: Record<string, string> = {
  QuoteExpired: "The quote expired before it was authorized. Get a fresh quote.",
  Underfunded: "The account holds less than the required deposit. Finish the funding step first.",
  BadSignature: "The quote signature is not valid for this account. Get a fresh quote.",
  QuoteReused: "This quote was already used. Get a fresh quote.",
  NotOwner: "Only the wallet that owns this position can do this.",
  WrongState: "The position is not in a state that allows this right now.",
  CoolingDown: "This wallet already claimed today. Try again after the cooldown.",
  NotReady: "The cooldown has not finished yet.",
  PositionExists: "That position ID already has an account.",
  ERC20InsufficientBalance: "Your token balance is too low for this.",
  ERC20InsufficientAllowance: "Approve the token first.",
};

export function explainError(e: unknown): string {
  if (e instanceof BaseError) {
    const revert = e.walk((err) => err instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    const name = revert?.data?.errorName;
    if (name && REVERT_HELP[name]) return REVERT_HELP[name]!;
    if (name) return `The contract refused: ${name}.`;
    const text = `${e.shortMessage ?? ""} ${e.message}`;
    if (/User rejected|denied/i.test(text)) return "You rejected the request in your wallet.";
    if (/gas required exceeds allowance|insufficient funds/i.test(text)) return IS_TESTNET ? "Your wallet has no gas on this network. Get a little test HYPE on the Faucet page, then try again." : "Your wallet has no HYPE for gas on this network. Add a little HYPE, then try again.";
    return (e.shortMessage || e.message).split("\n")[0]!.slice(0, 220);
  }
  return e instanceof Error ? e.message : String(e);
}

/**
 * Action runner (implementation plan section 9): checks the network and prompts a switch, simulates,
 * asks for the signature, waits for the receipt, then nudges the indexer.
 */
export function useTxRunner() {
  const config = useConfig();
  const { address, chainId } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const toasts = useToasts();
  const [busy, setBusy] = useState<string | null>(null);

  const run = useCallback(
    async (step: TxStep): Promise<`0x${string}`> => {
      if (!address) throw new Error("Connect a wallet first.");
      setBusy(step.label);
      const chainName = CHAINS[step.chainId]?.name ?? `chain ${step.chainId}`;
      try {
        if (chainId !== step.chainId) await switchChainAsync({ chainId: step.chainId as never });
        const { request } = await simulateContract(config, { account: address, chainId: step.chainId as never, address: step.address, abi: step.abi, functionName: step.functionName, args: step.args } as never);
        const hash = await writeContract(config, request as never);
        const tid = toasts.push({ kind: "info", title: `${step.label}: pending`, body: `${chainName}`, href: explorerTx(step.chainId, hash) });
        const rcpt = await waitForTransactionReceipt(config, { hash, chainId: step.chainId as never });
        if (rcpt.status !== "success") throw new Error(`${step.label} failed on chain.`);
        toasts.update(tid, { kind: "success", title: `${step.label}: confirmed` });
        void post("/sync").catch(() => undefined);
        return hash;
      } catch (e) {
        toasts.push({ kind: "error", title: `${step.label} did not go through`, body: explainError(e) });
        throw e;
      } finally {
        setBusy(null);
      }
    },
    [address, chainId, config, switchChainAsync, toasts],
  );
  return { run, busy };
}

export function useLocalFlag(key: string): [boolean, (v: boolean) => void] {
  const read = () => {
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  };
  const [v, setV] = useState(read);
  const set = (x: boolean) => {
    setV(x);
    try {
      localStorage.setItem(key, x ? "1" : "0");
    } catch {
      /* storage unavailable */
    }
  };
  return [v, set];
}

export function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(text);
      setTimeout(() => setCopied(null), 1_500);
    });
  };
  return { copied, copy };
}
