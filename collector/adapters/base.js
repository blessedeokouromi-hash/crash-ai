// Adapter contract: collect(integration, credentials) returns
// { rounds: [...], meta: { verification, notes } } or throws.
class AdapterBase {
  constructor(def) { this.def = def; }
  get id() { return this.def.id; }
  get verification() { return this.def.verification || 'unverified'; }

  // Credential-gated HTTP feed adapter for licensed/authorized feeds.
  async collectAuthorizedFeed(integration, credentials, fetchFn) {
    if (!credentials || credentials.length === 0) {
      const e = new Error('No authorized data source configured for this integration');
      e.code = 'AWAITING_AUTHORIZATION';
      throw e;
    }
    const cred = credentials[0];
    let feedUrl = null;
    try {
      const { decrypt } = require('../lib/crypto');
      if (cred.credential_type === 'feed_url') feedUrl = decrypt(cred.encrypted_payload);
      else if (cred.credential_type === 'api_key') {
        // An api_key alone is not enough: the feed endpoint must be a documented,
        // authorized URL. A key with no authorized endpoint stays unconnected.
        const e = new Error('API key saved but no authorized feed endpoint is on file');
        e.code = 'AWAITING_AUTHORIZATION';
        throw e;
      }
    } catch (err) {
      if (err.code === 'AWAITING_AUTHORIZATION') throw err;
      throw err;
    }
    const fetchImpl = fetchFn || require('node:https').get ? global.fetch : null;
    if (!fetchImpl) { const e = new Error('no fetch available'); e.code = 'UNKNOWN'; throw e; }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    let resp;
    try {
      resp = await fetchImpl(feedUrl, { signal: controller.signal, headers: { 'accept': 'application/json' } });
    } catch (err) {
      clearTimeout(timer);
      const e = new Error('network error contacting authorized feed: ' + err.message);
      e.code = 'NETWORK';
      throw e;
    }
    clearTimeout(timer);
    if (resp.status === 429) { const e = new Error('feed rate limited; backing off'); e.code = 'RATE_LIMIT'; throw e; }
    if (resp.status === 401 || resp.status === 403) { const e = new Error('feed rejected credentials'); e.code = 'AUTH'; throw e; }
    if (!resp.ok) { const e = new Error('feed returned status ' + resp.status); e.code = 'NETWORK'; throw e; }
    let body;
    try { body = await resp.json(); } catch (err) { const e = new Error('feed response was not JSON'); e.code = 'PARSE'; throw e; }
    const list = Array.isArray(body) ? body : (body.rounds || body.results || body.data || []);
    const rounds = list.map((r) => ({
      round_identifier: r.round_id != null ? r.round_id : r.round_identifier,
      multiplier: r.multiplier != null ? r.multiplier : r.crash_point,
      round_start_at: r.round_start_at != null ? r.round_start_at : r.start_time,
      round_end_at: r.round_end_at != null ? r.round_end_at : r.end_time,
      _payload: r
    }));
    return { rounds, meta: { verification: 'unverified', notes: 'authorized feed' } };
  }
}

module.exports = { AdapterBase };
