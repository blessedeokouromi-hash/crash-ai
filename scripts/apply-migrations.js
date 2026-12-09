#!/usr/bin/env node
/*
 * Crash AI migration runner. Applies every SQL file in db/migrations in
 * filename order. Every migration is idempotent, so re-running is safe and
 * existing records are always preserved.
 */
const fs = require('fs');
const path = require('path');
const { q, pool } = require('../collector/lib/db');

(async () => {
  const dir = path.join(__dirname, '..', 'db', 'migrations');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    process.stdout.write(`applying ${f} ... `);
    try {
      await q(sql);
      console.log('ok');
    } catch (err) {
      console.log('FAILED: ' + err.message);
      throw err;
    }
  }
  await pool.end();
  console.log('migrations complete');
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
