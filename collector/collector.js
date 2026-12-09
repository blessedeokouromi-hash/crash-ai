#!/usr/bin/env node
/*
 * Crash AI - Automatic Monitoring Engine: background collection worker.
 *
 * Runs as a scheduled job (GitHub Actions every 5 minutes) completely
 * independently of user sessions. For every registered integration it:
 *   - records the run in worker_state (restart recovery),
 *   - runs the integration's adapter (authorized feeds only),
 *   - validates and normalizes each round (UTC timestamps),
 *   - inserts rounds with duplicate detection (unique index + ON CONFLICT),
 *   - updates daily stats, threshold frequencies and multiplier distribution,
 *   - logs connection history and collection errors,
 *   - maintains honest integration statuses (never claims a live connection
 *     that is not verified).
 */
const { q, pool } = require('./lib/db');
const { validateRound } = require('./lib/validate');
const registry = require('./adapters/registry');

const log = (...a) => console.log(new Date().toISOString(), '[collector]', ...a);

async function main() {
  const started = Date.now();
  log('worker starting');

  const integrations = await q(`
    SELECT i.id, i.status, i.verification, i.last_success_at, i.consecutive_failures,
           i.adapter, i.poll_interval_minutes, b.slug AS bookmaker_slug, b.name AS bookmaker_name,
           g.slug AS game_slug, g.name AS game_name
    FROM integrations i
    JOIN bookmakers b ON b.id = i.bookmaker_id
    JOIN games g ON g.id = i.game_id
    WHERE i.adapter <> 'none'
    ORDER BY i.id`);

  if (integrations.rows.length === 0) { log('no integrations registered; exiting'); return; }

  let totalInserted = 0, totalDuplicates = 0, totalRejected = 0, failures = 0;

  for (const itg of integrations.rows) {
    const workerKey = `collector:${itg.bookmaker_slug}:${itg.game_slug}`;
    const runStartedAt = new Date();

    // per-integration cadence: the scheduler ticks every 5 minutes, but an
    // integration with a longer poll_interval_minutes runs only when due.
    // After a failed attempt the retry gap is at least 30 minutes so a down
    // feed is never hammered (each real attempt consumes provider quota).
    const intervalMin = itg.poll_interval_minutes || 5;
    if (intervalMin > 5) {
      const nowMs = Date.now();
      const lastSuccessMs = itg.last_success_at ? new Date(itg.last_success_at).getTime() : 0;
      const lastRunMs = prevRow && prevRow.last_run_at ? new Date(prevRow.last_run_at).getTime() : 0;
      const due = !lastSuccessMs || (nowMs - lastSuccessMs >= intervalMin * 60 * 1000);
      const retryGap = Math.max(30, Math.floor(intervalMin / 6)) * 60 * 1000;
      const gapOk = !lastRunMs || (nowMs - lastRunMs >= retryGap);
      if (!due || !gapOk) {
        const nextDue = due
          ? `retry gap until ${new Date(lastRunMs + retryGap).toISOString()}`
          : `next due ${new Date(lastSuccessMs + intervalMin * 60 * 1000).toISOString()}`;
        log(`integration ${itg.bookmaker_slug}/${itg.game_slug}: skipped (every ${intervalMin} min; ${nextDue})`);
        continue;
      }
    }

    // restart recovery: a previous run that never finished marks this run as its recovery
    const prev = await q(`SELECT last_status, last_run_at, runs_count FROM worker_state WHERE worker_key = $1`, [workerKey]);
    const prevRow = prev.rows[0];
    const recovering = prevRow && prevRow.last_status === 'running' &&
      prevRow.last_run_at && (Date.now() - new Date(prevRow.last_run_at).getTime() > 60 * 1000);
    await q(`
      INSERT INTO worker_state (worker_key, last_run_at, last_status, runs_count, recovery_of, updated_at)
      VALUES ($1, now(), 'running', COALESCE($2,0) + 1, $3, now())
      ON CONFLICT (worker_key) DO UPDATE
      SET last_run_at = now(), last_status = 'running',
          runs_count = COALESCE(worker_state.runs_count,0) + 1, recovery_of = $3, updated_at = now()`,
      [workerKey, prevRow ? prevRow.runs_count : 0, recovering ? `interrupted run from ${prevRow.last_run_at}` : null]);

    let status = 'syncing';
    if (recovering) log(`integration ${itg.bookmaker_slug}/${itg.game_slug}: RECOVERY run - resuming after interrupted run from ${prevRow.last_run_at}`);
    try {
      const creds = await q(`
        SELECT credential_type, encrypted_payload, key_hint FROM integration_credentials
        WHERE integration_id = $1 AND active = true ORDER BY id DESC LIMIT 1`, [itg.id]);

      const adapter = registry.get(itg.adapter);
      if (!adapter) throw Object.assign(new Error('unknown adapter ' + itg.adapter), { code: 'UNKNOWN' });

      const t0 = Date.now();
      const { rounds, meta } = await adapter.collect(itg, creds.rows);

      let inserted = 0, duplicates = 0, rejected = 0;
      for (const raw of rounds) {
        const v = validateRound(raw);
        if (!v.ok) {
          rejected++;
          await q(`INSERT INTO collection_errors (integration_id, bookmaker_id, game_id, adapter, error_type, message, context)
                   VALUES ($1,$2,$3,$4,'validation',$5,$6)`,
            [itg.id, null, null, itg.adapter, `rejected round: ${v.reason}`, JSON.stringify({ round: raw })]);
          continue;
        }
        const r = v.round;
        const ins = await q(`
          INSERT INTO game_rounds (bookmaker_id, game_id, round_identifier, multiplier, round_start_at, round_end_at, source, verification, source_payload)
          VALUES ((SELECT id FROM bookmakers WHERE slug=$1), (SELECT id FROM games WHERE slug=$2), $3, $4, $5, $6, $7, $8, $9)
          ON CONFLICT (bookmaker_id, game_id, round_identifier) DO NOTHING
          RETURNING id`,
          [itg.bookmaker_slug, itg.game_slug, r.round_identifier, r.multiplier, r.round_start_at, r.round_end_at, itg.adapter, meta.verification, JSON.stringify(raw._payload || {})]);
        if (ins.rows.length) inserted++; else duplicates++;
      }

      totalInserted += inserted; totalDuplicates += duplicates; totalRejected += rejected;

      const newStatus = meta.verification === 'demo' ? 'demo_data' : 'connected';
      status = newStatus;
      await q(`
        UPDATE integrations SET status=$2, verification=$3, last_sync_at=now(), last_success_at=now(), consecutive_failures=0
        WHERE id=$1`, [itg.id, newStatus, meta.verification]);

      // analytics updates for every round inserted
      if (inserted > 0) {
        await q(`SELECT update_round_analytics((SELECT id FROM bookmakers WHERE slug=$1), (SELECT id FROM games WHERE slug=$2))`,
          [itg.bookmaker_slug, itg.game_slug]);
      }

      await q(`INSERT INTO connection_history (integration_id, bookmaker_id, game_id, event, status, detail, latency_ms)
               VALUES ($1, (SELECT id FROM bookmakers WHERE slug=$2), (SELECT id FROM games WHERE slug=$3),
                       $4, $5, $6, $7)`,
        [itg.id, itg.bookmaker_slug, itg.game_slug, inserted > 0 ? 'sync_ok' : 'sync_empty', status,
         `${inserted} new, ${duplicates} duplicates, ${rejected} rejected`, Date.now() - t0]);

      log(`integration ${itg.bookmaker_slug}/${itg.game_slug}: +${inserted} new, ${duplicates} dup, ${rejected} rejected -> ${status}`);
      await finalizeWorker(workerKey, runStartedAt, 'ok');

    } catch (err) {
      failures++;
      const code = err.code || 'UNKNOWN';
      const map = { NETWORK: 'network', PARSE: 'parse', VALIDATION: 'validation', AUTH: 'auth', RATE_LIMIT: 'rate_limit', AWAITING_AUTHORIZATION: 'auth', UNKNOWN: 'unknown' };
      // Awaiting authorization is a state, not a failure: keep the honest status.
      if (code === 'AWAITING_AUTHORIZATION') {
        status = 'awaiting_authorization';
        await q(`UPDATE integrations SET status='awaiting_authorization' WHERE id=$1`, [itg.id]);
        await q(`INSERT INTO connection_history (integration_id, event, status, detail)
                 VALUES ($1,'sync_empty','awaiting_authorization',$2)`, [itg.id, err.message]);
        log(`integration ${itg.bookmaker_slug}/${itg.game_slug}: awaiting authorization (${err.message})`);
      } else if (code === 'BUDGET_CUTOFF') {
        // Planned pause inside the free tier: collection stops before the
        // provider's monthly allowance. Not a failure; the integration's
        // status is left exactly as it is.
        status = itg.status;
        await q(`INSERT INTO connection_history (integration_id, bookmaker_id, game_id, event, status, detail)
                 VALUES ($1, (SELECT id FROM bookmakers WHERE slug=$2), (SELECT id FROM games WHERE slug=$3), 'sync_empty', 'budget_cutoff', $4)`,
          [itg.id, itg.bookmaker_slug, itg.game_slug, err.message]);
        log(`integration ${itg.bookmaker_slug}/${itg.game_slug}: BUDGET CUTOFF - ${err.message}`);
      } else {
        const cf = (itg.consecutive_failures || 0) + 1;
        status = cf >= 3 ? 'disconnected' : 'syncing';
        await q(`UPDATE integrations SET status=$2, consecutive_failures=$3 WHERE id=$1`, [itg.id, status, cf]);
        await q(`INSERT INTO collection_errors (integration_id, bookmaker_id, game_id, adapter, error_type, message, context)
                 VALUES ($1, (SELECT id FROM bookmakers WHERE slug=$2), (SELECT id FROM games WHERE slug=$3), $4, $5, $6, $7)`,
          [itg.id, itg.bookmaker_slug, itg.game_slug, itg.adapter, map[code] || 'unknown', err.message, JSON.stringify({ code })]);
        await q(`INSERT INTO connection_history (integration_id, event, status, detail)
                 VALUES ($1,'error',$2,$3)`, [itg.id, status, err.message]);
        log(`integration ${itg.bookmaker_slug}/${itg.game_slug}: ERROR ${code}: ${err.message} -> ${status}`);
      }
      await finalizeWorker(workerKey, runStartedAt,
        code === 'AWAITING_AUTHORIZATION' ? 'awaiting_authorization'
        : code === 'BUDGET_CUTOFF' ? 'budget_cutoff'
        : 'error');
    }
  }

  const dur = Date.now() - started;
  await q(`INSERT INTO connection_history (event, status, detail, latency_ms)
           VALUES ('worker_end','ok',$1,$2)`, [`inserted=${totalInserted} dup=${totalDuplicates} rejected=${totalRejected} failures=${failures}`, dur]);
  log(`worker finished in ${dur}ms: inserted=${totalInserted} duplicates=${totalDuplicates} rejected=${totalRejected} adapter_failures=${failures}`);
  await pool.end();
  process.exit(0);
}

async function finalizeWorker(workerKey, runStartedAt, lastStatus) {
  await q(`
    UPDATE worker_state SET last_status=$2, last_success_at=$3, updated_at=now() WHERE worker_key=$1`,
    [workerKey, lastStatus, lastStatus === 'ok' ? runStartedAt : null]);
}

main().catch(async (e) => {
  log('FATAL', e && e.stack || e);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
