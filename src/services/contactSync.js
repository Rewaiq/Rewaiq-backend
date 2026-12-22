// Keeps one Resend contact per verified Rewaiq user, in the "Rewaiq Users" segment.
// Consent policy. Rewaiq's own record (users.marketing_opt_in) decides, and only an explicit signup tick or a later
// profile opt in ever sets it. An earlier waitlist subscription is NOT consent for Rewaiq marketing.
//  - No consent: the contact is always written as unsubscribed (new or existing). This only ever moves toward unsubscribed.
//  - Consent: `unsubscribed: false` is written only at creation, for the activation job of a ticked signup, or after an
//    explicit consent change. Ordinary data syncs never write it, so nobody is resubscribed by a routine update.
//  - Anyone in email_unsubscribes stays unsubscribed unless they later opt in from their profile.
// Note: a Resend unsubscribe applies to the whole contact, so a non consenting waitlist contact stops receiving General
// broadcasts too until they opt in.
const pool = require('../config/db');
const { setMarketingConsent } = require('./consent');
const resend = require('../config/resendClient');
const { ResendError } = resend;

const isNotFound = (e) => e instanceof ResendError && e.status === 404;
const looksDuplicate = (e) =>
  e instanceof ResendError &&
  (e.status === 409 || ((e.status === 400 || e.status === 422) && /already|exist|duplicate/i.test(e.message)));

const splitName = (full) => {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  return { first_name: parts[0] || '', last_name: parts.slice(1).join(' ') };
};

const buildProperties = (user, source) => ({
  full_name: String(user.full_name || ''),
  rewaiq_user_id: String(user.id),
  role: String(user.role || 'user'),
  registered_at: user.created_at_iso,
  marketing_consent: user.marketing_opt_in ? 'true' : 'false',
  signup_source: String(source || 'email')
});

const loadUser = async (id) => {
  try {
    const r = await pool.query(
      `SELECT id, full_name, email, role, to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at_iso, is_email_verified, marketing_opt_in FROM users WHERE id = $1`, [id]
    );
    return r.rows[0] || null;
  } catch (err) {
    // Migration not run yet: fall back so the sync still works, with consent treated as false.
    if (err.code !== '42703') throw err;
    const r = await pool.query(
      `SELECT id, full_name, email, role, to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at_iso, is_email_verified FROM users WHERE id = $1`, [id]
    );
    return r.rows[0] ? { ...r.rows[0], marketing_opt_in: false } : null;
  }
};

// The existing waitlist unsubscribe page (GET /api/email/unsubscribe) records opt outs in email_unsubscribes.
// Those people must stay unsubscribed. A missing table or column just means there is nothing to honour.
const waitlistUnsubscribed = async (email) => {
  try {
    const r = await pool.query('SELECT 1 FROM email_unsubscribes WHERE LOWER(email) = $1 LIMIT 1', [email]);
    return r.rows.length > 0;
  } catch (err) {
    if (err.code === '42P01' || err.code === '42703') return false;
    throw err;
  }
};

// Where the user's latest opt in came from. Only a deliberate choice in the profile counts as renewed consent
// after a waitlist unsubscribe; a signup tick does not, because we cannot tell which came first.
const latestOptInSource = async (userId) => {
  try {
    const r = await pool.query('SELECT event, source FROM marketing_consent_events WHERE user_id = $1 ORDER BY id DESC LIMIT 1', [userId]);
    return r.rows[0] && r.rows[0].event === 'opt_in' ? r.rows[0].source : null;
  } catch (err) {
    if (err.code === '42P01') return null;
    throw err;
  }
};

// Returns { outcome } or { defer: Date, reason }. Throws ResendError for the outbox to classify.
const processContactSync = async (job) => {
  const segmentId = process.env.RESEND_USERS_SEGMENT_ID;
  if (!process.env.RESEND_API_KEY || !segmentId) {
    return { defer: new Date(Date.now() + 15 * 60 * 1000), reason: 'RESEND_API_KEY or RESEND_USERS_SEGMENT_ID not configured' };
  }
  const user = await loadUser(job.user_id);
  if (!user) return { outcome: 'skipped_no_user' };
  if (!user.is_email_verified) return { outcome: 'skipped_unverified' };

  const email = String(user.email).trim().toLowerCase();
  // A waitlist unsubscribe always wins unless the user later opted in again from their profile.
  let forceUnsubscribed = false;
  if (await waitlistUnsubscribed(email)) {
    const renewed = user.marketing_opt_in === true && (await latestOptInSource(user.id)) === 'profile';
    if (!renewed) {
      forceUnsubscribed = true;
      if (user.marketing_opt_in === true) {
        await setMarketingConsent(user.id, false, 'waitlist_unsubscribe', { push: false });
        user.marketing_opt_in = false;
      }
    }
  }
  // Subscription state is written only for an explicit consent change, or for the activation job of
  // someone who ticked the signup box (that tick is renewed consent, even for an older unsubscribed contact).
  // An unticked signup never writes it, so an old unsubscribe is never undone by registering.
  const ticked = String(job.dedupe_key || '').endsWith(':activation') && user.marketing_opt_in === true;
  const applyConsent = forceUnsubscribed || job.payload?.apply_consent === true || ticked;
  const properties = buildProperties(user, job.payload?.source);
  const names = splitName(user.full_name);
  const patchBody = { ...names, properties, ...(applyConsent || !user.marketing_opt_in ? { unsubscribed: !user.marketing_opt_in } : {}) };

  let outcome = 'updated';
  try {
    await resend.updateContact(email, patchBody);
  } catch (err) {
    if (!isNotFound(err)) throw err;
    try {
      await resend.createContact({
        email, ...names, properties,
        unsubscribed: !user.marketing_opt_in,
        segments: [{ id: segmentId }]
      });
      return { outcome: 'created' };
    } catch (createErr) {
      if (!looksDuplicate(createErr)) throw createErr;
      // Lost a race with another creator: the contact exists now, so update it.
      await resend.updateContact(email, patchBody);
      outcome = 'updated_after_race';
    }
  }

  try {
    await resend.addContactToSegment(email, segmentId);
  } catch (err) {
    const already = err instanceof ResendError && (err.status === 409 || /already|exist/i.test(err.message));
    if (!already) throw err;
  }
  return { outcome };
};

module.exports = { processContactSync, buildProperties, splitName };
