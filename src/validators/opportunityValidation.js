const CATEGORIES = ['scholarship', 'grant', 'internship', 'job', 'competition', 'fellowship', 'training', 'freelance', 'creator', 'research'];
const WORK_MODES = ['remote', 'hybrid', 'on_site'];
const COMPENSATION_TYPES = ['paid', 'unpaid', 'funded', 'non_monetary'];
const VISIBILITIES = ['public', 'registered'];
const REPORT_REASONS = ['suspicious', 'inaccurate', 'expired', 'scam', 'other'];
const REPORT_STATUSES = ['open', 'reviewing', 'resolved', 'dismissed'];
const STATUSES = ['draft', 'pending_review', 'published', 'expired', 'rejected', 'archived'];

// strip control characters, trim
const clean = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim() : v);

function checkUrl(value, { httpsOnly = false } = {}) {
  let u;
  try { u = new URL(value); } catch { return null; }
  if (httpsOnly ? u.protocol !== 'https:' : !['http:', 'https:'].includes(u.protocol)) return null;
  if (u.username || u.password) return null; // no credentials embedded in links
  return u.toString();
}

const isRealDate = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

// Field spec: [key, maxLength, required]
const TEXT_FIELDS = [
  ['title', 200, true], ['organisation', 200, true], ['description', 10000, true],
  ['eligibility', 5000, false], ['location', 200, false], ['benefits', 3000, false],
  ['compensation_details', 1000, false],
];

/**
 * Validates an opportunity payload. partial=true for edits: only present keys are checked and returned.
 * Returns { errors: string[], data: object } where data only holds whitelisted, cleaned fields.
 */
function validateOpportunity(body = {}, { partial = false } = {}) {
  const errors = [];
  const data = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);

  for (const [key, max, required] of TEXT_FIELDS) {
    if (!has(key)) { if (required && !partial) errors.push(`${key} is required`); continue; }
    const v = clean(body[key]);
    if (v === null || v === undefined || v === '') {
      if (required) errors.push(`${key} is required`); else data[key] = null;
      continue;
    }
    if (typeof v !== 'string') { errors.push(`${key} must be text`); continue; }
    if (v.length > max) { errors.push(`${key} must be at most ${max} characters`); continue; }
    data[key] = v;
  }

  const enums = [
    ['category', CATEGORIES, true], ['compensation_type', COMPENSATION_TYPES, false],
    ['visibility', VISIBILITIES, false], ['work_mode', WORK_MODES, false],
  ];
  for (const [key, allowed, required] of enums) {
    if (!has(key)) { if (required && !partial) errors.push(`${key} is required`); continue; }
    const v = body[key];
    if ((v === null || v === '') && !required) { if (key === 'work_mode') data[key] = null; continue; }
    if (!allowed.includes(v)) errors.push(`${key} must be one of: ${allowed.join(', ')}`);
    else data[key] = v;
  }

  if (has('application_url')) {
    const raw = clean(body.application_url);
    const url = typeof raw === 'string' && raw.length <= 1000 ? checkUrl(raw) : null;
    if (!url) errors.push('application_url must be a valid http or https link (max 1000 characters)');
    else data.application_url = url;
  } else if (!partial) errors.push('application_url is required');

  if (has('image_url')) {
    const raw = clean(body.image_url);
    if (raw === null || raw === '') data.image_url = null;
    else {
      const url = typeof raw === 'string' && raw.length <= 500 ? checkUrl(raw, { httpsOnly: true }) : null;
      if (!url) errors.push('image_url must be a valid https link (max 500 characters)');
      else data.image_url = url;
    }
  }

  if (has('deadline')) {
    const raw = clean(body.deadline);
    if (raw === null || raw === '') data.deadline = null;
    else if (typeof raw !== 'string' || !isRealDate(raw)) errors.push('deadline must be a real date in YYYY-MM-DD format');
    else data.deadline = raw;
  }

  if (has('contact_email')) {
    const raw = clean(body.contact_email);
    if (raw === null || raw === '') data.contact_email = null;
    else if (typeof raw !== 'string' || raw.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) errors.push('contact_email must be a valid email address');
    else data.contact_email = raw;
  }
  if (has('contact_phone')) {
    const raw = clean(body.contact_phone);
    if (raw === null || raw === '') data.contact_phone = null;
    else if (typeof raw !== 'string' || raw.length > 50 || !/^[0-9+()\-\s.]{5,50}$/.test(raw)) errors.push('contact_phone must be a valid phone number');
    else data.contact_phone = raw;
  }

  return { errors, data };
}

function validateReport(body = {}) {
  const errors = [];
  const reason = body.reason;
  if (!REPORT_REASONS.includes(reason)) errors.push(`reason must be one of: ${REPORT_REASONS.join(', ')}`);
  let details = clean(body.details);
  if (details === undefined || details === '') details = null;
  if (details !== null && (typeof details !== 'string' || details.length > 1000)) errors.push('details must be text of at most 1000 characters');
  return { errors, data: { reason, details } };
}

module.exports = {
  CATEGORIES, WORK_MODES, COMPENSATION_TYPES, VISIBILITIES, REPORT_REASONS, REPORT_STATUSES, STATUSES,
  validateOpportunity, validateReport, clean, isRealDate,
};
