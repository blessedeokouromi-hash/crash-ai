-- Crash AI — Automatic Monitoring Engine schema (Set 2)
-- Postgres (Neon). Idempotent: safe to re-run.

CREATE TABLE IF NOT EXISTS bookmakers (
  id SERIAL PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  adapter TEXT NOT NULL DEFAULT 'none',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS game_providers (
  id SERIAL PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS games (
  id SERIAL PRIMARY KEY,
  provider_id INT REFERENCES game_providers(id),
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS integrations (
  id SERIAL PRIMARY KEY,
  bookmaker_id INT NOT NULL REFERENCES bookmakers(id) ON DELETE CASCADE,
  game_id INT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  adapter TEXT NOT NULL DEFAULT 'none',
  poll_interval_minutes INT NOT NULL DEFAULT 5,
  status TEXT NOT NULL DEFAULT 'not_connected'
    CHECK (status IN ('connected','syncing','disconnected','awaiting_authorization','not_connected','demo_data')),
  verification TEXT NOT NULL DEFAULT 'unverified',   -- verified | unverified | demo
  last_sync_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  consecutive_failures INT NOT NULL DEFAULT 0,
  UNIQUE (bookmaker_id, game_id)
);

CREATE TABLE IF NOT EXISTS integration_credentials (
  id SERIAL PRIMARY KEY,
  integration_id INT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  credential_type TEXT NOT NULL,            -- api_key | feed_url | oauth_token (never passwords)
  encrypted_payload TEXT NOT NULL,          -- AES-256-GCM, key = CREDENTIALS_ENCRYPTION_KEY
  key_hint TEXT NOT NULL,                   -- masked hint only, never the secret
  active BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS game_rounds (
  id BIGSERIAL PRIMARY KEY,
  bookmaker_id INT NOT NULL REFERENCES bookmakers(id),
  game_id INT NOT NULL REFERENCES games(id),
  round_identifier TEXT NOT NULL,
  multiplier NUMERIC(12,2) NOT NULL CHECK (multiplier > 0),
  round_start_at TIMESTAMPTZ,
  round_end_at TIMESTAMPTZ NOT NULL,
  collected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  source TEXT NOT NULL,
  verification TEXT NOT NULL DEFAULT 'unverified', -- verified | unverified | demo
  source_payload JSONB,
  UNIQUE (bookmaker_id, game_id, round_identifier)
);
CREATE INDEX IF NOT EXISTS idx_rounds_end_time ON game_rounds (round_end_at DESC);
CREATE INDEX IF NOT EXISTS idx_rounds_bookmaker_game_time ON game_rounds (bookmaker_id, game_id, round_end_at DESC);
CREATE INDEX IF NOT EXISTS idx_rounds_collected_at ON game_rounds (collected_at DESC);

CREATE TABLE IF NOT EXISTS connection_history (
  id BIGSERIAL PRIMARY KEY,
  integration_id INT REFERENCES integrations(id) ON DELETE CASCADE,
  bookmaker_id INT,
  game_id INT,
  event TEXT NOT NULL,           -- sync_ok | sync_empty | reconnecting | disconnected | error | recovered | worker_start | worker_end
  status TEXT NOT NULL,
  detail TEXT,
  latency_ms INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_conn_history_recent ON connection_history (created_at DESC);

CREATE TABLE IF NOT EXISTS collection_errors (
  id BIGSERIAL PRIMARY KEY,
  integration_id INT,
  bookmaker_id INT,
  game_id INT,
  adapter TEXT NOT NULL,
  error_type TEXT NOT NULL,      -- network | parse | validation | auth | rate_limit | unknown
  message TEXT NOT NULL,
  context JSONB,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_errors_recent ON collection_errors (occurred_at DESC);

CREATE TABLE IF NOT EXISTS worker_state (
  worker_key TEXT PRIMARY KEY,            -- e.g. 'collector:test-feed:aviator'
  last_run_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  last_status TEXT,
  runs_count BIGINT NOT NULL DEFAULT 0,
  recovery_of TEXT,                       -- set when a run resumes an interrupted state
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,                   -- integration_status_change | credential_saved | credential_removed | config_change
  target TEXT NOT NULL,
  detail JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS provider_api_usage (
  provider TEXT NOT NULL,
  period_month DATE NOT NULL,
  requests INT NOT NULL DEFAULT 0,
  last_request_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, period_month)
);

CREATE TABLE IF NOT EXISTS round_stats_daily (
  bookmaker_id INT NOT NULL,
  game_id INT NOT NULL,
  day DATE NOT NULL,
  rounds INT NOT NULL DEFAULT 0,
  avg_multiplier NUMERIC(12,2),
  max_multiplier NUMERIC(12,2),
  min_multiplier NUMERIC(12,2),
  under_2_pct NUMERIC(5,2),
  over_2_pct NUMERIC(5,2),
  over_10_pct NUMERIC(5,2),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (bookmaker_id, game_id, day)
);

CREATE TABLE IF NOT EXISTS threshold_frequencies (
  bookmaker_id INT NOT NULL,
  game_id INT NOT NULL,
  threshold NUMERIC(8,2) NOT NULL,
  "window" TEXT NOT NULL,                   -- 24h | 7d | 30d | all
  hit_count BIGINT NOT NULL,
  total_count BIGINT NOT NULL,
  hit_pct NUMERIC(5,2),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (bookmaker_id, game_id, threshold, "window")
);

CREATE TABLE IF NOT EXISTS multiplier_distribution (
  bookmaker_id INT NOT NULL,
  game_id INT NOT NULL,
  bucket TEXT NOT NULL,
  round_count BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (bookmaker_id, game_id, bucket)
);
