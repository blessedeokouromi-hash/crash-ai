-- One-call analytics refresh for a (bookmaker, game) pair.
CREATE OR REPLACE FUNCTION update_round_analytics(p_bookmaker INT, p_game INT)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  -- daily stats
  INSERT INTO round_stats_daily (bookmaker_id, game_id, day, rounds, avg_multiplier, max_multiplier, min_multiplier,
                                 under_2_pct, over_2_pct, over_10_pct, updated_at)
  SELECT p_bookmaker, p_game, d::date,
         count(*), round(avg(multiplier),2), max(multiplier), min(multiplier),
         round(100.0 * count(*) FILTER (WHERE multiplier < 2) / greatest(count(*),1), 2),
         round(100.0 * count(*) FILTER (WHERE multiplier >= 2) / greatest(count(*),1), 2),
         round(100.0 * count(*) FILTER (WHERE multiplier >= 10) / greatest(count(*),1), 2),
         now()
  FROM (SELECT round_end_at AS d, multiplier FROM game_rounds
        WHERE bookmaker_id = p_bookmaker AND game_id = p_game) r
  GROUP BY d::date
  ON CONFLICT (bookmaker_id, game_id, day) DO UPDATE
    SET rounds = EXCLUDED.rounds, avg_multiplier = EXCLUDED.avg_multiplier,
        max_multiplier = EXCLUDED.max_multiplier, min_multiplier = EXCLUDED.min_multiplier,
        under_2_pct = EXCLUDED.under_2_pct, over_2_pct = EXCLUDED.over_2_pct,
        over_10_pct = EXCLUDED.over_10_pct, updated_at = now();

  -- threshold frequencies (2x, 5x, 10x across 24h / 7d / 30d / all)
  INSERT INTO threshold_frequencies (bookmaker_id, game_id, threshold, "window", hit_count, total_count, hit_pct, updated_at)
  SELECT p_bookmaker, p_game, t.threshold, t."window",
         count(*) FILTER (WHERE r.multiplier >= t.threshold), count(*),
         round(100.0 * count(*) FILTER (WHERE r.multiplier >= t.threshold) / greatest(count(*),1), 2), now()
  FROM (VALUES (2::numeric,'24h'::text),(2,'7d'),(2,'30d'),(2,'all'),
               (5,'24h'),(5,'7d'),(5,'30d'),(5,'all'),
               (10,'24h'),(10,'7d'),(10,'30d'),(10,'all')) AS t(threshold,"window")
  JOIN LATERAL (
    SELECT multiplier FROM game_rounds
    WHERE bookmaker_id = p_bookmaker AND game_id = p_game
      AND (t."window" = 'all' OR round_end_at >= now() - (t."window"::interval))
  ) r ON true
  GROUP BY t.threshold, t."window"
  ON CONFLICT (bookmaker_id, game_id, threshold, "window") DO UPDATE
    SET hit_count = EXCLUDED.hit_count, total_count = EXCLUDED.total_count,
        hit_pct = EXCLUDED.hit_pct, updated_at = now();

  -- multiplier distribution
  INSERT INTO multiplier_distribution (bookmaker_id, game_id, bucket, round_count, updated_at)
  SELECT p_bookmaker, p_game, b.bucket, count(r.id), now()
  FROM (VALUES ('1.0-1.5'),('1.5-2.0'),('2.0-3.0'),('3.0-5.0'),('5.0-10.0'),('10.0-50.0'),('50+')) AS b(bucket)
  LEFT JOIN game_rounds r ON r.bookmaker_id = p_bookmaker AND r.game_id = p_game AND (
       (b.bucket = '1.0-1.5' AND r.multiplier < 1.5)
    OR (b.bucket = '1.5-2.0' AND r.multiplier >= 1.5 AND r.multiplier < 2)
    OR (b.bucket = '2.0-3.0' AND r.multiplier >= 2 AND r.multiplier < 3)
    OR (b.bucket = '3.0-5.0' AND r.multiplier >= 3 AND r.multiplier < 5)
    OR (b.bucket = '5.0-10.0' AND r.multiplier >= 5 AND r.multiplier < 10)
    OR (b.bucket = '10.0-50.0' AND r.multiplier >= 10 AND r.multiplier < 50)
    OR (b.bucket = '50+' AND r.multiplier >= 50))
  GROUP BY b.bucket
  ON CONFLICT (bookmaker_id, game_id, bucket) DO UPDATE
    SET round_count = EXCLUDED.round_count, updated_at = now();
END $$;
