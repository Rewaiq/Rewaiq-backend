// Mirrors a waitlist unsubscribe (email_unsubscribes) into Resend.
// It only ever sends { unsubscribed: true }. It never creates a contact and never resubscribes anyone.
const resend = require('../config/resendClient');
const { ResendError } = resend;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const processResendUnsubscribe = async (job) => {
  if (!process.env.RESEND_API_KEY) {
    return { defer: new Date(Date.now() + 15 * 60 * 1000), reason: 'RESEND_API_KEY not configured' };
  }
  const email = String(job.payload?.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) {
    return { error: Object.assign(new Error('job has no valid email'), { retryable: false }) };
  }
  try {
    await resend.updateContact(email, { unsubscribed: true });
    return { outcome: 'unsubscribed' };
  } catch (err) {
    // No such contact in Resend: nobody to unsubscribe there, and we must not create one.
    if (err instanceof ResendError && err.status === 404) return { outcome: 'no_contact' };
    throw err;
  }
};

module.exports = { processResendUnsubscribe };
