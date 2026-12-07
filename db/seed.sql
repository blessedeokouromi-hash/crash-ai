-- Crash AI monitoring engine seed: bookmakers, provider, game, integrations.
INSERT INTO game_providers (slug, name) VALUES ('spribe','Spribe') ON CONFLICT (slug) DO NOTHING;

INSERT INTO games (provider_id, slug, name, active)
VALUES ((SELECT id FROM game_providers WHERE slug='spribe'), 'aviator', 'Aviator', true)
ON CONFLICT (slug) DO NOTHING;

INSERT INTO bookmakers (slug, name, adapter) VALUES
  ('sportybet', 'SportyBet', 'sportybet'),
  ('1xbet',     '1xBet',     '1xbet'),
  ('bet9ja',    'Bet9ja',    'bet9ja'),
  ('test-feed', 'Crash AI Test Feed (demo)', 'test_feed')
ON CONFLICT (slug) DO UPDATE SET adapter = EXCLUDED.adapter;

INSERT INTO integrations (bookmaker_id, game_id, adapter, status, verification)
SELECT b.id, g.id, b.adapter, v.status, v.verification
FROM bookmakers b CROSS JOIN games g
JOIN (VALUES
  ('sportybet','aviator','awaiting_authorization','unverified'),
  ('1xbet','aviator','awaiting_authorization','unverified'),
  ('bet9ja','aviator','awaiting_authorization','unverified'),
  ('test-feed','aviator','demo_data','demo')
) AS v(bookmaker_slug, game_slug, status, verification)
  ON v.bookmaker_slug = b.slug AND v.game_slug = g.slug
WHERE NOT EXISTS (
  SELECT 1 FROM integrations i WHERE i.bookmaker_id = b.id AND i.game_id = g.id);
