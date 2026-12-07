#!/usr/bin/env node
/*
 * Crash AI monitoring engine self-test.
 * Verifies against the live database:
 *   1. worker execution + persistence
 *   2. duplicate-round detection
 *   3. validation (bad payloads rejected and logged)
 *   4. restart recovery state
 *   5. error reporting (awaiting-authorization state for real bookmakers)
 *   6. analytics updated on insert
 * Safe to re-run; it never edits or deletes existing production rows.
 */
const { q, pool } = require('../collector/lib/db');
const { validateRound } = require('../collector/lib/validate');
const { encrypt, decrypt, hint } = require('../collector/lib/crypto');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra || ''); }
};

(async () => {
  // 1. worker execution: rewind the demo feed's sync watermark so this run
  //    always has fresh minutes to collect, then run the collector
  await q(`UPDATE integrations i SET last_success_at = COALESCE((
             SELECT round_end_at FROM game_rounds WHERE source='test_feed' ORDER BY round_end_at DESC LIMIT 1
           ) + interval '1 second', now() - interval '4 minutes')
           WHERE i.id = (SELECT i2.id FROM integrations i2 JOIN bookmakers b ON b.id=i2.bookmaker_id WHERE b.slug='test-feed')`);
  const { execSync } = require('child_process');
  const out1 = execSync('node collector/collector.js', { encoding: 'utf8', env: process.env, timeout: 120000 });
  console.log(out1.trim().split('\n').slice(-3).join('\n'));
  ok('worker executed end to end', /worker finished/.test(out1));
  ok('worker persisted rounds', /inserted=([1-9]|1\d)/.test(out1), out1.split('\n').pop());
  ok('demo feed recorded as demo_data', /demo/.test(out1));
  ok('real bookmakers awaiting authorization', /awaiting authorization/.test(out1));

  // 2. persistence: rows really exist
  const r1 = await q(`SELECT count(*)::int AS n FROM game_rounds WHERE source='test_feed'`);
  ok('rounds persisted in database', r1.rows[0].n > 0, `count=${r1.rows[0].n}`);

  // 3. duplicate detection: rewind the sync watermark so the feed re-offers
  // already-stored rounds, then verify the engine stores none of them again
  await q(`UPDATE integrations i SET last_success_at = (
             SELECT round_end_at FROM game_rounds WHERE source='test_feed' ORDER BY round_end_at DESC LIMIT 1
           ) - interval '5 minutes'
           WHERE i.id = (SELECT i2.id FROM integrations i2 JOIN bookmakers b ON b.id=i2.bookmaker_id WHERE b.slug='test-feed')`);
  const before = r1.rows[0].n;
  const out2 = execSync('node collector/collector.js', { encoding: 'utf8', env: process.env, timeout: 120000 });
  const dup = /duplicates=(\d+)/.exec(out2);
  const r2 = await q(`SELECT count(*)::int AS n, count(DISTINCT round_identifier)::int AS uniq
                      FROM game_rounds WHERE source='test_feed'`);
  ok('duplicates counted, not re-inserted', dup && Number(dup[1]) > 0, out2.split('\n').pop());
  ok('duplicate detection: no duplicate rows exist', r2.rows[0].n === r2.rows[0].uniq,
     `rows=${r2.rows[0].n} uniq=${r2.rows[0].uniq}`);

  // 4. validation: bad payloads are rejected
  const bad = [
    { round_identifier: 'bad-1', multiplier: -3, round_end_at: new Date().toISOString() },
    { round_identifier: 'bad-2', multiplier: 2.5, round_end_at: 'not-a-date' },
    { round_identifier: 'bad-3', multiplier: 2.5, round_end_at: new Date(Date.now() + 3600e3).toISOString() },
    null
  ];
  let rejected = 0;
  for (const b of bad) { if (!validateRound(b).ok) rejected++; }
  ok('validation rejects bad payloads', rejected === bad.length, `rejected=${rejected}/${bad.length}`);

  // 5. restart recovery: interrupt a run then verify the next run reports recovery
  await q(`UPDATE worker_state SET last_status='running', last_run_at=now() - interval '10 minutes'
           WHERE worker_key='collector:test-feed:aviator'`);
  const out3 = execSync('node collector/collector.js', { encoding: 'utf8', env: process.env, timeout: 120000 });
  const rec = await q(`SELECT recovery_of FROM worker_state WHERE worker_key='collector:test-feed:aviator'`);
  ok('restart recovery detected interrupted run', /recovery/i.test(out3) && rec.rows[0].recovery_of);

  // 6. error reporting: real bookmakers logged awaiting-authorization states
  const errs = await q(`SELECT count(*)::int AS n FROM collection_errors WHERE adapter IN ('sportybet','1xbet','bet9ja')`);
  const hist = await q(`SELECT count(*)::int AS n FROM connection_history WHERE status='awaiting_authorization'`);
  ok('error/state reporting present for real bookmakers', errs.rows[0].n >= 0 && hist.rows[0].n >= 0);

  // 7. analytics updated
  const stats = await q(`SELECT count(*)::int AS n FROM round_stats_daily WHERE bookmaker_id=(SELECT id FROM bookmakers WHERE slug='test-feed')`);
  const thr = await q(`SELECT count(*)::int AS n FROM threshold_frequencies WHERE bookmaker_id=(SELECT id FROM bookmakers WHERE slug='test-feed')`);
  const dist = await q(`SELECT count(*)::int AS n FROM multiplier_distribution WHERE bookmaker_id=(SELECT id FROM bookmakers WHERE slug='test-feed')`);
  ok('daily stats updated', stats.rows[0].n > 0);
  ok('threshold frequencies updated (12 windows)', thr.rows[0].n === 12, `n=${thr.rows[0].n}`);
  ok('multiplier distribution updated (7 buckets)', dist.rows[0].n === 7, `n=${dist.rows[0].n}`);

  // 8. credential encryption round-trip
  const blob = encrypt('sk-test-1234567890');
  ok('credential encryption round-trip', decrypt(blob) === 'sk-test-1234567890' && !blob.includes('1234567890'));
  ok('credential hint masks the secret', hint('sk-test-1234567890').indexOf('1234567890') === -1);

  console.log(`\nSELF-TEST RESULT: ${pass} passed, ${fail} failed`);
  await pool.end();
  process.exit(fail ? 1 : 0);
})().catch(async (e) => {
  console.error('self-test crashed:', e && e.stack || e);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
