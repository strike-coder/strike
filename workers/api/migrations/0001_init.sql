-- STRIKE API schema (PRD section 12), testnet v1.
CREATE TABLE IF NOT EXISTS markets (
  symbol TEXT PRIMARY KEY,
  asset_index INTEGER,
  sz_decimals INTEGER,
  tick REAL,
  enabled INTEGER NOT NULL DEFAULT 1,
  limits_json TEXT,
  vol_bounds_json TEXT,
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS oracle_observations (
  market TEXT NOT NULL,
  hour_ts INTEGER NOT NULL,
  oracle_px REAL NOT NULL,
  source TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (market, hour_ts)
);

CREATE TABLE IF NOT EXISTS vol_estimates (
  market TEXT NOT NULL,
  as_of INTEGER NOT NULL,
  sigma REAL,
  n_obs INTEGER NOT NULL,
  backfilled INTEGER NOT NULL DEFAULT 0,
  estimator_version TEXT NOT NULL,
  PRIMARY KEY (market, as_of)
);

CREATE TABLE IF NOT EXISTS quotes (
  quote_id TEXT PRIMARY KEY,
  position_id TEXT NOT NULL,
  owner TEXT,
  account TEXT,
  market TEXT NOT NULL,
  side TEXT NOT NULL,
  strike REAL NOT NULL,
  term_days INTEGER NOT NULL,
  expiry_ts INTEGER NOT NULL,
  budget REAL NOT NULL,
  spot REAL NOT NULL,
  sigma REAL,
  model_value REAL,
  units REAL,
  delta REAL,
  notional REAL,
  cover INTEGER NOT NULL DEFAULT 0,
  fee_token TEXT NOT NULL,
  quote_json TEXT NOT NULL,
  onchain_json TEXT,
  signature TEXT,
  digest TEXT,
  quote_digest TEXT,
  deadline INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS quotes_position ON quotes(position_id);
CREATE INDEX IF NOT EXISTS quotes_digest ON quotes(quote_digest);

CREATE TABLE IF NOT EXISTS positions (
  position_id TEXT PRIMARY KEY,
  engine_mode TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  account TEXT NOT NULL,
  owner TEXT NOT NULL,
  market TEXT,
  side TEXT,
  strike REAL,
  term_days INTEGER,
  expiry_ts INTEGER,
  budget REAL,
  deposit REAL,
  engine_fee REAL,
  premium REAL,
  max_benefit REAL,
  fee_token TEXT,
  engine_fee_strike REAL,
  reservation_nonce TEXT,
  quote_id TEXT,
  sigma_quote REAL,
  e0 REAL,
  units REAL,
  units_initial REAL,
  hedge REAL NOT NULL DEFAULT 0,
  avg_px REAL NOT NULL DEFAULT 0,
  realized REAL NOT NULL DEFAULT 0,
  fees REAL NOT NULL DEFAULT 0,
  funding REAL NOT NULL DEFAULT 0,
  bands_json TEXT,
  state TEXT NOT NULL,
  close_reason TEXT,
  final_equity REAL,
  fee_accrued REAL,
  fee_refund REAL,
  cover_claim REAL,
  cover_status TEXT,
  cover_note TEXT,
  last_mark REAL,
  last_oracle REAL,
  last_equity REAL,
  last_loss REAL,
  last_delta REAL,
  last_tick INTEGER,
  last_funding_hour INTEGER,
  open_attempts INTEGER NOT NULL DEFAULT 0,
  opened_at INTEGER,
  closing_at INTEGER,
  settled_at INTEGER,
  withdrawn_at INTEGER,
  manifest_version TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS positions_owner ON positions(owner);
CREATE INDEX IF NOT EXISTS positions_state ON positions(state);

CREATE TABLE IF NOT EXISTS chain_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_id INTEGER NOT NULL,
  contract TEXT NOT NULL,
  address TEXT NOT NULL,
  event TEXT NOT NULL,
  block_number INTEGER NOT NULL,
  block_hash TEXT,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  args_json TEXT NOT NULL,
  position_id TEXT,
  user TEXT,
  finality TEXT NOT NULL,
  ts INTEGER NOT NULL,
  UNIQUE (chain_id, tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS chain_events_position ON chain_events(position_id);
CREATE INDEX IF NOT EXISTS chain_events_user ON chain_events(user);
CREATE INDEX IF NOT EXISTS chain_events_contract ON chain_events(contract, event);

CREATE TABLE IF NOT EXISTS fills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id TEXT NOT NULL,
  side TEXT NOT NULL,
  px REAL NOT NULL,
  sz REAL NOT NULL,
  fee REAL NOT NULL,
  reason TEXT,
  simulated INTEGER NOT NULL DEFAULT 1,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS fills_position ON fills(position_id);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount REAL NOT NULL,
  asset TEXT NOT NULL,
  ref TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ledger_position ON ledger_entries(position_id);

CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id TEXT,
  kind TEXT NOT NULL,
  detail_json TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS decisions_position ON decisions(position_id);

CREATE TABLE IF NOT EXISTS fee_batches (
  batch_id TEXT PRIMARY KEY,
  period TEXT,
  usdc_total REAL,
  burn_share REAL,
  staker_share REAL,
  message_id TEXT,
  status TEXT,
  tx_json TEXT,
  created_at INTEGER
);

CREATE TABLE IF NOT EXISTS token_config (
  env TEXT PRIMARY KEY,
  chain_id INTEGER,
  address TEXT,
  revealed INTEGER NOT NULL DEFAULT 0,
  name TEXT,
  symbol TEXT,
  decimals INTEGER,
  pool_id TEXT,
  market_source TEXT,
  verification_json TEXT,
  revealed_by TEXT,
  revealed_at INTEGER,
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS manifests (
  version TEXT PRIMARY KEY,
  env TEXT NOT NULL,
  json TEXT NOT NULL,
  signer TEXT,
  activated_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS feature_flags (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_by TEXT,
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS siwe_nonces (
  nonce TEXT PRIMARY KEY,
  issued_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE IF NOT EXISTS indexer_cursors (
  chain_id INTEGER NOT NULL,
  contract TEXT NOT NULL,
  last_block INTEGER NOT NULL,
  last_block_hash TEXT,
  updated_at INTEGER,
  PRIMARY KEY (chain_id, contract)
);

CREATE TABLE IF NOT EXISTS faucet_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  address TEXT NOT NULL,
  asset TEXT NOT NULL,
  amount TEXT,
  ip_hash TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS faucet_claims_address ON faucet_claims(address, asset);
CREATE INDEX IF NOT EXISTS faucet_claims_ip ON faucet_claims(ip_hash);

CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT,
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  ts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS receipts (
  position_id TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tier_snapshots (
  epoch INTEGER PRIMARY KEY,
  snapshot_hash TEXT,
  stakers INTEGER,
  tx_hash TEXT,
  created_at INTEGER
);

CREATE TABLE IF NOT EXISTS stats_daily (
  date TEXT NOT NULL,
  metric TEXT NOT NULL,
  value REAL,
  source_ts INTEGER,
  PRIMARY KEY (date, metric)
);
