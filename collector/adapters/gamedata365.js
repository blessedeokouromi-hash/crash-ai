// Crash AI — GameData365 adapter (Set 4).
// Real, authorized data source: GameData365's documented Data API (free plan).
//   Endpoint:  GET https://api.gamedata365.com/v1/crash/live?game=aviator
//   Auth:      X-API-Key header; the key is read ONLY from the environment
//              variable GAMEDATA365_API_KEY. It is never hardcoded anywhere.
//   Budget:    a monthly request counter (provider_api_usage) stops collection
//              BEFORE the provider's 300-request monthly allowance. Planned
//              maximum is 240 requests/30 days; the configured cap is clamped
//              to at most 270. History downloads (10/day on the Free plan)
//              are never used by this adapter.
//   Honesty:   every round keeps full provenance (provider, game, bookmaker,
//              staleness, collection time). Nothing is ever invented to fill
//              gaps: if the feed has no aviator entry, zero rounds are returned.
//   Commercial restriction: until GameData365 grants written permission, the
//   data stays in private storage and public exposure stays locked
//   (GAMEDATA365_DATA_PUBLIC=false; see api/monitoring.js and the dashboard).
const { AdapterBase } = require('./base');
const { q } = require('../lib/db');

const ENDPOINT = 'https://api.gamedata365.com/v1/crash/live?game=aviator';
const PROVIDER_KEY = 'gamedata365';
const DEFAULT_MONTHLY_CAP = 240;   // planned maximum usage per 30 days
const ABSOLUTE_MONTHLY_CAP = 270;  // configuration ceiling; provider cap is 300

function capFromEnv(env) {
  const n = parseInt(env.GAMEDATA365_MONTHLY_CAP || String(DEFAULT_MONTHLY_CAP), 10);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_MONTHLY_CAP;
  return Math.min(n, ABSOLUTE_MONTHLY_CAP);
}

class GameData365Adapter extends AdapterBase {
  constructor() { super({ id: PROVIDER_KEY, verification: 'verified' }); }

  monthlyCap() { return capFromEnv(process.env); }

  // Budget gate: is another provider request still allowed this month?
  async withinMonthlyBudget(cap, provider) {
    const r = await q(
      `SELECT requests FROM provider_api_usage WHERE provider=$1 AND period_month = date_trunc('month', now())::date`,
      [provider || PROVIDER_KEY]);
    const used = r.rows[0] ? r.rows[0].requests : 0;
    return { allowed: used < cap, used, cap };
  }

  // Records one consumed provider request for the current month.
  async recordUsage(provider) {
    await q(`
      INSERT INTO provider_api_usage (provider, period_month, requests, last_request_at, updated_at)
      VALUES ($1, date_trunc('month', now())::date, 1, now(), now())
      ON CONFLICT (provider, period_month)
      DO UPDATE SET requests = provider_api_usage.requests + 1,
                    last_request_at = now(), updated_at = now()`,
      [provider || PROVIDER_KEY]);
  }

  async collect(integration, credentials, fetchImpl) {
    const key = process.env.GAMEDATA365_API_KEY;
    if (!key) {
      const e = new Error('GameData365 API key is not configured (env GAMEDATA365_API_KEY)');
      e.code = 'AWAITING_AUTHORIZATION';
      throw e;
    }
    const cap = this.monthlyCap();
    const budget = await this.withinMonthlyBudget(cap);
    if (!budget.allowed) {
      const e = new Error(`monthly safety cutoff reached: ${budget.used}/${budget.cap} requests used this month; collection paused so the provider's 300-request allowance is never exceeded`);
      e.code = 'BUDGET_CUTOFF';
      throw e;
    }

    const fetchFn = fetchImpl || global.fetch;
    if (!fetchFn) { const e = new Error('no fetch available'); e.code = 'UNKNOWN'; throw e; }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    let resp;
    try {
      resp = await fetchFn(ENDPOINT, { signal: controller.signal, headers: { 'accept': 'application/json', 'X-API-Key': key } });
    } catch (err) {
      clearTimeout(timer);
      const e = new Error('network error contacting GameData365: ' + err.message);
      e.code = 'NETWORK';
      throw e;
    }
    clearTimeout(timer);
    // Any real HTTP response consumes a provider request: record it honestly.
    // Stubbed fetches (tests) never touch the counter.
    if (!fetchImpl) await this.recordUsage();
    if (resp.status === 429) { const e = new Error('GameData365 rate limited; backing off'); e.code = 'RATE_LIMIT'; throw e; }
    if (resp.status === 401 || resp.status === 403) { const e = new Error('GameData365 rejected the API key'); e.code = 'AUTH'; throw e; }
    if (!resp.ok) { const e = new Error('GameData365 returned status ' + resp.status); e.code = 'NETWORK'; throw e; }
    let body;
    try { body = await resp.json(); } catch (err) { const e = new Error('GameData365 response was not JSON'); e.code = 'PARSE'; throw e; }
    return this.parse(body);
  }

  // Pure response parsing, unit-testable against the real captured sample.
  parse(body) {
    if (!body || typeof body !== 'object') { const e = new Error('unexpected GameData365 payload'); e.code = 'PARSE'; throw e; }
    if (body.status === 'error') {
      const e = new Error('GameData365 API error: ' + (body.error || body.message || 'unknown'));
      e.code = 'PARSE';
      throw e;
    }
    const games = Array.isArray(body.games) ? body.games : [];
    const g = games.find((x) => x && x.game_id === 'aviator');
    if (!g || !g.latest) {
      return { rounds: [], meta: { verification: 'verified', notes: 'no aviator entry in the GameData365 response; nothing invented' } };
    }
    const latest = g.latest;
    if (latest.round_id == null || latest.multiplier == null || !latest.timestamp) {
      const e = new Error('GameData365 aviator entry is missing round fields');
      e.code = 'PARSE';
      throw e;
    }
    const round = {
      round_identifier: String(latest.round_id),
      multiplier: Number(latest.multiplier),
      round_start_at: null,
      round_end_at: latest.timestamp,
      _payload: {
        data_source: 'GameData365 — 1win Aviator',
        provider: 'gamedata365',
        game_id: g.game_id,
        game_name: g.game_name || 'Aviator',
        game_provider: g.provider || 'spribe',
        bookmaker: '1win',
        stale: !!g.stale,
        age_seconds: g.age_seconds != null ? Number(g.age_seconds) : null,
        server_time: body.server_time || null,
        collected_at: new Date().toISOString()
      }
    };
    return { rounds: [round], meta: { verification: 'verified', notes: 'GameData365 live feed (periodic collection, not real-time)', stale: !!g.stale } };
  }
}

module.exports = { GameData365Adapter, ENDPOINT, PROVIDER_KEY, DEFAULT_MONTHLY_CAP, ABSOLUTE_MONTHLY_CAP, capFromEnv };
