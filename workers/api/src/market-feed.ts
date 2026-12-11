import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { fetchSnapshot, type MarketSnapshot } from "./lib/hl";

/**
 * MarketFeed: one object coalesces Hyperliquid reads for every request and the engine, so the
 * venue sees about one metaAndAssetCtxs call per second at most (weight 20, limit 1,200/min).
 */
export class MarketFeed extends DurableObject<Env> {
  private snap: MarketSnapshot | null = null;
  private inflight: Promise<MarketSnapshot> | null = null;
  private lastError: { at: number; message: string } | null = null;
  private latencyMs = 0;

  private loaded = false;
  private savedAt = 0;

  async snapshot(symbols: string[], maxAgeSec = 1.5): Promise<MarketSnapshot & { stale: boolean; latencyMs: number; lastError: string | null }> {
    const now = Date.now() / 1000;
    // After a restart the in-memory copy is gone; the last good snapshot kept in storage covers a venue hiccup.
    if (!this.loaded) {
      this.loaded = true;
      this.snap ??= (await this.ctx.storage.get<MarketSnapshot>("snap")) ?? null;
    }
    // Right after a venue error, serve the last snapshot for a moment instead of calling again.
    if (this.snap && this.lastError && now - this.lastError.at < 2 && now - this.snap.ts < 60) return { ...this.snap, stale: false, latencyMs: this.latencyMs, lastError: this.lastError.message };
    const covered = this.snap && symbols.every((s) => this.snap!.assets[s]);
    if (this.snap && covered && now - this.snap.ts < maxAgeSec) return { ...this.snap, stale: false, latencyMs: this.latencyMs, lastError: null };
    if (!this.inflight) {
      const started = Date.now();
      this.inflight = fetchSnapshot(this.env.HL_API, symbols)
        .then((s) => {
          this.snap = s;
          this.latencyMs = Date.now() - started;
          this.lastError = null;
          if (s.ts - this.savedAt >= 10) {
            this.savedAt = s.ts;
            void this.ctx.storage.put("snap", s);
          }
          return s;
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    try {
      const s = await this.inflight;
      return { ...s, stale: false, latencyMs: this.latencyMs, lastError: null };
    } catch (e) {
      this.lastError = { at: now, message: e instanceof Error ? e.message : String(e) };
      if (this.snap) return { ...this.snap, stale: now - this.snap.ts > 60, latencyMs: this.latencyMs, lastError: this.lastError.message };
      throw e;
    }
  }
}
