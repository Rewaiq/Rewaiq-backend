// Emails the team when a new verified account appears.
// Recipients come from REGISTRATION_NOTIFY_EMAILS (never hard coded in this public repo).
// Protects the shared Resend quota: OTP and other transactional email are never queued or budgeted here,
// and alerts stop once ADMIN_NOTIFY_DAILY_BUDGET recipient emails were sent today.
const pool = require('../config/db');
const resend = require('../config/resendClient');
const { escapeHtml } = require('../utils/escapeHtml');
const { nextUtcMidnightPlus } = require('./outbox');

const FROM = 'Rewaiq <info@updates.rewaiq.com.ng>';
const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

const recipients = () => [...new Set(
  String(process.env.REGISTRATION_NOTIFY_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => EMAIL_RE.test(s))
)];
const dailyBudget = () => {
  const n = Number(process.env.ADMIN_NOTIFY_DAILY_BUDGET);
  return Number.isFinite(n) && n >= 0 ? n : 30;
};

const sentToday = async () => {
  const r = await pool.query(
    `SELECT COALESCE(SUM((result->>'cost')::int), 0)::int AS n FROM integration_outbox
     WHERE kind = 'admin_notify' AND status = 'done' AND completed_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`
  );
  return r.rows[0].n;
};

// created_at is stored as UTC without a zone; the query formats it explicitly as UTC so the server timezone never matters.
const fmtTime = (d) => {
  const date = new Date(d);
  const lagos = date.toLocaleString('en-GB', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'medium' });
  return `${date.toISOString()} UTC (${lagos} Lagos)`;
};

const row = (k, v) => `<tr><td style="padding:6px 12px;color:#555;">${escapeHtml(k)}</td><td style="padding:6px 12px;font-weight:600;">${escapeHtml(v)}</td></tr>`;

const singleHtml = (u) => `<div style="font-family:Arial,sans-serif;font-size:14px;"><h3>New Rewaiq account</h3><table>${
  row('Name', u.full_name) + row('Email', u.email) + row('Account ID', u.id) + row('Registered', fmtTime(u.created_at))}</table></div>`;

const digestHtml = (users) => `<div style="font-family:Arial,sans-serif;font-size:14px;"><h3>${users.length} new Rewaiq accounts</h3><table>${
  users.map((u) => `<tr><td style="padding:4px 10px;">${escapeHtml(u.id)}</td><td style="padding:4px 10px;">${escapeHtml(u.full_name)}</td><td style="padding:4px 10px;">${escapeHtml(u.email)}</td><td style="padding:4px 10px;">${escapeHtml(fmtTime(u.created_at))}</td></tr>`).join('')}</table></div>`;

const loadUsers = async (ids) => {
  const r = await pool.query(`SELECT id, full_name, email, to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at FROM users WHERE id = ANY($1::int[])`, [ids]);
  return new Map(r.rows.map((u) => [u.id, u]));
};

const send = (to, subject, html) => resend.sendEmail({ from: FROM, to, subject: subject.replace(/[\r\n]+/g, ' '), html });

// Processes a batch of claimed admin_notify jobs. Returns [{job, result|defer|error}].
const processAdminNotifyBatch = async (jobs) => {
  const to = recipients();
  const out = [];
  if (!process.env.RESEND_API_KEY || !to.length) {
    const reason = 'RESEND_API_KEY or REGISTRATION_NOTIFY_EMAILS not configured';
    return jobs.map((job) => ({ job, defer: new Date(Date.now() + 15 * 60 * 1000), reason }));
  }
  const budget = dailyBudget();
  const remaining = budget - (await sentToday());
  const cost = to.length;
  if (remaining < cost) {
    return jobs.map((job) => ({ job, defer: nextUtcMidnightPlus(5), reason: 'daily admin alert budget used up' }));
  }
  const users = await loadUsers(jobs.map((j) => j.user_id));
  const live = [];
  for (const job of jobs) {
    if (users.has(job.user_id)) live.push(job);
    else out.push({ job, result: { skipped: 'no_user', cost: 0 } });
  }

  const handle = async (fn) => {
    try { return await fn(); } catch (err) {
      if (err.quota) return { defer: nextUtcMidnightPlus(5), reason: `resend ${err.quota} quota exceeded` };
      return { error: err };
    }
  };

  if (live.length * cost <= remaining) {
    for (const job of live) {
      const u = users.get(job.user_id);
      const r = await handle(() => send(to, `New Rewaiq account: ${u.full_name}`, singleHtml(u)));
      out.push(r.defer || r.error ? { job, ...r } : { job, result: { mode: 'single', cost } });
    }
  } else {
    // Backlog is bigger than the budget: one digest email instead of many.
    const list = live.map((j) => users.get(j.user_id));
    const r = await handle(() => send(to, `${list.length} new Rewaiq accounts`, digestHtml(list)));
    live.forEach((job, i) => out.push(r.defer || r.error ? { job, ...r } : { job, result: { mode: 'digest', cost: i === 0 ? cost : 0 } }));
  }
  return out;
};

module.exports = { processAdminNotifyBatch, recipients };
