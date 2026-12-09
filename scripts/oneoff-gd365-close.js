// One-off: restore the 180-minute cadence for the GameData365 integration.
const { q, pool } = require('../collector/lib/db');
(async () => {
  const r = await q(`UPDATE integrations SET poll_interval_minutes = 180 WHERE adapter = 'gamedata365' RETURNING id, poll_interval_minutes`);
  console.log('gate closed (180 min restored):', JSON.stringify(r.rows));
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
