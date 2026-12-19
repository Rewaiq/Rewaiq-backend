// Marketing consent. The database is the record: users.marketing_opt_in plus an event log.
const pool = require('../config/db');
const { enqueue } = require('./outbox');

// source: signup | profile | resend_webhook
// push: queue a Resend update so the contact's subscription follows the user's choice.
const setMarketingConsent = async (userId, optIn, source, { push = true } = {}) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const upd = await client.query(
      `UPDATE users SET marketing_opt_in = $2, marketing_opt_in_updated_at = NOW()
       WHERE id = $1 AND marketing_opt_in IS DISTINCT FROM $2 RETURNING id`,
      [userId, optIn]
    );
    if (!upd.rows.length) {
      await client.query('ROLLBACK');
      return { changed: false };
    }
    const ev = await client.query(
      `INSERT INTO marketing_consent_events (user_id, event, source) VALUES ($1, $2, $3) RETURNING id`,
      [userId, optIn ? 'opt_in' : 'opt_out', source]
    );
    if (push) {
      await enqueue(client, {
        kind: 'contact_sync', userId, dedupeKey: `consent_sync:${userId}:${ev.rows[0].id}`,
        payload: { apply_consent: true, source }
      });
    }
    await client.query('COMMIT');
    return { changed: true };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
};

module.exports = { setMarketingConsent };
