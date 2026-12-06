const pool = require('../config/db');
const {
  CATEGORIES, WORK_MODES, COMPENSATION_TYPES, VISIBILITIES, REPORT_STATUSES, STATUSES,
  validateOpportunity, validateReport, clean,
} = require('../validators/opportunityValidation');

// No wallet, coin, transaction or reward logic belongs in this file.

const TODAY = `(NOW() AT TIME ZONE 'Africa/Lagos')::date`;
const IS_EXPIRED = `(o.status = 'expired' OR (o.deadline IS NOT NULL AND o.deadline < ${TODAY}))`;

// Explicit column lists: internal fields (verification notes, who verified, rejection reason,
// created_by, package_ref) are never selected for public responses.
const CARD_COLS = `o.id, o.title, o.organisation, o.category, o.location, o.work_mode, o.compensation_type,
  to_char(o.deadline, 'YYYY-MM-DD') AS deadline, o.image_url, o.visibility, o.status, o.published_at,
  o.is_verified, o.verified_at, o.is_sponsored, o.sponsor_name,
  ${IS_EXPIRED} AS is_expired,
  CASE WHEN o.deadline IS NULL THEN NULL ELSE (o.deadline - ${TODAY}) END AS days_left`;
const DETAIL_COLS = `${CARD_COLS}, o.description, o.eligibility, o.benefits, o.compensation_details,
  o.application_url, o.contact_email, o.contact_phone`;

const serverError = (res, err, ctx) => {
  console.error(`Opportunities ${ctx}:`, err.message);
  res.status(500).json({ message: 'Something went wrong. Please try again.' });
};

const escapeLike = (s) => s.replace(/[\\%_]/g, '\\$&');
const intParam = (v, def, min, max) => {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return def;
  return Math.min(Math.max(n, min), max);
};

// Hide application details from anonymous visitors on registered-only listings.
const shape = (row, isAuthed) => {
  const restricted = row.visibility === 'registered';
  const locked = restricted && !isAuthed;
  const out = { ...row, requires_registration: restricted, locked };
  if (locked) {
    delete out.application_url;
    delete out.contact_email;
    delete out.contact_phone;
  }
  return out;
};

const noStore = (res) => res.set('Cache-Control', 'private, no-store');

// ---------------------------------------------------------------- PUBLIC

const listOpportunities = async (req, res) => {
  try {
    noStore(res);
    const userId = req.user?.id || null;
    const params = [];
    const where = [];
    const includeExpired = req.query.include_expired === 'true';
    where.push(includeExpired ? `o.status IN ('published','expired')` : `o.status = 'published' AND NOT ${IS_EXPIRED}`);

    const { category, compensation_type, work_mode, visibility } = req.query;
    if (category) {
      if (!CATEGORIES.includes(category)) return res.status(400).json({ message: 'Invalid category' });
      params.push(category); where.push(`o.category = $${params.length}`);
    }
    if (compensation_type) {
      if (!COMPENSATION_TYPES.includes(compensation_type)) return res.status(400).json({ message: 'Invalid compensation_type' });
      params.push(compensation_type); where.push(`o.compensation_type = $${params.length}`);
    }
    if (work_mode) {
      if (!WORK_MODES.includes(work_mode)) return res.status(400).json({ message: 'Invalid work_mode' });
      params.push(work_mode); where.push(`o.work_mode = $${params.length}`);
    }
    if (visibility) {
      if (!VISIBILITIES.includes(visibility)) return res.status(400).json({ message: 'Invalid visibility' });
      params.push(visibility); where.push(`o.visibility = $${params.length}`);
    }
    if (typeof req.query.q === 'string' && req.query.q.trim()) {
      params.push(`%${escapeLike(req.query.q.trim().slice(0, 100))}%`);
      where.push(`(o.title ILIKE $${params.length} OR o.organisation ILIKE $${params.length})`);
    }

    const page = intParam(req.query.page, 1, 1, 10000);
    const limit = intParam(req.query.limit, 20, 1, 50);
    const whereSql = where.join(' AND ');

    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM opportunities o WHERE ${whereSql}`, params);

    params.push(userId);
    const savedExpr = userId
      ? `EXISTS (SELECT 1 FROM opportunity_saves s WHERE s.opportunity_id = o.id AND s.user_id = $${params.length})`
      : `FALSE`;
    if (!userId) params.pop();
    params.push(limit, (page - 1) * limit);
    const rows = await pool.query(
      `SELECT ${CARD_COLS}, LEFT(o.description, 220) AS summary, ${savedExpr} AS saved
         FROM opportunities o WHERE ${whereSql}
        ORDER BY o.published_at DESC, o.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    res.json({
      opportunities: rows.rows.map(r => shape(r, !!userId)),
      pagination: { page, limit, total: total.rows[0].n },
    });
  } catch (err) { serverError(res, err, 'list'); }
};

const getOpportunity = async (req, res) => {
  try {
    noStore(res);
    const userId = req.user?.id || null;
    const params = [req.params.id];
    let savedExpr = 'FALSE';
    if (userId) {
      params.push(userId);
      savedExpr = `EXISTS (SELECT 1 FROM opportunity_saves s WHERE s.opportunity_id = o.id AND s.user_id = $2)`;
    }
    const r = await pool.query(
      `SELECT ${DETAIL_COLS}, ${savedExpr} AS saved FROM opportunities o
        WHERE o.id = $1 AND o.status IN ('published','expired')`,
      params
    );
    if (!r.rows.length) return res.status(404).json({ message: 'Opportunity not found' });
    res.json({ opportunity: shape(r.rows[0], !!userId) });
  } catch (err) { serverError(res, err, 'get'); }
};

// ---------------------------------------------------------------- SAVES (own bookmarks only)

const saveOpportunity = async (req, res) => {
  try {
    const exists = await pool.query(`SELECT 1 FROM opportunities WHERE id = $1 AND status IN ('published','expired')`, [req.params.id]);
    if (!exists.rows.length) return res.status(404).json({ message: 'Opportunity not found' });
    await pool.query(
      `INSERT INTO opportunity_saves (user_id, opportunity_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [req.user.id, req.params.id]
    );
    res.status(201).json({ message: 'Saved', saved: true });
  } catch (err) { serverError(res, err, 'save'); }
};

const unsaveOpportunity = async (req, res) => {
  try {
    await pool.query(`DELETE FROM opportunity_saves WHERE user_id = $1 AND opportunity_id = $2`, [req.user.id, req.params.id]);
    res.json({ message: 'Removed', saved: false });
  } catch (err) { serverError(res, err, 'unsave'); }
};

const listSaved = async (req, res) => {
  try {
    noStore(res);
    const page = intParam(req.query.page, 1, 1, 10000);
    const limit = intParam(req.query.limit, 20, 1, 50);
    const rows = await pool.query(
      `SELECT ${CARD_COLS}, LEFT(o.description, 220) AS summary, TRUE AS saved
         FROM opportunity_saves s JOIN opportunities o ON o.id = s.opportunity_id
        WHERE s.user_id = $1 AND o.status IN ('published','expired')
        ORDER BY s.created_at DESC LIMIT $2 OFFSET $3`,
      [req.user.id, limit, (page - 1) * limit]
    );
    res.json({ opportunities: rows.rows.map(r => shape(r, true)), pagination: { page, limit } });
  } catch (err) { serverError(res, err, 'saved'); }
};

// ---------------------------------------------------------------- REPORTS

const reportOpportunity = async (req, res) => {
  try {
    const { errors, data } = validateReport(req.body);
    if (errors.length) return res.status(400).json({ message: errors[0], errors });
    const exists = await pool.query(`SELECT 1 FROM opportunities WHERE id = $1 AND status IN ('published','expired')`, [req.params.id]);
    if (!exists.rows.length) return res.status(404).json({ message: 'Opportunity not found' });
    const r = await pool.query(
      `INSERT INTO opportunity_reports (opportunity_id, reporter_id, reason, details)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (opportunity_id, reporter_id) WHERE status = 'open' AND reporter_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [req.params.id, req.user.id, data.reason, data.details]
    );
    if (!r.rows.length) return res.status(409).json({ message: 'You have already reported this listing. Our team will review it.' });
    res.status(201).json({ message: 'Thank you. Your report has been sent to the Rewaiq team for review.' });
  } catch (err) { serverError(res, err, 'report'); }
};

// ---------------------------------------------------------------- ADMIN

const ADMIN_COLS = `o.*, to_char(o.deadline, 'YYYY-MM-DD') AS deadline, ${IS_EXPIRED} AS is_expired`;

const adminList = async (req, res) => {
  try {
    const params = []; const where = ['TRUE'];
    const { status, category, q } = req.query;
    if (status) {
      if (!STATUSES.includes(status)) return res.status(400).json({ message: 'Invalid status' });
      params.push(status); where.push(`o.status = $${params.length}`);
    }
    if (category) {
      if (!CATEGORIES.includes(category)) return res.status(400).json({ message: 'Invalid category' });
      params.push(category); where.push(`o.category = $${params.length}`);
    }
    if (typeof q === 'string' && q.trim()) {
      params.push(`%${escapeLike(q.trim().slice(0, 100))}%`);
      where.push(`(o.title ILIKE $${params.length} OR o.organisation ILIKE $${params.length})`);
    }
    const page = intParam(req.query.page, 1, 1, 10000);
    const limit = intParam(req.query.limit, 50, 1, 100);
    params.push(limit, (page - 1) * limit);
    const rows = await pool.query(
      `SELECT ${CARD_COLS}, o.updated_at,
              (SELECT COUNT(*)::int FROM opportunity_reports r WHERE r.opportunity_id = o.id AND r.status IN ('open','reviewing')) AS open_reports
         FROM opportunities o WHERE ${where.join(' AND ')}
        ORDER BY o.updated_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    res.json({ opportunities: rows.rows, pagination: { page, limit } });
  } catch (err) { serverError(res, err, 'admin list'); }
};

const adminGet = async (req, res) => {
  try {
    const r = await pool.query(`SELECT ${ADMIN_COLS} FROM opportunities o WHERE o.id = $1`, [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ message: 'Opportunity not found' });
    res.json({ opportunity: r.rows[0] });
  } catch (err) { serverError(res, err, 'admin get'); }
};

const adminCreate = async (req, res) => {
  try {
    const { errors, data } = validateOpportunity(req.body, { partial: false });
    if (errors.length) return res.status(400).json({ message: errors[0], errors });
    const cols = Object.keys(data);
    const vals = cols.map(c => data[c]);
    cols.push('created_by'); vals.push(req.user.id);
    const r = await pool.query(
      `INSERT INTO opportunities (${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`,
      vals
    );
    res.status(201).json({ message: 'Draft created', id: r.rows[0].id });
  } catch (err) { serverError(res, err, 'admin create'); }
};

const adminUpdate = async (req, res) => {
  try {
    const { errors, data } = validateOpportunity(req.body, { partial: true });
    if (errors.length) return res.status(400).json({ message: errors[0], errors });
    if (!Object.keys(data).length) return res.status(400).json({ message: 'No valid fields to update' });
    const cur = await pool.query('SELECT organisation, application_url, is_verified FROM opportunities WHERE id = $1', [req.params.id]);
    if (!cur.rows.length) return res.status(404).json({ message: 'Opportunity not found' });

    // Trust: changing who runs it or where to apply invalidates an earlier verification.
    const c = cur.rows[0];
    const sets = Object.keys(data).map((k, i) => `${k} = $${i + 1}`);
    const vals = Object.keys(data).map(k => data[k]);
    let verificationReset = false;
    if (c.is_verified && ((data.organisation && data.organisation !== c.organisation) ||
                          (data.application_url && data.application_url !== c.application_url))) {
      sets.push('is_verified = FALSE', 'verified_by = NULL', 'verified_at = NULL',
        `verification_notes = 'Verification cleared automatically after the organisation or application link was edited.'`);
      verificationReset = true;
    }
    sets.push('updated_at = NOW()');
    vals.push(req.params.id);
    await pool.query(`UPDATE opportunities SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
    res.json({ message: 'Opportunity updated', verification_reset: verificationReset });
  } catch (err) { serverError(res, err, 'admin update'); }
};

// Allowed status transitions. Publishing is only possible through the admin sub router.
const TRANSITIONS = {
  review:    { from: ['draft'],                                          to: 'pending_review' },
  publish:   { from: ['draft', 'pending_review', 'archived', 'expired'], to: 'published' },
  unpublish: { from: ['published', 'expired'],                           to: 'draft' },
  archive:   { from: ['draft', 'pending_review', 'published', 'expired', 'rejected'], to: 'archived' },
  expire:    { from: ['published'],                                      to: 'expired' },
  reject:    { from: ['draft', 'pending_review'],                        to: 'rejected' },
};

const transition = (action) => async (req, res) => {
  const t = TRANSITIONS[action];
  try {
    const cur = await pool.query(
      `SELECT status, deadline < ${TODAY} AS deadline_passed FROM opportunities o WHERE o.id = $1`, [req.params.id]);
    if (!cur.rows.length) return res.status(404).json({ message: 'Opportunity not found' });
    const row = cur.rows[0];
    if (!t.from.includes(row.status)) {
      return res.status(409).json({ message: `Cannot ${action} a listing that is ${row.status}` });
    }
    if (action === 'publish' && row.deadline_passed) {
      return res.status(400).json({ message: 'The application deadline has already passed. Update the deadline before publishing.' });
    }
    let reason = null;
    if (action === 'reject') {
      reason = clean(req.body?.reason);
      if (!reason || typeof reason !== 'string' || reason.length > 1000) {
        return res.status(400).json({ message: 'A rejection reason (max 1000 characters) is required' });
      }
    }
    const publishSql = action === 'publish' ? ', published_at = COALESCE(published_at, NOW()), rejection_reason = NULL' : '';
    const rejectSql = action === 'reject' ? ', rejection_reason = $3' : '';
    const params = [t.to, req.params.id];
    if (action === 'reject') params.push(reason);
    await pool.query(
      `UPDATE opportunities SET status = $1, updated_at = NOW()${publishSql}${rejectSql} WHERE id = $2`, params);
    res.json({ message: `Opportunity ${t.to}`, status: t.to });
  } catch (err) { serverError(res, err, `admin ${action}`); }
};

const adminVerify = async (req, res) => {
  try {
    const verified = req.body?.verified !== false; // default: verify
    const notes = clean(req.body?.notes);
    if (verified && (!notes || typeof notes !== 'string')) {
      return res.status(400).json({ message: 'Verification notes are required: describe what you checked (for example, confirmed on the official site)' });
    }
    if (notes && notes.length > 1000) return res.status(400).json({ message: 'notes must be at most 1000 characters' });
    const r = verified
      ? await pool.query(`UPDATE opportunities SET is_verified = TRUE, verified_by = $1, verified_at = NOW(), verification_notes = $2, updated_at = NOW() WHERE id = $3 RETURNING id`, [req.user.id, notes, req.params.id])
      : await pool.query(`UPDATE opportunities SET is_verified = FALSE, verified_by = NULL, verified_at = NULL, verification_notes = $1, updated_at = NOW() WHERE id = $2 RETURNING id`, [notes || null, req.params.id]);
    if (!r.rows.length) return res.status(404).json({ message: 'Opportunity not found' });
    res.json({ message: verified ? 'Listing marked as verified' : 'Verification removed', is_verified: verified });
  } catch (err) { serverError(res, err, 'admin verify'); }
};

const adminExpireOverdue = async (req, res) => {
  try {
    const r = await pool.query(
      `UPDATE opportunities o SET status = 'expired', updated_at = NOW()
        WHERE o.status = 'published' AND o.deadline IS NOT NULL AND o.deadline < ${TODAY} RETURNING o.id`);
    res.json({ message: `${r.rowCount} listing(s) marked as expired`, count: r.rowCount });
  } catch (err) { serverError(res, err, 'admin expire overdue'); }
};

const adminUploadImage = (req, res) => {
  if (!req.file || !req.file.path) return res.status(400).json({ message: 'No image uploaded' });
  res.status(201).json({ image_url: req.file.path });
};

const adminListReports = async (req, res) => {
  try {
    const params = []; let where = 'TRUE';
    if (req.query.status) {
      if (!REPORT_STATUSES.includes(req.query.status)) return res.status(400).json({ message: 'Invalid status' });
      params.push(req.query.status); where = `r.status = $1`;
    }
    const rows = await pool.query(
      `SELECT r.id, r.opportunity_id, o.title AS opportunity_title, o.organisation, o.status AS opportunity_status,
              r.reason, r.details, r.status, r.resolution_note, r.created_at, r.resolved_at,
              u.full_name AS reporter_name
         FROM opportunity_reports r
         JOIN opportunities o ON o.id = r.opportunity_id
         LEFT JOIN users u ON u.id = r.reporter_id
        WHERE ${where} ORDER BY r.created_at DESC LIMIT 200`, params);
    res.json({ reports: rows.rows });
  } catch (err) { serverError(res, err, 'admin reports'); }
};

const adminUpdateReport = async (req, res) => {
  try {
    const status = req.body?.status;
    if (!REPORT_STATUSES.includes(status)) return res.status(400).json({ message: `status must be one of: ${REPORT_STATUSES.join(', ')}` });
    const note = clean(req.body?.resolution_note);
    if (note && (typeof note !== 'string' || note.length > 1000)) return res.status(400).json({ message: 'resolution_note must be at most 1000 characters' });
    const closed = ['resolved', 'dismissed'].includes(status);
    const r = await pool.query(
      `UPDATE opportunity_reports SET status = $1, resolution_note = COALESCE($2, resolution_note),
              resolved_by = $3, resolved_at = ${closed ? 'NOW()' : 'NULL'}
        WHERE id = $4 RETURNING id`,
      [status, note || null, closed ? req.user.id : null, req.params.reportId]);
    if (!r.rows.length) return res.status(404).json({ message: 'Report not found' });
    res.json({ message: 'Report updated', status });
  } catch (err) { serverError(res, err, 'admin update report'); }
};

module.exports = {
  listOpportunities, getOpportunity, saveOpportunity, unsaveOpportunity, listSaved, reportOpportunity,
  adminList, adminGet, adminCreate, adminUpdate, adminVerify, adminExpireOverdue, adminUploadImage,
  adminListReports, adminUpdateReport,
  adminReview: transition('review'), adminPublish: transition('publish'), adminUnpublish: transition('unpublish'),
  adminArchive: transition('archive'), adminExpire: transition('expire'), adminReject: transition('reject'),
};
