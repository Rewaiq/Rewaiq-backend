// Durable retry queue for Resend work, stored in integration_outbox.
// A job is written in the same transaction as the event that caused it, so it cannot be lost,
// and dedupe_key is unique so it cannot be queued twice.
const pool = require('../config/db');

const MAX_ATTEMPTS = () => Number(process.env.OUTBOX_MAX_ATTEMPTS) || 8;
const STALE_LOCK_MINUTES = 5;

const backoffMs = (attempts) => {
  const base = Math.min(30000 * 2 ** (attempts - 1), 60 * 60 * 1000);
  return base + Math.floor(Math.random() * 5000);
};

const nextUtcMidnightPlus = (minutes = 5) => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, minutes));
};

const enqueue = async (db, { kind, userId = null, dedupeKey, payload = {}, runAt = null }) => {
  const r = await db.query(
    `INSERT INTO integration_outbox (kind, user_id, dedupe_key, payload, next_attempt_at)
     VALUES ($1, $2, $3, $4, COALESCE($5, NOW()))
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING id`,
    [kind, userId, dedupeKey, JSON.stringify(payload), runAt]
  );
  return r.rows[0]?.id || null;
};

// For use inside someone else's transaction: a failure here (for example the migration has not
// been run yet) rolls back only this step and never the caller's work.
const enqueueSafely = async (client, job) => {
  try {
    await client.query('SAVEPOINT outbox_enqueue');
    const id = await enqueue(client, job);
    await client.query('RELEASE SAVEPOINT outbox_enqueue');
    return id;
  } catch (err) {
    console.error(`Outbox enqueue failed (${job.kind}):`, err.message);
    try { await client.query('ROLLBACK TO SAVEPOINT outbox_enqueue'); } catch { /* connection gone */ }
    return null;
  }
};

const claimDue = async (limit = 10) => {
  const r = await pool.query(
    `UPDATE integration_outbox SET status = 'processing', locked_at = NOW(), attempts = attempts + 1
     WHERE id IN (
       SELECT id FROM integration_outbox
       WHERE (status = 'pending' AND next_attempt_at <= NOW())
          OR (status = 'processing' AND locked_at < NOW() - INTERVAL '${STALE_LOCK_MINUTES} minutes')
       ORDER BY next_attempt_at, id LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING *`,
    [limit]
  );
  return r.rows;
};

const complete = (id, result = {}) => pool.query(
  `UPDATE integration_outbox SET status = 'done', completed_at = NOW(), locked_at = NULL, last_error = NULL, result = $2 WHERE id = $1`,
  [id, JSON.stringify(result)]
);

// Not an error and not a failed attempt: wait until runAt without using up an attempt.
const defer = (job, runAt, reason) => pool.query(
  `UPDATE integration_outbox SET status = 'pending', attempts = GREATEST(attempts - 1, 0), locked_at = NULL,
     next_attempt_at = $2, last_error = $3 WHERE id = $1`,
  [job.id, runAt, reason]
);

const fail = async (job, err) => {
  const permanent = err && err.retryable === false;
  const dead = permanent || job.attempts >= MAX_ATTEMPTS();
  const wait = Math.max(backoffMs(job.attempts), err?.retryAfterMs || 0);
  await pool.query(
    `UPDATE integration_outbox SET status = $2::text, locked_at = NULL, last_error = $3,
       next_attempt_at = CASE WHEN $2::text = 'dead' THEN next_attempt_at ELSE NOW() + ($4 || ' milliseconds')::interval END
     WHERE id = $1`,
    [job.id, dead ? 'dead' : 'pending', String(err?.message || err).slice(0, 1000), String(wait)]
  );
  return dead ? 'dead' : 'retry';
};

const stats = async () => {
  const counts = await pool.query(`SELECT kind, status, COUNT(*)::int AS n FROM integration_outbox GROUP BY kind, status ORDER BY kind, status`);
  const problems = await pool.query(
    `SELECT id, kind, user_id, status, attempts, next_attempt_at, last_error, created_at
     FROM integration_outbox WHERE status = 'dead' OR (status = 'pending' AND last_error IS NOT NULL)
     ORDER BY id DESC LIMIT 50`
  );
  return { counts: counts.rows, problems: problems.rows };
};

const retryDead = async (id = null) => {
  const r = await pool.query(
    `UPDATE integration_outbox SET status = 'pending', attempts = 0, next_attempt_at = NOW(), locked_at = NULL
     WHERE status = 'dead' AND ($1::bigint IS NULL OR id = $1) RETURNING id`,
    [id]
  );
  return r.rows.length;
};

module.exports = { enqueue, enqueueSafely, claimDue, complete, defer, fail, stats, retryDead, nextUtcMidnightPlus, MAX_ATTEMPTS };
