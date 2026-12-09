// One-off: open the poll-interval gate so the next collector run collects the
// GameData365 integration immediately (history backfill). Reset by close script.
const { q, pool } = require('../collector/lib/db');
(async () => {
  const r = await q(`UPDATE integrations SET poll_interval_minutes = 5 WHERE adapter = 'gamedata365' RETURNING id, poll_interval_minutes`);
  console.log('gate opened:', JSON.stringify(r.rows));
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
