/*
 * Crash AI — Private Round Statistics API.
 * Read-only aggregates over rounds already collected in the database.
 * No third-party API calls are made here: this endpoint never spends
 * GameData365 quota. Locked behind the admin key, like /api/monitoring.
 */
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 3
});

function authorized(req) {
  const key = req.headers['x-admin-key'] || req.query.key || '';
  return process.env.ADMIN_KEY && key && key === process.env.ADMIN_KEY;
}

const RECENT_LIMIT = 2000; // fetched window for streaks / recent display

const THRESHOLDS = [1.5, 2, 3, 5, 10, 50];

module.exports = async (req, res) => {
  res.setHeader('content-type', 'application/json');
  if (!authorized(req)) {
    res.status(401).json({ ok: false, error: 'unauthorized: admin key required' });
    return;
  }
  if (req.method !== 'GET') {
    res.status(405).json({ ok: false, error: 'method not allowed' });
    return;
  }

  try {
    // Only real collected rounds: exclude the built-in test feed entirely.
    const base = `FROM game_rounds r
      JOIN bookmakers b ON b.id = r.bookmaker_id
      JOIN games g ON g.id = r.game_id
      WHERE b.slug <> 'test-feed' AND r.verification <> 'demo'`;

    const filters = [];
    const params = [];
    const game = (req.query.game || '').trim();
    if (game) { params.push(game); filters.push(` AND g.slug = $${params.length}`); }
    const where = base + filters.join('');

    const [agg, recent, ident, integ, lastRounds] = await Promise.all([
      pool.query(`
        SELECT count(*)::int AS total,
          count(*) FILTER (WHERE multiplier >= $1)::int AS ge15,
          count(*) FILTER (WHERE multiplier >= $2)::int AS ge20,
          count(*) FILTER (WHERE multiplier >= $3)::int AS ge30,
          count(*) FILTER (WHERE multiplier >= $4)::int AS ge50,
          count(*) FILTER (WHERE multiplier >= $5)::int AS ge100,
          count(*) FILTER (WHERE multiplier >= $6)::int AS ge500,
          max(multiplier) AS max_mult,
          min(round_end_at) AS first_at,
          max(round_end_at) AS last_at,
          count(*) FILTER (WHERE multiplier < $2)::int AS lt20
        ${where}`, [...params, 1.5, 2, 3, 5, 10, 50]),
      pool.query(`
        SELECT r.multiplier, r.round_end_at, r.verification, b.name AS bookmaker, g.name AS game
        ${where}
        ORDER BY r.round_end_at DESC LIMIT $${params.length + 1}`, [...params, RECENT_LIMIT]),
      pool.query(`
        SELECT b.name AS bookmaker, g.name AS game
        ${where} LIMIT 1`, params),
      pool.query(`
        SELECT i.last_success_at, i.poll_interval_minutes
        FROM integrations i
        JOIN bookmakers b ON b.id = i.bookmaker_id
        JOIN games g ON g.id = i.game_id
        WHERE i.adapter = 'gamedata365' LIMIT 1`),
      pool.query(`
        SELECT gr.multiplier, gr.round_end_at
        FROM game_rounds gr
        JOIN bookmakers b ON b.id = gr.bookmaker_id
        JOIN games g ON g.id = gr.game_id
        WHERE b.slug = '1win' AND g.slug = 'aviator'
        ORDER BY gr.round_end_at DESC NULLS LAST, gr.id DESC
        LIMIT 50`)
    ]);

    const a = agg.rows[0] || {};
    const total = a.total || 0;

    const rates = [];
    const thr = { 1.5: a.ge15, 2: a.ge20, 3: a.ge30, 5: a.ge50, 10: a.ge100, 50: a.ge500 };
    for (const t of THRESHOLDS) {
      const hits = thr[t] || 0;
      rates.push({
        threshold: t,
        hits,
        pct: total ? Math.round((hits / total) * 10000) / 100 : null,
        per100: total ? Math.round((hits / total) * 100) : null
      });
    }

    // Distribution buckets (all-time, within the collected sample)
    const buckets = [
      { label: '< 1.5x', hits: a.lt20 || 0 },
      { label: '1.5-2x', hits: (a.ge15 || 0) - (a.ge20 || 0) },
      { label: '2-3x', hits: (a.ge20 || 0) - (a.ge30 || 0) },
      { label: '3-5x', hits: (a.ge30 || 0) - (a.ge50 || 0) },
      { label: '5-10x', hits: (a.ge50 || 0) - (a.ge100 || 0) },
      { label: '10-50x', hits: (a.ge100 || 0) - (a.ge500 || 0) },
      { label: '50x+', hits: a.ge500 || 0 }
    ].map(b => ({ ...b, pct: total ? Math.round((b.hits / total) * 10000) / 100 : null }));

    // Dry streaks computed over the fetched window (newest first)
    const rows = recent.rows || [];
    function streakBelow(t) {
      let cur = 0;
      for (const r of rows) { if (r.multiplier < t) cur++; else break; }
      let longest = 0, run = 0;
      for (const r of rows) { if (r.multiplier < t) { run++; if (run > longest) longest = run; } else run = 0; }
      return { current: cur, longest_in_window: longest, capped: cur >= rows.length };
    }

    const days = (a.first_at && a.last_at)
      ? Math.max(1, Math.round((new Date(a.last_at) - new Date(a.first_at)) / 86400000))
      : 0;

    res.json({
      ok: true,
      generated_at: new Date().toISOString(),
      last_rounds: lastRounds.rows.map((r) => ({ m: Number(r.multiplier), at: r.round_end_at })),
      freshness: (integ.rows[0] && integ.rows[0].last_success_at) ? {
        last_success_at: integ.rows[0].last_success_at,
        poll_interval_minutes: integ.rows[0].poll_interval_minutes || 180
      } : null,
      subject: ident.rows[0] ? `${ident.rows[0].bookmaker} — ${ident.rows[0].game}` : 'all collected rounds',
      sample: {
        total_rounds: total,
        first_round_at: a.first_at || null,
        last_round_at: a.last_at || null,
        days_covered: days,
        fetched_window: rows.length,
        max_multiplier: a.max_mult || null,
        small_sample: total < 500
      },
      hit_rates: rates,
      buckets,
      dry_streaks: {
        below_2x: streakBelow(2),
        below_10x: streakBelow(10)
      },
      recent_rounds: rows.slice(0, 20).map(r => ({
        multiplier: Number(r.multiplier),
        at: r.round_end_at,
        bookmaker: r.bookmaker,
        game: r.game
      })),
      notes: [
        'Every figure comes only from rounds already collected into Crash AI\'s own database.',
        'Each round of a crash game is an independent random draw. Past rounds describe the game\'s behaviour; they do not predict the next round.',
        'Sample size and time period are shown with every statistic. Below roughly 500 rounds, treat percentages as indicative only.',
        'This page makes no third-party API calls and never shows a predicted next multiplier.'
      ]
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'internal error: ' + (err.message || 'unknown') });
  }
};
