// Keeps one Resend contact per verified Rewaiq user, in the "Rewaiq Users" segment.
// Subscription state (`unsubscribed`) is written only when the contact is first created or when
// the user explicitly changed consent (job.payload.apply_consent). Ordinary data syncs never touch it,
// so an unsubscribed person is never re-subscribed and existing General or waitlist contacts keep their state.
const pool = require('../config/db');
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
  registered_at: new Date(user.created_at).toISOString(),
  marketing_consent: user.marketing_opt_in ? 'true' : 'false',
  signup_source: String(source || 'email')
});

const loadUser = async (id) => {
  try {
    const r = await pool.query(
      `SELECT id, full_name, email, role, created_at, is_email_verified, marketing_opt_in FROM users WHERE id = $1`, [id]
    );
    return r.rows[0] || null;
  } catch (err) {
    // Migration not run yet: fall back so the sync still works, with consent treated as false.
    if (err.code !== '42703') throw err;
    const r = await pool.query(
      `SELECT id, full_name, email, role, created_at, is_email_verified FROM users WHERE id = $1`, [id]
    );
    return r.rows[0] ? { ...r.rows[0], marketing_opt_in: false } : null;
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
  // Subscription state is written only for an explicit consent change, or for the activation job of
  // someone who ticked the signup box (that tick is renewed consent, even for an older unsubscribed contact).
  // An unticked signup never writes it, so an old unsubscribe is never undone by registering.
  const ticked = String(job.dedupe_key || '').endsWith(':activation') && user.marketing_opt_in === true;
  const applyConsent = job.payload?.apply_consent === true || ticked;
  const properties = buildProperties(user, job.payload?.source);
  const names = splitName(user.full_name);
  const patchBody = { ...names, properties, ...(applyConsent ? { unsubscribed: !user.marketing_opt_in } : {}) };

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
