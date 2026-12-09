/*
 * Crash AI Monitoring Control Center API.
 * Administrative endpoints: every call requires the admin key (x-admin-key header
 * or ?key=). Credential values arrive once, are encrypted with AES-256-GCM
 * server-side, and only a masked hint is ever stored or returned.
 * Writes are recorded in the audit log.
 */
const { Pool } = require('pg');
const { encrypt, decrypt, hint } = require('../collector/lib/crypto');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 3
});

function authorized(req) {
  const key = req.headers['x-admin-key'] || req.query.key || '';
  return process.env.ADMIN_KEY && key && key === process.env.ADMIN_KEY;
}

module.exports = async (req, res) => {
  res.setHeader('content-type', 'application/json');
  if (!authorized(req)) {
    res.status(401).json({ ok: false, error: 'unauthorized: admin key required' });
    return;
  }

  try {
    if (req.method === 'GET') return await handleGet(req, res);
    if (req.method === 'POST') return await handlePost(req, res);
    res.status(405).json({ ok: false, error: 'method not allowed' });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'internal error: ' + (err.message || 'unknown') });
  } finally {
    // pool is cached per lambda instance in practice; close only cold-start connections
  }
};

async function handleGet(req, res) {
  const bookmaker = (req.query.bookmaker || '').trim();
  const game = (req.query.game || '').trim();

  const params = [];
  let roundFilter = '';
  if (bookmaker) { params.push(bookmaker); roundFilter += ` AND b.slug = $${params.length}`; }
  if (game) { params.push(game); roundFilter += ` AND g.slug = $${params.length}`; }

  const [totals, today, latest, integrations, workers, errors, rounds, books, gamesList, gdIntg] = await Promise.all([
    pool.query(`SELECT count(*)::int AS n FROM game_rounds r JOIN bookmakers b ON b.id=r.bookmaker_id JOIN games g ON g.id=r.game_id WHERE 1=1 ${roundFilter}`, params),
    pool.query(`SELECT count(*)::int AS n FROM game_rounds r JOIN bookmakers b ON b.id=r.bookmaker_id JOIN games g ON g.id=r.game_id
                WHERE round_end_at >= date_trunc('day', now()) ${roundFilter}`, params),
    pool.query(`SELECT r.multiplier, r.round_end_at, r.verification, b.name AS bookmaker, g.name AS game
                FROM game_rounds r JOIN bookmakers b ON b.id=r.bookmaker_id JOIN games g ON g.id=r.game_id
                WHERE 1=1 ${roundFilter} ORDER BY r.round_end_at DESC LIMIT 1`, params),
    pool.query(`SELECT i.id, b.slug AS bookmaker_slug, b.name AS bookmaker, g.slug AS game_slug, g.name AS game,
                       i.adapter, i.status, i.verification, i.last_sync_at, i.last_success_at, i.consecutive_failures,
                       (SELECT count(*) FROM integration_credentials c WHERE c.integration_id=i.id AND c.active) AS credentials
                FROM integrations i JOIN bookmakers b ON b.id=i.bookmaker_id JOIN games g ON g.id=i.game_id
                ORDER BY (b.slug='test-feed'), b.name`),
    pool.query(`SELECT worker_key, last_run_at, last_success_at, last_status, runs_count, recovery_of
                FROM worker_state ORDER BY worker_key`),
    pool.query(`SELECT e.id, e.error_type, e.message, e.occurred_at, b.name AS bookmaker, g.name AS game
                FROM collection_errors e LEFT JOIN bookmakers b ON b.id=e.bookmaker_id LEFT JOIN games g ON g.id=e.game_id
                ORDER BY e.occurred_at DESC LIMIT 15`),
    pool.query(`SELECT r.multiplier, r.round_end_at, r.verification, r.collected_at, b.name AS bookmaker, g.name AS game
                FROM game_rounds r JOIN bookmakers b ON b.id=r.bookmaker_id JOIN games g ON g.id=r.game_id
                WHERE 1=1 ${roundFilter} ORDER BY r.round_end_at DESC LIMIT 20`, params),
    pool.query(`SELECT slug, name FROM bookmakers ORDER BY name`),
    pool.query(`SELECT slug, name FROM games ORDER BY name`),
    pool.query(`SELECT i.id, i.status, i.verification, i.last_sync_at, i.last_success_at, i.poll_interval_minutes,
                       b.name AS bookmaker_name, g.name AS game_name
                FROM integrations i JOIN bookmakers b ON b.id=i.bookmaker_id JOIN games g ON g.id=i.game_id
                WHERE i.adapter='gamedata365' LIMIT 1`)
  ]);

  const activeCount = integrations.rows.filter(r => r.status === 'connected' || r.status === 'syncing').length;
  const disconnCount = integrations.rows.filter(r => r.status === 'disconnected').length;
  const demoCount = integrations.rows.filter(r => r.status === 'demo_data').length;
  const awaitingCount = integrations.rows.filter(r => r.status === 'awaiting_authorization').length;
  const notConnCount = integrations.rows.filter(r => r.status === 'not_connected').length;

  // GameData365 panel: connection state, freshness, budget and exposure,
  // reported from the database only. Nothing here is assumed.
  let gamedata365 = null;
  const gd = gdIntg.rows[0];
  if (gd) {
    const interval = gd.poll_interval_minutes || 5;
    const [latestRound, usage, errs24] = await Promise.all([
      pool.query(`SELECT round_identifier, multiplier, round_end_at, collected_at, source_payload
                  FROM game_rounds
                  WHERE bookmaker_id=(SELECT id FROM bookmakers WHERE slug='1win')
                    AND game_id=(SELECT id FROM games WHERE slug='aviator')
                    AND source='gamedata365'
                  ORDER BY round_end_at DESC LIMIT 1`),
      pool.query(`SELECT requests, last_request_at FROM provider_api_usage
                  WHERE provider='gamedata365' AND period_month = date_trunc('month', now())::date`),
      pool.query(`SELECT count(*)::int AS n FROM collection_errors
                  WHERE adapter='gamedata365' AND occurred_at > now() - interval '24 hours'`)
    ]);
    const capConfig = parseInt(process.env.GAMEDATA365_MONTHLY_CAP || '240', 10);
    const cap = Number.isFinite(capConfig) && capConfig >= 1 ? Math.min(capConfig, 270) : 240;
    const used = usage.rows[0] ? usage.rows[0].requests : 0;
    const lr = latestRound.rows[0] || null;
    gamedata365 = {
      bookmaker: gd.bookmaker_name,
      game: gd.game_name,
      source_label: 'GameData365 \u2014 1win Aviator',
      status: gd.status,
      verification: gd.verification,
      last_sync_at: gd.last_sync_at,
      last_success_at: gd.last_success_at,
      poll_interval_minutes: interval,
      collection_mode: 'periodic (every ' + interval + ' minutes, not real-time)',
      next_scheduled_at: gd.last_success_at
        ? new Date(new Date(gd.last_success_at).getTime() + interval * 60000).toISOString()
        : null,
      latest_round: lr ? {
        round_identifier: lr.round_identifier,
        multiplier: Number(lr.multiplier),
        round_end_at: lr.round_end_at,
        collected_at: lr.collected_at,
        stale: !!(lr.source_payload && lr.source_payload.stale)
      } : null,
      data_freshness_seconds: lr
        ? Math.max(0, Math.floor((Date.now() - new Date(lr.collected_at).getTime()) / 1000))
        : null,
      usage: { month: new Date().toISOString().slice(0, 7), requests: used, cap, remaining: Math.max(0, cap - used) },
      errors_24h: errs24.rows[0].n,
      public_exposure: process.env.GAMEDATA365_DATA_PUBLIC === 'true'
        ? 'enabled'
        : 'locked_pending_provider_permission'
    };
  }

  res.status(200).json({
    ok: true,
    generated_at: new Date().toISOString(),
    totals: {
      rounds: totals.rows[0].n,
      rounds_today: today.rows[0].n,
      latest_multiplier: latest.rows[0] ? Number(latest.rows[0].multiplier) : null,
      latest_at: latest.rows[0] ? latest.rows[0].round_end_at : null,
      latest_verification: latest.rows[0] ? latest.rows[0].verification : null,
      integrations_active: activeCount,
      integrations_disconnected: disconnCount,
      integrations_demo: demoCount,
      integrations_awaiting: awaitingCount,
      integrations_not_connected: notConnCount,
      workers_ok: workers.rows.filter(w => w.last_status === 'ok').length,
      workers_total: workers.rows.length
    },
    integrations: integrations.rows,
    workers: workers.rows,
    errors: errors.rows,
    recent_rounds: rounds.rows,
    bookmakers: books.rows,
    games: gamesList.rows,
    gamedata365
  });
}

async function handlePost(req, res) {
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 100000) req.destroy(); });
  req.on('end', async () => {
    let payload;
    try { payload = JSON.parse(body || '{}'); } catch (_) { res.status(400).json({ ok: false, error: 'invalid JSON' }); return; }

    if (payload.action === 'save_credential') {
      const { integration_id, credential_type, value } = payload;
      if (!integration_id || !credential_type || !value) { res.status(400).json({ ok: false, error: 'integration_id, credential_type and value are required' }); return; }
      if (!['api_key', 'feed_url', 'oauth_token'].includes(credential_type)) { res.status(400).json({ ok: false, error: 'credential_type must be api_key, feed_url or oauth_token (never a password)' }); return; }
      if (credential_type !== 'feed_url' && /^https?:\/\//i.test(value) === false && credential_type === 'feed_url') { res.status(400).json({ ok: false, error: 'feed_url must be a URL' }); return; }
      const enc = encrypt(String(value).trim());
      await pool.query(`UPDATE integration_credentials SET active=false WHERE integration_id=$1 AND credential_type=$2`, [integration_id, credential_type]);
      const ins = await pool.query(
        `INSERT INTO integration_credentials (integration_id, credential_type, encrypted_payload, key_hint, active, created_by)
         VALUES ($1,$2,$3,$4,true,'admin') RETURNING id`, [integration_id, credential_type, enc, hint(String(value).trim())]);
      await pool.query(`UPDATE integrations SET status='awaiting_authorization' WHERE id=$1 AND status IN ('not_connected')`, [integration_id]);
      await pool.query(`INSERT INTO audit_log (actor, action, target, detail)
                        VALUES ('admin','credential_saved',$1,$2)`,
        [`integration:${integration_id}`, JSON.stringify({ credential_id: ins.rows[0].id, credential_type, hint: hint(String(value).trim()) })]);
      res.status(200).json({ ok: true, credential_id: ins.rows[0].id, hint: hint(String(value).trim()) });
      return;
    }

    if (payload.action === 'set_status') {
      const { integration_id, status, note } = payload;
      const allowed = ['connected', 'syncing', 'disconnected', 'awaiting_authorization', 'not_connected', 'demo_data'];
      if (!integration_id || !allowed.includes(status)) { res.status(400).json({ ok: false, error: 'invalid integration_id or status' }); return; }
      await pool.query(`UPDATE integrations SET status=$2 WHERE id=$1`, [integration_id, status]);
      await pool.query(`INSERT INTO connection_history (integration_id, event, status, detail) VALUES ($1,'manual_update',$2,$3)`,
        [integration_id, status, note || 'manual status change by admin']);
      await pool.query(`INSERT INTO audit_log (actor, action, target, detail)
                        VALUES ('admin','integration_status_change',$1,$2)`,
        [`integration:${integration_id}`, JSON.stringify({ status, note: note || null })]);
      res.status(200).json({ ok: true });
      return;
    }

    res.status(400).json({ ok: false, error: 'unknown action' });
  });
}
