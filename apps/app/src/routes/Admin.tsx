import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAccount, useSignMessage } from "wagmi";
import { createSiweMessage } from "viem/siwe";
import { fmtUtc } from "@strike/core";
import { api, post, ApiFailure } from "../lib/api";
import { useToasts, useWalletModal } from "../lib/hooks";
import { Badge, Callout, Card, ErrorNote, Row, Skeleton } from "../components/ui";

interface Overview {
  actor: string;
  env: string;
  engineMode: string;
  flags: Record<string, boolean | string | number>;
  token: { revealed: boolean; address: string | null; symbol: string | null; revealedAt: number | null; revealedBy: string | null };
  manifest: { version: string; label: string };
  engine: { lastTick: number | null; live: number; lastError: unknown; lastBatch: unknown } | null;
  balances: Record<string, unknown>;
  audit: Array<{ id: number; actor: string; action: string; after_json: string; ts: number }>;
}
interface Check {
  key: string;
  label: string;
  status: "pass" | "fail" | "skipped";
  detail: string;
}

export function AdminPage() {
  const { address, chainId } = useAccount();
  const openWallet = useWalletModal((s) => s.setOpen);
  const { signMessageAsync } = useSignMessage();
  const qc = useQueryClient();
  const toasts = useToasts();
  const me = useQuery({ queryKey: ["me"], queryFn: () => api<{ address: string | null; admin: boolean }>("/auth/me") });
  const ov = useQuery({ queryKey: ["admin"], queryFn: () => api<Overview>("/admin/overview"), enabled: Boolean(me.data?.admin), refetchInterval: 15_000 });
  const [tokenAddr, setTokenAddr] = useState("");
  const [checks, setChecks] = useState<{ checks: Check[]; ok: boolean; manifestBound: boolean; preview: { badge: string | null } } | null>(null);
  const [cost, setCost] = useState({ takerFeeBps: "4.5", slippageBps: "2" });

  const signIn = async () => {
    if (!address) return openWallet(true);
    const { nonce } = await post<{ nonce: string }>("/auth/nonce");
    const message = createSiweMessage({ address, chainId: chainId ?? 99801, domain: location.host, nonce, uri: location.origin, version: "1", statement: "Sign in to the STRIKE admin console." });
    const signature = await signMessageAsync({ message });
    await post("/auth/verify", { message, signature });
    await qc.invalidateQueries({ queryKey: ["me"] });
  };
  const act = async (label: string, fn: () => Promise<unknown>) => {
    try {
      const r = await fn();
      toasts.push({ kind: "success", title: label, body: typeof r === "object" ? JSON.stringify(r).slice(0, 160) : undefined });
      await qc.invalidateQueries({ queryKey: ["admin"] });
      await qc.invalidateQueries({ queryKey: ["config"] });
    } catch (e) {
      toasts.push({ kind: "error", title: `${label} failed`, body: e instanceof Error ? e.message : String(e) });
      if (e instanceof ApiFailure && Array.isArray(e.details)) setChecks({ checks: e.details as Check[], ok: false, manifestBound: false, preview: { badge: null } });
    }
  };

  if (!me.data) return <Skeleton className="h-40" />;
  if (!me.data.admin)
    return (
      <Card title="Admin console">
        <p className="text-sm text-text-2">Sign in with an admin wallet. Every action here is written to an append-only audit log. Cloudflare Access with hardware keys replaces wallet sign-in once Zero Trust is enabled on the account.</p>
        <button className="btn btn-primary mt-4" onClick={() => void signIn().catch((e) => toasts.push({ kind: "error", title: "Sign-in failed", body: e instanceof Error ? e.message : String(e) }))}>
          {address ? "Sign in with wallet" : "Connect wallet"}
        </button>
        {me.data.address && <p className="mt-2 text-xs text-down">{me.data.address} is not on the admin list.</p>}
      </Card>
    );
  if (ov.error) return <ErrorNote error={ov.error} />;
  if (!ov.data) return <Skeleton className="h-64" />;
  const o = ov.data;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <h1 className="text-2xl font-medium tracking-tight">Admin console</h1>
        <Badge tone="accent">{o.env}</Badge>
        <Badge tone="warn">engine {o.engineMode}</Badge>
        <span className="ml-auto font-mono text-xs text-text-3">{o.actor}</span>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Token reveal" eyebrow={o.token.revealed ? `revealed ${fmtUtc(o.token.revealedAt)}` : "not revealed"}>
          {o.token.revealed && <Row label="Current address" value={<span className="font-mono text-xs">{o.token.address}</span>} />}
          <div className="mt-3 flex gap-2">
            <input className="field" placeholder="0x… token address on Elysium" value={tokenAddr} onChange={(e) => setTokenAddr(e.target.value.trim())} />
            <button className="btn btn-secondary" onClick={() => act("Checks ran", async () => setChecks(await post("/admin/token/verify", { address: tokenAddr })))}>
              Run checks
            </button>
          </div>
          {checks && (
            <div className="mt-3 flex flex-col gap-1.5">
              {checks.checks.map((c) => (
                <div key={c.key} className="flex items-start gap-2 text-sm">
                  <Badge tone={c.status === "pass" ? "up" : c.status === "fail" ? "down" : "neutral"}>{c.status}</Badge>
                  <div>
                    <div>{c.label}</div>
                    <div className="text-xs text-text-3">{c.detail}</div>
                  </div>
                </div>
              ))}
              <Row label="Preview badge" value={checks.preview?.badge ?? "—"} />
              <Row label="Bound in active manifest" value={checks.manifestBound ? "yes (token features switch on)" : "no (address shows; features stay off)"} />
              <button className="btn btn-accent mt-2" disabled={!checks.ok} onClick={() => act("Token revealed", () => api("/admin/token", { method: "PUT", body: JSON.stringify({ address: tokenAddr, confirm: true }) }))}>
                Confirm and publish
              </button>
            </div>
          )}
          {o.token.revealed && (
            <button className="btn btn-ghost mt-3 text-xs" onClick={() => act("Token hidden", () => api("/admin/token", { method: "DELETE" }))}>
              Hide again
            </button>
          )}
        </Card>
        <Card title="Feature flags">
          <div className="flex flex-col divide-y divide-line">
            {Object.entries(o.flags).map(([k, v]) => (
              <div key={k} className="flex items-center justify-between py-2 text-sm">
                <span className="font-mono text-xs">{k}</span>
                {typeof v === "boolean" ? (
                  <input type="checkbox" checked={v} onChange={(e) => act(`${k} set`, () => api(`/admin/flags/${k}`, { method: "PUT", body: JSON.stringify({ value: e.target.checked }) }))} />
                ) : k === "banner.message" ? (
                  <input className="field h-8 max-w-[260px] text-xs" defaultValue={String(v)} onBlur={(e) => e.target.value !== v && act("Banner set", () => api(`/admin/flags/${k}`, { method: "PUT", body: JSON.stringify({ value: e.target.value }) }))} />
                ) : (
                  <span className="text-text-3">{String(v)}</span>
                )}
              </div>
            ))}
          </div>
        </Card>
        <Card title="Simulated engine" eyebrow={`manifest ${o.manifest.version}`}>
          <Row label="Last tick" value={fmtUtc(o.engine?.lastTick)} />
          <Row label="Live positions" value={o.engine?.live ?? 0} />
          {Object.entries(o.balances).map(([k, v]) => (
            <Row key={k} label={k} value={<span className="font-mono text-xs">{typeof v === "number" ? v.toFixed(5) : String(v)}</span>} />
          ))}
          <div className="mt-3 grid grid-cols-2 gap-2">
            <button className="btn btn-secondary" onClick={() => act("Engine poked", () => post("/admin/engine/poke"))}>
              Poke engine
            </button>
            <button className="btn btn-danger" onClick={() => confirm("Close every active position?") && act("Close-all sent", () => post("/admin/engine/close-all"))}>
              Close all
            </button>
            <button className="btn btn-secondary" onClick={() => act("Fee batch ran", () => post("/admin/engine/fee-batch"))}>
              Run fee batch
            </button>
            <button className="btn btn-secondary" onClick={() => act("Tier snapshot sent", () => post("/admin/engine/tier-snapshot"))}>
              Tier snapshot
            </button>
            <button className="btn btn-secondary col-span-2" onClick={() => act("Backfill ran", () => post("/admin/backfill"))}>
              Backfill hourly oracle history
            </button>
          </div>
          <div className="mt-4 grid grid-cols-[1fr_1fr_auto] items-end gap-2">
            <label className="text-xs text-text-3">
              Taker fee (bps)
              <input className="field mt-1" value={cost.takerFeeBps} onChange={(e) => setCost({ ...cost, takerFeeBps: e.target.value })} />
            </label>
            <label className="text-xs text-text-3">
              Slippage (bps)
              <input className="field mt-1" value={cost.slippageBps} onChange={(e) => setCost({ ...cost, slippageBps: e.target.value })} />
            </label>
            <button className="btn btn-secondary" onClick={() => act("Cost model saved", () => api("/admin/engine/cost-model", { method: "PUT", body: JSON.stringify({ takerFeeBps: Number(cost.takerFeeBps), slippageBps: Number(cost.slippageBps) }) }))}>
              Save
            </button>
          </div>
        </Card>
        <Card title="Audit log">
          <ol className="flex max-h-96 flex-col gap-1.5 overflow-y-auto text-xs">
            {o.audit.map((a) => (
              <li key={a.id} className="flex gap-2">
                <span className="font-mono text-text-3">{fmtUtc(a.ts)}</span>
                <span>{a.action}</span>
                <span className="truncate font-mono text-text-3" title={a.after_json}>
                  {a.after_json}
                </span>
              </li>
            ))}
            {o.audit.length === 0 && <li className="text-text-2">No admin actions yet.</li>}
          </ol>
        </Card>
      </div>
      <Callout tone="warn">The admin console never moves user funds. On-chain pause is a contract role held by the owner key.</Callout>
    </div>
  );
}
