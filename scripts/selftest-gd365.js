#!/usr/bin/env node
/*
 * Crash AI — Set 4 self-test for the GameData365 integration.
 * Runs against the live database and the REAL captured API response
 * (data/sample/gamedata365-live-sample.json, captured 2026-12-09 14:37 UTC).
 * No fake data is ever inserted as production data: the one synthetic row used
 * for the duplicate test carries a selftest marker and is deleted afterwards.
 * Safe to re-run.
 */
const { q, pool } = require('../collector/lib/db');
const { validateRound } = require('../collector/lib/validate');
const { GameData365Adapter, ABSOLUTE_MONTHLY_CAP, capFromEnv } = require('../collector/adapters/gamedata365');
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra || ''); }
};

function responseStub(status, json) {
  return async () => ({
    status,
    ok: status >= 200 && status < 300,
    json: async () => (typeof json === 'string' ? JSON.parse(json) : json)
  });
}

(async () => {
  const sample = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'sample', 'gamedata365-live-sample.json'), 'utf8'));
  const adapter = new GameData365Adapter();

  // 1. Real response parsing: the captured live payload yields exactly one
  //    aviator round with the recorded values.
  const parsed = adapter.parse(sample);
  ok('parses the real captured response into one round', parsed.rounds.length === 1, JSON.stringify(parsed.rounds.length));
  const r0 = parsed.rounds[0];
  ok('round identifier from the real payload', r0.round_identifier === '6516684', r0.round_identifier);
  ok('multiplier from the real payload', Number(r0.multiplier) === 12, String(r0.multiplier));
  ok('provenance: source labelled GameData365 — 1win Aviator', r0._payload.data_source === 'GameData365 — 1win Aviator');
  ok('provenance: game provider spribe recorded', r0._payload.game_provider === 'spribe');
  ok('provenance: bookmaker recorded', r0._payload.bookmaker === '1win');
  ok('provenance: collection timestamp recorded', !!r0._payload.collected_at);
  ok('provenance: staleness recorded (false for live sample)', r0._payload.stale === false);
  ok('verification marked verified (real data)', parsed.meta.verification === 'verified');

  // 2. Stale-data detection: the same feed with stale=true is detected and kept.
  const staleBody = JSON.parse(JSON.stringify(sample));
  staleBody.games[0].stale = true; staleBody.games[0].age_seconds = 420;
  const parsedStale = adapter.parse(staleBody);
  ok('stale-data detection works', parsedStale.meta.stale === true && parsedStale.rounds[0]._payload.stale === true);

  // 3. Validation + UTC normalization: the real round passes validation and
  //    the timestamp lands as a UTC date.
  const v = validateRound(r0);
  ok('real round passes validation', v.ok === true, v.reason || '');
  ok('timestamp normalized to UTC', v.ok && v.round.round_end_at instanceof Date &&
     v.round.round_end_at.toISOString() === '2026-12-09T14:37:07.000Z',
     v.ok ? v.round.round_end_at : '');
  const badMulti = validateRound({ round_identifier: 'x', multiplier: -1, round_end_at: new Date().toISOString() });
  ok('validation rejects an impossible multiplier', badMulti.ok === false);

  // 4. Empty/garbled responses never produce invented rounds.
  const empty = adapter.parse({ status: 'ok', games_count: 0, games: [] });
  ok('no aviator entry yields zero rounds (nothing invented)', empty.rounds.length === 0);
  let parseErr = 0;
  try { adapter.parse({ status: 'error', error: 'bad key' }); } catch (e) { parseErr = e.code === 'PARSE' ? 1 : 0; }
  ok('API error payload raises PARSE', parseErr === 1);
  try { adapter.parse({ status: 'ok', games: [{ game_id: 'aviator', latest: { round_id: '1' } }] }); } catch (e) { parseErr = e.code === 'PARSE' ? 1 : 0; }
  ok('incomplete aviator entry raises PARSE', parseErr === 1);

  // 5. Authentication and failure handling (stubbed fetch, no real request).
  process.env.GAMEDATA365_API_KEY = 'selftest-not-a-real-key';
  try { await adapter.collect({}, [], responseStub(401, { status: 'error' })); ok('401 raises AUTH', false); }
  catch (e) { ok('401 raises AUTH', e.code === 'AUTH', e.code || ''); }
  try { await adapter.collect({}, [], async () => { throw new Error('dns fail'); }); ok('network failure raises NETWORK', false); }
  catch (e) { ok('network failure raises NETWORK', e.code === 'NETWORK', e.code || ''); }
  try { await adapter.collect({}, [], responseStub(200, 'not json')); ok('bad JSON raises PARSE', false); }
  catch (e) { ok('bad JSON raises PARSE', e.code === 'PARSE', e.code || ''); }
  delete process.env.GAMEDATA365_API_KEY;
  try { await adapter.collect({}, []); ok('missing key raises AWAITING_AUTHORIZATION', false); }
  catch (e) { ok('missing key raises AWAITING_AUTHORIZATION', e.code === 'AWAITING_AUTHORIZATION', e.code || ''); }

  // 5b. History shape: the documented /v1/crash/history payload parses into
  //     multiple rounds; gap markers are skipped and counted; backfilled kept.
  const hist = adapter.parse({
    status: 'ok', game_id: 'aviator', limit: 50, count: 3,
    rounds: [
      { round_id: 'hist-1', multiplier: 3.62, timestamp: '2026-12-09T17:40:00Z' },
      { round_id: 'hist-2', multiplier: 1.11, timestamp: '2026-12-09T17:39:41Z' },
      { type: 'gap', from: '2026-12-09T17:39:20Z', to: '2026-12-09T17:39:41Z' },
      { round_id: 'hist-3', multiplier: 1.04, timestamp: '2026-12-09T17:38:20Z', backfilled: true }
    ]
  });
  ok('history payload parses into 3 rounds (gap skipped)', hist.rounds.length === 3, String(hist.rounds.length));
  ok('history round values preserved', hist.rounds[0].round_identifier === 'hist-1' && hist.rounds[0].multiplier === 3.62);
  ok('history gap marker skipped and recorded in notes', hist.meta.notes.indexOf('gap marker') !== -1);
  ok('history backfilled flag kept in provenance', hist.rounds[2]._payload.backfilled === true);
  ok('every history round passes validation', hist.rounds.every((rr) => validateRound(rr).ok));

  // 5c. History failure falls back to the live endpoint (stubbed, no network,
  //     so no provider request is recorded).
  let calls = 0;
  const fbFetch = async (url) => { calls++; return calls === 1 ? responseStub(500, {})() : responseStub(200, sample)(); };
  const fb = await adapter.collect({}, [], fbFetch);
  ok('history failure falls back to the live endpoint', calls === 2 && fb.rounds.length === 1, 'calls=' + calls);

  // 6. Monthly budget: cap configuration and enforcement.
  ok('configured cap is clamped to the 270 ceiling (provider cap 300)', capFromEnv({ GAMEDATA365_MONTHLY_CAP: '9999' }) === ABSOLUTE_MONTHLY_CAP);
  ok('unset cap defaults to the planned 240', capFromEnv({}) === 240);
  const cap5 = 5;
  await q(`INSERT INTO provider_api_usage (provider, period_month, requests) VALUES ('selftest-cap', date_trunc('month', now())::date, 5)
           ON CONFLICT (provider, period_month) DO UPDATE SET requests = 5`);
  const over = await adapter.withinMonthlyBudget(cap5, 'selftest-cap');
  ok('budget gate blocks collection at the cap', over.allowed === false && over.used === 5, JSON.stringify(over));
  const under = await adapter.withinMonthlyBudget(240, 'selftest-cap-unused');
  ok('budget gate allows collection below the cap', under.allowed === true && under.used === 0);

  // 7. Database insertion + duplicate prevention (real table, real unique
  //    index; the marker row is deleted again immediately).
  const marker = 'selftest-gd365-' + Date.now();
  const bId = (await q(`SELECT id FROM bookmakers WHERE slug='1win'`)).rows[0].id;
  const gId = (await q(`SELECT id FROM games WHERE slug='aviator'`)).rows[0].id;
  const ins = async () => (await q(`
    INSERT INTO game_rounds (bookmaker_id, game_id, round_identifier, multiplier, round_end_at, source, verification, source_payload)
    VALUES ($1,$2,$3,12.00,'2026-12-09T14:37:07Z','gamedata365','verified',$4)
    ON CONFLICT (bookmaker_id, game_id, round_identifier) DO NOTHING RETURNING id`,
    [bId, gId, marker, JSON.stringify({ selftest: true })])).rows.length;
  const first = await ins(), second = await ins();
  ok('round inserts once', first === 1);
  ok('duplicate round_identifier is not re-inserted', second === 0);
  const cnt = await q(`SELECT count(*)::int AS n FROM game_rounds WHERE round_identifier=$1 AND source='gamedata365'`, [marker]);
  ok('exactly one stored row for the round', cnt.rows[0].n === 1);
  await q(`DELETE FROM game_rounds WHERE round_identifier=$1 AND source='gamedata365' AND source_payload->>'selftest'='true'`, [marker]);
  const after = await q(`SELECT count(*)::int AS n FROM game_rounds WHERE round_identifier=$1`, [marker]);
  ok('selftest marker row removed (no synthetic data left behind)', after.rows[0].n === 0);

  // 8. Demo/real separation: no GameData365 row is ever demo data, and the
  //    demo feed lives on its own bookmaker so analytics never mix.
  const mixed = await q(`SELECT count(*)::int AS n FROM game_rounds WHERE source='gamedata365' AND verification='demo'`);
  ok('no demo data under the GameData365 source', mixed.rows[0].n === 0);
  const demoRows = await q(`SELECT count(*)::int AS n FROM game_rounds WHERE verification='demo' AND source<>'test_feed'`);
  ok('demo rows exist only under the demo source', demoRows.rows[0].n === 0);

  // 9. Restart safety: the integration and its state rows exist and are sane.
  const itg = await q(`SELECT i.status, i.verification, i.poll_interval_minutes FROM integrations i
                       JOIN bookmakers b ON b.id=i.bookmaker_id JOIN games g ON g.id=i.game_id
                       WHERE b.slug='1win' AND g.slug='aviator' AND i.adapter='gamedata365'`);
  ok('GameData365 integration registered with a 180-minute cadence',
     itg.rows.length === 1 && itg.rows[0].poll_interval_minutes === 180,
     JSON.stringify(itg.rows));
  ok('integration status is an honest known value',
     itg.rows.length && ['connected','syncing','disconnected','awaiting_authorization','not_connected','demo_data'].includes(itg.rows[0].status),
     itg.rows.length ? itg.rows[0].status : '');

  // 10. Live-state consistency once the real collector has run (skipped on a
  //     fresh database where nothing has been collected yet).
  const usage = await q(`SELECT requests FROM provider_api_usage WHERE provider='gamedata365' AND period_month=date_trunc('month', now())::date`);
  const real = await q(`SELECT count(*)::int AS n FROM game_rounds WHERE source='gamedata365'`);
  if (usage.rows.length && usage.rows[0].requests > 0) {
    const last = await q(`SELECT round_identifier, multiplier, round_end_at, collected_at, verification, source_payload
                          FROM game_rounds WHERE source='gamedata365' ORDER BY round_end_at DESC LIMIT 1`);
    if (last.rows[0]) {
      const p = last.rows[0].source_payload || {};
      console.log('LIVE last GameData365 round: id=' + last.rows[0].round_identifier +
                  ' multiplier=' + last.rows[0].multiplier +
                  ' round_end_at=' + new Date(last.rows[0].round_end_at).toISOString() +
                  ' collected_at=' + new Date(last.rows[0].collected_at).toISOString() +
                  ' verification=' + last.rows[0].verification +
                  ' source=' + (p.data_source || '?') +
                  ' game_provider=' + (p.game_provider || '?') +
                  ' stale=' + p.stale);
    }
    ok('real collection recorded: rounds exist for requests consumed', real.rows[0].n > 0,
       `requests=${usage.rows[0].requests} rounds=${real.rows[0].n}`);
    ok('usage counter stays far below the provider 300 cap', usage.rows[0].requests <= 240,
       `requests=${usage.rows[0].requests}`);
  } else {
    console.log('SKIP live-state checks (no real collection recorded yet)');
  }

  console.log(`\nGAMEDATA365 SELF-TEST RESULT: ${pass} passed, ${fail} failed`);
  await pool.end();
  process.exit(fail ? 1 : 0);
})().catch(async (e) => {
  console.error('selftest-gd365 crashed:', e && e.stack || e);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
