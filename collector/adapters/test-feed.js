// Crash AI Test Feed — a clearly labelled DEMO adapter.
// It generates deterministic, realistic-looking completed rounds so the whole
// pipeline (collection, dedupe, validation, analytics, dashboard) can run and
// be verified end to end without any real bookmaker connection.
// Every round it produces is marked verification = 'demo' and the integration
// status stays 'demo_data'. It never masquerades as SportyBet/1xBet/Bet9ja data.
const { AdapterBase } = require('./base');

// deterministic hash so a round id always maps to the same multiplier
function hash32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0);
}

function demoMultiplier(roundKey) {
  const h = hash32('demo:' + roundKey);
  const u = (h % 10000) / 10000; // 0..1
  // heavy-tailed distribution: mostly 1.0-2.0, occasional 10x+
  if (u < 0.55) return 1 + u * 1.8;          // 1.00 - ~2.0
  if (u < 0.85) return 2 + (u - 0.55) * 16;  // 2 - 6.8
  if (u < 0.97) return 7 + (u - 0.85) * 50;  // 7 - 13
  return 14 + (u - 0.97) * 600;              // 14 - 60+
}

class TestFeedAdapter extends AdapterBase {
  constructor() {
    super({ id: 'test_feed', verification: 'demo' });
  }

  async collect(integration) {
    // One completed round per minute. Catch up every missing minute since the
    // last successful sync so a restart or outage loses nothing.
    const nowSec = Math.floor(Date.now() / 1000);
    const lastSuccess = integration.last_success_at ? new Date(integration.last_success_at).getTime() : null;
    const startSec = lastSuccess
      ? Math.max(Math.floor(new Date(lastSuccess).getTime() / 1000) + 60, nowSec - 6 * 3600)
      : nowSec - 120; // first run: last two completed minutes
    const rounds = [];
    for (let t = Math.floor(startSec / 60) * 60; t <= nowSec - 60; t += 60) {
      const endTs = t + (hash32('e:' + t) % 15) + 3; // completes 3-17s into the minute
      if (endTs > nowSec) continue;
      rounds.push({
        round_identifier: 'demo-' + t,
        multiplier: Math.floor(demoMultiplier(String(t)) * 100) / 100,
        round_start_at: new Date(t * 1000),
        round_end_at: new Date(endTs * 1000),
        _payload: { source: 'crash-ai-test-feed', demo: true, minute_epoch: t }
      });
    }
    return { rounds, meta: { verification: 'demo', notes: 'labelled demo feed' } };
  }
}

module.exports = { TestFeedAdapter, demoMultiplier, hash32 };
