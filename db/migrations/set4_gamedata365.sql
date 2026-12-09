-- Crash AI — Set 4 migration: GameData365 integration.
-- Postgres (Neon). Idempotent: safe to re-run. Preserves all existing records.

-- Per-integration polling cadence (minutes). 5 = the engine's default cadence;
-- longer values make the collector skip an integration until its next due run.
ALTER TABLE integrations ADD COLUMN IF NOT EXISTS poll_interval_minutes INT NOT NULL DEFAULT 5;

-- Monthly provider request counter (free-tier budget protection).
CREATE TABLE IF NOT EXISTS provider_api_usage (
  provider TEXT NOT NULL,
  period_month DATE NOT NULL,
  requests INT NOT NULL DEFAULT 0,
  last_request_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, period_month)
);

-- Game provider and bookmaker for the GameData365 1win Aviator feed.
INSERT INTO game_providers (slug, name) VALUES ('spribe', 'Spribe') ON CONFLICT (slug) DO NOTHING;
INSERT INTO games (provider_id, slug, name, active)
  SELECT (SELECT id FROM game_providers WHERE slug = 'spribe'), 'aviator', 'Aviator', true
  ON CONFLICT (slug) DO NOTHING;
UPDATE games SET provider_id = (SELECT id FROM game_providers WHERE slug = 'spribe')
  WHERE slug = 'aviator' AND provider_id IS NULL;
INSERT INTO bookmakers (slug, name, adapter) VALUES ('1win', '1win', 'none') ON CONFLICT (slug) DO NOTHING;

-- The GameData365 integration. It starts in the honest awaiting-authorization
-- state and flips to connected only after the first verified collection.
INSERT INTO integrations (bookmaker_id, game_id, adapter, status, verification, poll_interval_minutes)
  SELECT b.id, g.id, 'gamedata365', 'awaiting_authorization', 'unverified', 180
  FROM bookmakers b, games g
  WHERE b.slug = '1win' AND g.slug = 'aviator'
  ON CONFLICT (bookmaker_id, game_id) DO NOTHING;
