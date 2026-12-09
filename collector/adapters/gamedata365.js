// Crash AI — GameData365 adapter (Set 4).
// Real, authorized data source: GameData365's documented Data API (free plan).
//   Primary endpoint:  GET https://api.gamedata365.com/v1/crash/history?game=aviator&limit=50
//     A crash game's past rounds, newest first (free plan depth: last 50 results).
//     One call counts as one request, so the budget plan is unchanged while the
//     data per poll goes from 1 round to up to 50.
//   Fallback endpoint: GET https://api.gamedata365.com/v1/crash/live?game=aviator
//     The newest round only; used only when the history endpoint fails.
//   Auth:      X-API-Key header; the key is read ONLY from the environment
//              variable GAMEDATA365_API_KEY. It is never hardcoded anywhere.
//   Budget:    a monthly request counter (provider_api_usage) stops collection
//              BEFORE the provider's 300-request monthly allowance. Planned
//              maximum is 240 requests/30 days; the configured cap is clamped
//              to at most 270. History downloads (the CSV file route, 10/day on
//              the Free plan) are never used by this adapter.
//   Honesty:   every round keeps full provenance (provider, game, bookmaker,
//              staleness, collection time). Gaps arrive as {type:"gap"} markers
//              and are skipped, never silently closed; recovered rounds carry
//              backfilled:true and keep it. Nothing is ever invented.
//   Commercial restriction: until GameData365 grants written permission, the
//   data stays in private storage and public exposure stays locked
//   (GAMEDATA365_DATA_PUBLIC=false; see api/monitoring.js and the dashboard).
const { AdapterBase } = require('./base');
const { q } = require('../lib/db');

const HISTORY_ENDPOINT = 'https://api.gamedata365.com/v1/crash/history?game=aviator&limit=50';
const LIVE_ENDPOINT = 'https://api.gamedata365.com/v1/crash/live?game=aviator';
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

  // One authenticated GET returning parsed JSON. Marks auth/rate-limit errors
  // fatal (they must not trigger the live-endpoint fallback).
  async fetchJson(fetchFn, url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    let resp;
    try {
      resp = await fetchFn(url, { signal: controller.signal, headers: { 'accept': 'application/json', 'X-API-Key': process.env.GAMEDATA365_API_KEY } });
    } catch (err) {
      clearTimeout(timer);
      const e = new Error('network error contacting GameData365: ' + err.message);
      e.code = 'NETWORK';
      throw e;
    }
    clearTimeout(timer);
    if (resp.status === 429) { const e = new Error('GameData365 rate limited; backing off'); e.code = 'RATE_LIMIT'; e.fatal = true; throw e; }
    if (resp.status === 401 || resp.status === 403) { const e = new Error('GameData365 rejected the API key'); e.code = 'AUTH'; e.fatal = true; throw e; }
    if (!resp.ok) { const e = new Error('GameData365 returned status ' + resp.status); e.code = 'NETWORK'; throw e; }
    try { return await resp.json(); } catch (err) { const e = new Error('GameData365 response was not JSON'); e.code = 'PARSE'; throw e; }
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

    try {
      const body = await this.fetchJson(fetchFn, HISTORY_ENDPOINT);
      // Any real HTTP response consumes a provider request: record it honestly.
      // Stubbed fetches (tests) never touch the counter.
      if (!fetchImpl) await this.recordUsage();
      return this.parse(body);
    } catch (err) {
      if (err.fatal) throw err;
      // History failed for a non-auth reason (network, HTTP error, bad JSON):
      // fall back to the live endpoint so the newest round still lands. That
      // second real call also counts against the budget.
      const body = await this.fetchJson(fetchFn, LIVE_ENDPOINT);
      if (!fetchImpl) await this.recordUsage();
      return this.parse(body);
    }
  }

  // Pure response parsing, unit-testable against captured samples. Detects the
  // history shape (rounds array) and the live shape (games array).
  parse(body) {
    if (!body || typeof body !== 'object') { const e = new Error('unexpected GameData365 payload'); e.code = 'PARSE'; throw e; }
    if (body.status === 'error') {
      const e = new Error('GameData365 API error: ' + (body.error || body.message || 'unknown'));
      e.code = 'PARSE';
      throw e;
    }
    if (Array.isArray(body.rounds)) return this.parseHistory(body);
    if (Array.isArray(body.games)) return this.parseLive(body);
    const e = new Error('unexpected GameData365 payload shape');
    e.code = 'PARSE';
    throw e;
  }

  // /v1/crash/history: past rounds, newest first. Gap markers are skipped and
  // counted, never silently closed; invalid entries are skipped and counted.
  parseHistory(body) {
    const rounds = [];
    let gaps = 0, invalid = 0;
    for (const r of body.rounds) {
      if (!r || typeof r !== 'object') continue;
      if (r.type === 'gap') { gaps++; continue; }
      if (r.round_id == null || r.multiplier == null || !r.timestamp) { invalid++; continue; }
      rounds.push({
        round_identifier: String(r.round_id),
        multiplier: Number(r.multiplier),
        round_start_at: null,
        round_end_at: r.timestamp,
        _payload: {
          data_source: 'GameData365 — 1win Aviator',
          provider: 'gamedata365',
          game_id: body.game_id || 'aviator',
          game_name: 'Aviator',
          game_provider: 'spribe',
          bookmaker: '1win',
          backfilled: !!r.backfilled,
          server_time: body.server_time || null,
          collected_at: new Date().toISOString()
        }
      });
    }
    return { rounds, meta: { verification: 'verified', notes: `GameData365 history feed: ${rounds.length} round(s), ${gaps} gap marker(s) skipped, ${invalid} invalid entr(ies) skipped; nothing invented` } };
  }

  // /v1/crash/live: the newest round only.
  parseLive(body) {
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

module.exports = { GameData365Adapter, ENDPOINT: HISTORY_ENDPOINT, LIVE_ENDPOINT, HISTORY_ENDPOINT, PROVIDER_KEY, DEFAULT_MONTHLY_CAP, ABSOLUTE_MONTHLY_CAP, capFromEnv };
