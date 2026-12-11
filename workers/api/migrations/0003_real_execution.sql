-- Real execution on Hyperliquid: per-position stage and venue state, and venue identifiers on fills.
ALTER TABLE positions ADD COLUMN hl_stage TEXT;
ALTER TABLE positions ADD COLUMN hl_json TEXT;
ALTER TABLE positions ADD COLUMN venue_equity REAL;
ALTER TABLE fills ADD COLUMN venue_oid TEXT;
ALTER TABLE fills ADD COLUMN venue_tid TEXT;
ALTER TABLE fills ADD COLUMN venue_hash TEXT;
ALTER TABLE fills ADD COLUMN closed_pnl REAL;
CREATE INDEX IF NOT EXISTS positions_mode_state ON positions(engine_mode, state);
