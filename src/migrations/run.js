// Minimal migration runner for the Opportunities Hub (and future numbered migrations).
//   node src/migrations/run.js status
//   node src/migrations/run.js up            [--confirm-remote]
//   node src/migrations/run.js down <version> [--confirm-remote]
// Files: NNN_name.up.sql / NNN_name.down.sql. Each runs in one transaction.
// Safety: refuses a non-local DATABASE_URL unless --confirm-remote is passed.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const args = process.argv.slice(2);
const cmd = args[0] || 'status';
const confirmRemote = args.includes('--confirm-remote');
const url = process.env.DATABASE_URL;

async function main() {
  if (!url) throw new Error('DATABASE_URL is not set');
  const host = new URL(url).hostname;
  const isLocal = ['localhost', '127.0.0.1', '::1'].includes(host);
  if (!isLocal && !confirmRemote) {
    throw new Error(`Refusing to run against non local host "${host}" without --confirm-remote`);
  }
  const pool = new Pool({ connectionString: url, ssl: isLocal ? false : { rejectUnauthorized: false } });
  const dir = __dirname;
  const versions = [...new Set(fs.readdirSync(dir)
    .map(f => f.match(/^(\d{3}_[a-z0-9_]+)\.up\.sql$/)).filter(Boolean).map(m => m[1]))].sort();
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(100) PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    const applied = new Set((await pool.query('SELECT version FROM schema_migrations')).rows.map(r => r.version));

    if (cmd === 'status') {
      versions.forEach(v => console.log(`${applied.has(v) ? 'applied ' : 'pending '} ${v}`));
    } else if (cmd === 'up') {
      for (const v of versions.filter(v => !applied.has(v))) {
        await runIn(pool, fs.readFileSync(path.join(dir, `${v}.up.sql`), 'utf8'),
          'INSERT INTO schema_migrations (version) VALUES ($1)', [v]);
        console.log('applied', v);
      }
    } else if (cmd === 'down') {
      const v = args[1];
      if (!v || !versions.includes(v)) throw new Error('Usage: down <version>, one of: ' + versions.join(', '));
      if (!applied.has(v)) throw new Error(`${v} is not applied`);
      await runIn(pool, fs.readFileSync(path.join(dir, `${v}.down.sql`), 'utf8'),
        'DELETE FROM schema_migrations WHERE version = $1', [v]);
      console.log('rolled back', v);
    } else {
      throw new Error('Unknown command ' + cmd);
    }
  } finally {
    await pool.end();
  }
}

async function runIn(pool, sql, bookkeeping, params) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(sql);
    await c.query(bookkeeping, params);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

main().catch(e => { console.error('Migration error:', e.message); process.exit(1); });
