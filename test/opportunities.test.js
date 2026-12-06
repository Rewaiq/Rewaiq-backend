// Run: TEST_DATABASE_URL=postgres://user@localhost:5433/rewaiq_test npm test
// Uses the REAL express app against a disposable local database. Refuses anything that is not local.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const dbUrl = process.env.TEST_DATABASE_URL;
if (!dbUrl) throw new Error('Set TEST_DATABASE_URL to a disposable local database');
const u = new URL(dbUrl);
if (!['localhost', '127.0.0.1'].includes(u.hostname) || !/test/i.test(u.pathname)) {
  throw new Error('Refusing to run tests: TEST_DATABASE_URL must be localhost and the database name must contain "test"');
}
process.env.DATABASE_URL = dbUrl;
process.env.JWT_SECRET = 'test-secret';
process.env.SESSION_SECRET = 'test-session';
process.env.GOOGLE_CLIENT_ID = 'x'; process.env.GOOGLE_CLIENT_SECRET = 'x'; process.env.GOOGLE_CALLBACK_URL = 'http://localhost/cb';

// app.js starts an hourly timer; keep it from holding the test process open
const realSetInterval = global.setInterval;
global.setInterval = (...a) => { const t = realSetInterval(...a); t.unref(); return t; };
const jwt = require('jsonwebtoken');
const app = require('../src/app');
global.setInterval = realSetInterval;
const pool = require('../src/config/db');

let walletBefore, server, base, adminTok, userTok, user2Tok, ids = {};
const tok = (id) => jwt.sign({ id }, process.env.JWT_SECRET);
const call = async (method, p, { token, body } = {}) => {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body && method !== 'GET' ? JSON.stringify(body) : undefined,
  });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, body: json };
};
const seed = async (o = {}) => {
  const d = { title: 'Seed Opp', organisation: 'Seed Org', description: 'A description', category: 'job',
    application_url: 'https://example.org/apply', status: 'published', visibility: 'public', deadline: null, ...o };
  const r = await pool.query(
    `INSERT INTO opportunities (title, organisation, description, category, application_url, status, visibility, deadline,
       compensation_type, work_mode, published_at, contact_email, verification_notes, rejection_reason, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, CASE WHEN $6::varchar = 'published' THEN NOW() END, 'hr@example.org', 'internal note', 'internal reason', $11)
     RETURNING id`,
    [d.title, d.organisation, d.description, d.category, d.application_url, d.status, d.visibility, d.deadline,
     d.compensation_type || 'paid', d.work_mode || 'remote', ids.admin]);
  return r.rows[0].id;
};
const futureDate = (days) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);

before(async () => {
  await pool.query('TRUNCATE users RESTART IDENTITY CASCADE');
  const mk = async (name, role, coins = 0) => (await pool.query(
    `INSERT INTO users (full_name, email, password, role, coin_balance, is_email_verified) VALUES ($1,$2,'x',$3,$4,true) RETURNING id`,
    [name, `${name.toLowerCase()}@test.local`, role, coins])).rows[0].id;
  ids.admin = await mk('Admin', 'admin', 500);
  ids.user = await mk('User1', 'user', 1000);
  ids.user2 = await mk('User2', 'user', 250);
  await pool.query(`INSERT INTO transactions (user_id, type, amount, status) VALUES ($1,'stream_earn',10,'completed')`, [ids.user]);
  adminTok = tok(ids.admin); userTok = tok(ids.user); user2Tok = tok(ids.user2);
  server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`;
  walletBefore = await walletSnapshot(); // taken after seeding, in the same hook so ordering is guaranteed
});
after(async () => {
  server.closeAllConnections(); server.close();
  // config/db.js checks out one client at startup and never releases it, so pool.end() would wait forever.
  await Promise.race([pool.end(), new Promise(r => setTimeout(r, 500))]);
  for (const c of [...(pool._clients || [])]) c.end().catch(() => {});
});

const walletSnapshot = async () => JSON.stringify([
  (await pool.query('SELECT id, coin_balance, role FROM users ORDER BY id')).rows,
  (await pool.query('SELECT id, user_id, type, amount, status FROM transactions ORDER BY id')).rows,
]);

describe('public browsing', () => {
  let pub, reg, draft, pending, rejected, archived, expiredPast, expiredStatus;
  before(async () => {
    await pool.query('TRUNCATE opportunities RESTART IDENTITY CASCADE');
    pub = await seed({ title: 'Public Scholarship', organisation: 'Alpha Foundation', category: 'scholarship', compensation_type: 'funded' });
    reg = await seed({ title: 'Members Only Internship', organisation: 'Beta Labs', category: 'internship', visibility: 'registered', compensation_type: 'paid' });
    draft = await seed({ title: 'Hidden Draft', status: 'draft' });
    pending = await seed({ title: 'Hidden Pending', status: 'pending_review' });
    rejected = await seed({ title: 'Hidden Rejected', status: 'rejected' });
    archived = await seed({ title: 'Hidden Archived', status: 'archived' });
    expiredPast = await seed({ title: 'Past Deadline', deadline: '2020-01-01' });
    expiredStatus = await seed({ title: 'Marked Expired', status: 'expired' });
  });

  test('anonymous list shows only published, unexpired listings', async () => {
    const r = await call('GET', '/api/opportunities');
    assert.equal(r.status, 200);
    const titles = r.body.opportunities.map(o => o.title).sort();
    assert.deepEqual(titles, ['Members Only Internship', 'Public Scholarship']);
  });

  test('list never exposes internal fields or application details', async () => {
    const r = await call('GET', '/api/opportunities');
    for (const o of r.body.opportunities) {
      for (const k of ['verification_notes', 'rejection_reason', 'created_by', 'verified_by', 'package_ref', 'application_url', 'contact_email']) {
        assert.equal(k in o, false, `${k} leaked in list`);
      }
    }
  });

  test('registered-only listing is discoverable but locked for anonymous visitors', async () => {
    const r = await call('GET', `/api/opportunities/${reg}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.opportunity.locked, true);
    assert.equal(r.body.opportunity.requires_registration, true);
    for (const k of ['application_url', 'contact_email', 'contact_phone']) assert.equal(k in r.body.opportunity, false);
    assert.ok(r.body.opportunity.description);
  });

  test('registered-only details are visible to a signed in user', async () => {
    const r = await call('GET', `/api/opportunities/${reg}`, { token: userTok });
    assert.equal(r.body.opportunity.locked, false);
    assert.equal(r.body.opportunity.application_url, 'https://example.org/apply');
    assert.equal(r.body.opportunity.contact_email, 'hr@example.org');
  });

  test('public listing shows application link to anonymous visitors, still no internal fields', async () => {
    const r = await call('GET', `/api/opportunities/${pub}`);
    assert.equal(r.body.opportunity.locked, false);
    assert.equal(r.body.opportunity.application_url, 'https://example.org/apply');
    for (const k of ['verification_notes', 'rejection_reason', 'created_by', 'verified_by']) assert.equal(k in r.body.opportunity, false);
    assert.equal(r.body.opportunity.is_verified, false);
  });

  test('draft, pending, rejected and archived listings return 404 publicly', async () => {
    for (const id of [draft, pending, rejected, archived]) {
      assert.equal((await call('GET', `/api/opportunities/${id}`)).status, 404);
      assert.equal((await call('GET', `/api/opportunities/${id}`, { token: userTok })).status, 404);
    }
  });

  test('invalid or unknown ids and bad tokens are handled', async () => {
    assert.equal((await call('GET', '/api/opportunities/abc')).status, 404);
    assert.equal((await call('GET', '/api/opportunities/999999')).status, 404);
    assert.equal((await call('GET', '/api/opportunities/1; DROP TABLE users')).status, 404);
    // a bad or expired token must behave as anonymous (never 401, so the app does not log people out on public pages)
    const r = await call('GET', '/api/opportunities', { token: 'not-a-real-token' });
    assert.equal(r.status, 200);
  });

  test('search by title and by organisation, case insensitive', async () => {
    assert.deepEqual((await call('GET', '/api/opportunities?q=scholar')).body.opportunities.map(o => o.title), ['Public Scholarship']);
    assert.deepEqual((await call('GET', '/api/opportunities?q=BETA')).body.opportunities.map(o => o.title), ['Members Only Internship']);
  });

  test('search treats % and _ literally and survives SQL injection text', async () => {
    assert.equal((await call('GET', '/api/opportunities?q=%25')).body.opportunities.length, 0);
    assert.equal((await call('GET', "/api/opportunities?q=' OR 1=1 --")).body.opportunities.length, 0);
    assert.equal((await pool.query('SELECT COUNT(*)::int n FROM users')).rows[0].n, 3);
  });

  test('category, compensation and work mode filters; invalid values rejected', async () => {
    assert.equal((await call('GET', '/api/opportunities?category=scholarship')).body.opportunities.length, 1);
    assert.equal((await call('GET', '/api/opportunities?category=grant')).body.opportunities.length, 0);
    assert.equal((await call('GET', '/api/opportunities?compensation_type=funded')).body.opportunities.length, 1);
    assert.equal((await call('GET', '/api/opportunities?work_mode=remote')).body.opportunities.length, 2);
    assert.equal((await call('GET', '/api/opportunities?visibility=registered')).body.opportunities.length, 1);
    assert.equal((await call('GET', '/api/opportunities?category=bogus')).status, 400);
    assert.equal((await call('GET', '/api/opportunities?compensation_type=bogus')).status, 400);
  });

  test('pagination is capped and consistent', async () => {
    const r = await call('GET', '/api/opportunities?limit=1&page=2');
    assert.equal(r.body.opportunities.length, 1);
    assert.equal(r.body.pagination.total, 2);
    assert.equal((await call('GET', '/api/opportunities?limit=9999')).body.pagination.limit, 50);
  });

  test('expired listings are hidden by default and flagged when included', async () => {
    const r = await call('GET', '/api/opportunities?include_expired=true');
    const byTitle = Object.fromEntries(r.body.opportunities.map(o => [o.title, o]));
    assert.equal(byTitle['Past Deadline'].is_expired, true);
    assert.equal(byTitle['Marked Expired'].is_expired, true);
    assert.equal(byTitle['Public Scholarship'].is_expired, false);
    const d = await call('GET', `/api/opportunities/${expiredPast}`);
    assert.equal(d.status, 200);
    assert.equal(d.body.opportunity.is_expired, true);
  });

  test('deadline is returned as a plain date string with days_left', async () => {
    const id = await seed({ title: 'Deadline Soon', deadline: futureDate(5) });
    const r = await call('GET', `/api/opportunities/${id}`);
    assert.equal(r.body.opportunity.deadline, futureDate(5));
    assert.ok([4, 5, 6].includes(r.body.opportunity.days_left));
  });
});

describe('bookmarks', () => {
  let a, b, d;
  before(async () => {
    await pool.query('TRUNCATE opportunities RESTART IDENTITY CASCADE');
    a = await seed({ title: 'Save A' }); b = await seed({ title: 'Save B', visibility: 'registered' });
    d = await seed({ title: 'Save Draft', status: 'draft' });
  });
  test('anonymous users cannot save or list saves', async () => {
    assert.equal((await call('POST', `/api/opportunities/${a}/save`)).status, 401);
    assert.equal((await call('DELETE', `/api/opportunities/${a}/save`)).status, 401);
    assert.equal((await call('GET', '/api/opportunities/me/saved')).status, 401);
  });
  test('save, list, flag and unsave own bookmarks; saving twice is harmless', async () => {
    assert.equal((await call('POST', `/api/opportunities/${a}/save`, { token: userTok })).status, 201);
    assert.equal((await call('POST', `/api/opportunities/${a}/save`, { token: userTok })).status, 201);
    assert.equal((await call('POST', `/api/opportunities/${b}/save`, { token: userTok })).status, 201);
    const saved = await call('GET', '/api/opportunities/me/saved', { token: userTok });
    assert.equal(saved.body.opportunities.length, 2);
    const list = await call('GET', '/api/opportunities', { token: userTok });
    assert.ok(list.body.opportunities.every(o => o.saved === true));
    const anon = await call('GET', '/api/opportunities');
    assert.ok(anon.body.opportunities.every(o => o.saved === false));
    assert.equal((await call('DELETE', `/api/opportunities/${a}/save`, { token: userTok })).status, 200);
    assert.equal((await call('GET', '/api/opportunities/me/saved', { token: userTok })).body.opportunities.length, 1);
  });
  test('users cannot see or remove another user\'s bookmarks', async () => {
    assert.equal((await call('GET', '/api/opportunities/me/saved', { token: user2Tok })).body.opportunities.length, 0);
    await call('DELETE', `/api/opportunities/${b}/save`, { token: user2Tok });
    assert.equal((await call('GET', '/api/opportunities/me/saved', { token: userTok })).body.opportunities.length, 1);
    // user id in the body or query is ignored
    await call('POST', `/api/opportunities/${a}/save?user_id=${ids.user}`, { token: user2Tok, body: { user_id: ids.user } });
    const rows = await pool.query('SELECT user_id FROM opportunity_saves WHERE opportunity_id = $1', [a]);
    assert.deepEqual(rows.rows.map(r => r.user_id), [ids.user2]);
  });
  test('draft or unknown listings cannot be saved', async () => {
    assert.equal((await call('POST', `/api/opportunities/${d}/save`, { token: userTok })).status, 404);
    assert.equal((await call('POST', '/api/opportunities/99999/save', { token: userTok })).status, 404);
  });
});

describe('reports', () => {
  let a, d;
  before(async () => {
    await pool.query('TRUNCATE opportunities RESTART IDENTITY CASCADE');
    a = await seed({ title: 'Reportable' }); d = await seed({ title: 'Draft', status: 'draft' });
  });
  test('reporting requires sign in, valid reason and a visible listing', async () => {
    assert.equal((await call('POST', `/api/opportunities/${a}/report`, { body: { reason: 'scam' } })).status, 401);
    assert.equal((await call('POST', `/api/opportunities/${a}/report`, { token: userTok, body: { reason: 'nope' } })).status, 400);
    assert.equal((await call('POST', `/api/opportunities/${d}/report`, { token: userTok, body: { reason: 'scam' } })).status, 404);
    assert.equal((await call('POST', `/api/opportunities/${a}/report`, { token: userTok, body: { reason: 'scam', details: 'x'.repeat(1001) } })).status, 400);
  });
  test('report is stored once per user while open', async () => {
    assert.equal((await call('POST', `/api/opportunities/${a}/report`, { token: userTok, body: { reason: 'suspicious', details: 'asks for fees' } })).status, 201);
    assert.equal((await call('POST', `/api/opportunities/${a}/report`, { token: userTok, body: { reason: 'scam' } })).status, 409);
    assert.equal((await call('POST', `/api/opportunities/${a}/report`, { token: user2Tok, body: { reason: 'inaccurate' } })).status, 201);
  });
});

describe('admin permissions', () => {
  let id;
  before(async () => { await pool.query('TRUNCATE opportunities RESTART IDENTITY CASCADE'); id = await seed({ status: 'draft' }); });
  const endpoints = () => [
    ['GET', '/api/opportunities/admin/list'], ['GET', '/api/opportunities/admin/reports'],
    ['PATCH', '/api/opportunities/admin/reports/1'], ['POST', '/api/opportunities/admin/expire-overdue'],
    ['POST', '/api/opportunities/admin/upload-image'], ['POST', '/api/opportunities/admin'],
    ['GET', `/api/opportunities/admin/${id}`], ['PUT', `/api/opportunities/admin/${id}`],
    ...['review', 'publish', 'unpublish', 'archive', 'expire', 'reject', 'verify'].map(a => ['PATCH', `/api/opportunities/admin/${id}/${a}`]),
  ];
  test('anonymous requests get 401 on every admin endpoint', async () => {
    for (const [m, p] of endpoints()) assert.equal((await call(m, p, { body: {} })).status, 401, `${m} ${p}`);
  });
  test('non admin users get 403 on every admin endpoint and nothing changes', async () => {
    for (const [m, p] of endpoints()) assert.equal((await call(m, p, { token: userTok, body: { title: 'hack', reason: 'x', notes: 'x' } })).status, 403, `${m} ${p}`);
    const r = await pool.query('SELECT status, title FROM opportunities WHERE id = $1', [id]);
    assert.equal(r.rows[0].status, 'draft'); assert.equal(r.rows[0].title, 'Seed Opp');
  });
  test('a forged role claim in the token does not grant admin', async () => {
    const forged = jwt.sign({ id: ids.user, role: 'admin' }, process.env.JWT_SECRET);
    assert.equal((await call('PATCH', `/api/opportunities/admin/${id}/publish`, { token: forged })).status, 403);
  });
  test('upload endpoint rejects a request without a file for admins', async () => {
    assert.equal((await call('POST', '/api/opportunities/admin/upload-image', { token: adminTok })).status, 400);
  });
});

describe('admin management', () => {
  const valid = () => ({ title: 'New Grant', organisation: 'Gamma Trust', description: 'Funding for founders',
    category: 'grant', application_url: 'https://gamma.example/apply', compensation_type: 'funded',
    deadline: futureDate(30), visibility: 'public', work_mode: 'remote', location: 'Nigeria',
    contact_email: 'info@gamma.example', image_url: 'https://res.cloudinary.com/demo/image/upload/logo.png' });
  before(async () => { await pool.query('TRUNCATE opportunities RESTART IDENTITY CASCADE'); });

  test('validation rejects bad input', async () => {
    const bad = [
      { ...valid(), category: 'crypto' }, { ...valid(), application_url: 'javascript:alert(1)' },
      { ...valid(), application_url: 'ftp://x.org/a' }, { ...valid(), application_url: 'https://user:pw@x.org' },
      { ...valid(), deadline: '2026-02-31' }, { ...valid(), deadline: 'tomorrow' },
      { ...valid(), title: '' }, { ...valid(), title: 'x'.repeat(201) }, { ...valid(), contact_email: 'nope' },
      { ...valid(), image_url: 'http://insecure.example/a.png' }, { ...valid(), visibility: 'secret' },
      { ...valid(), compensation_type: 'bribe' }, { ...valid(), work_mode: 'moon' },
    ];
    for (const b of bad) assert.equal((await call('POST', '/api/opportunities/admin', { token: adminTok, body: b })).status, 400, JSON.stringify(b).slice(0, 80));
    const missing = { ...valid() }; delete missing.organisation;
    assert.equal((await call('POST', '/api/opportunities/admin', { token: adminTok, body: missing })).status, 400);
    assert.equal((await pool.query('SELECT COUNT(*)::int n FROM opportunities')).rows[0].n, 0);
  });

  test('create saves a private draft; unknown fields such as status are ignored', async () => {
    const r = await call('POST', '/api/opportunities/admin', { token: adminTok, body: { ...valid(), status: 'published', is_verified: true, created_by: 999 } });
    assert.equal(r.status, 201);
    const row = (await pool.query('SELECT status, is_verified, created_by, published_at FROM opportunities WHERE id = $1', [r.body.id])).rows[0];
    assert.equal(row.status, 'draft'); assert.equal(row.is_verified, false);
    assert.equal(row.created_by, ids.admin); assert.equal(row.published_at, null);
    assert.equal((await call('GET', `/api/opportunities/${r.body.id}`)).status, 404);
  });

  test('full lifecycle: review, preview, publish, verify, edit resets verification, unpublish, archive', async () => {
    const id = (await call('POST', '/api/opportunities/admin', { token: adminTok, body: valid() })).body.id;
    const P = (a, body) => call('PATCH', `/api/opportunities/admin/${id}/${a}`, { token: adminTok, body });
    assert.equal((await P('review')).status, 200);
    const prev = await call('GET', `/api/opportunities/admin/${id}`, { token: adminTok });
    assert.equal(prev.body.opportunity.status, 'pending_review');
    assert.equal((await call('GET', `/api/opportunities/${id}`)).status, 404);
    assert.equal((await P('publish')).status, 200);
    const live = await call('GET', `/api/opportunities/${id}`);
    assert.equal(live.status, 200); assert.equal(live.body.opportunity.is_verified, false);
    assert.equal((await P('verify', {})).status, 400);
    assert.equal((await P('verify', { notes: 'Confirmed on the official website and by email' })).status, 200);
    const v = await call('GET', `/api/opportunities/${id}`);
    assert.equal(v.body.opportunity.is_verified, true); assert.ok(v.body.opportunity.verified_at);
    assert.equal('verification_notes' in v.body.opportunity, false);
    const e1 = await call('PUT', `/api/opportunities/admin/${id}`, { token: adminTok, body: { description: 'Updated text' } });
    assert.equal(e1.body.verification_reset, false);
    assert.equal((await call('GET', `/api/opportunities/${id}`)).body.opportunity.is_verified, true);
    const e2 = await call('PUT', `/api/opportunities/admin/${id}`, { token: adminTok, body: { application_url: 'https://other.example/apply' } });
    assert.equal(e2.body.verification_reset, true);
    assert.equal((await call('GET', `/api/opportunities/${id}`)).body.opportunity.is_verified, false);
    assert.equal((await P('unpublish')).status, 200);
    assert.equal((await call('GET', `/api/opportunities/${id}`)).status, 404);
    assert.equal((await P('archive')).status, 200);
    assert.equal((await P('expire')).status, 409);
  });

  test('cannot publish after the deadline; reject needs a reason; invalid transitions are refused', async () => {
    const id = (await call('POST', '/api/opportunities/admin', { token: adminTok, body: { ...valid(), deadline: '2020-05-05' } })).body.id;
    const P = (a, body) => call('PATCH', `/api/opportunities/admin/${id}/${a}`, { token: adminTok, body });
    assert.equal((await P('publish')).status, 400);
    assert.equal((await P('reject', {})).status, 400);
    assert.equal((await P('reject', { reason: 'Could not verify the organisation' })).status, 200);
    assert.equal((await P('publish')).status, 409);
    assert.equal((await P('unpublish')).status, 409);
    assert.equal((await call('PATCH', '/api/opportunities/admin/999999/publish', { token: adminTok })).status, 404);
  });

  test('mark overdue listings as expired in bulk; edit changes are saved', async () => {
    await pool.query('TRUNCATE opportunities RESTART IDENTITY CASCADE');
    const old = await seed({ title: 'Overdue', deadline: '2021-01-01' });
    const fine = await seed({ title: 'Still open', deadline: futureDate(10) });
    const r = await call('POST', '/api/opportunities/admin/expire-overdue', { token: adminTok });
    assert.equal(r.body.count, 1);
    const st = Object.fromEntries((await pool.query('SELECT id, status FROM opportunities')).rows.map(x => [x.id, x.status]));
    assert.equal(st[old], 'expired'); assert.equal(st[fine], 'published');
    const e = await call('PUT', `/api/opportunities/admin/${fine}`, { token: adminTok, body: { title: 'Renamed', visibility: 'registered', deadline: '' } });
    assert.equal(e.status, 200);
    const row = (await pool.query('SELECT title, visibility, deadline FROM opportunities WHERE id = $1', [fine])).rows[0];
    assert.equal(row.title, 'Renamed'); assert.equal(row.visibility, 'registered'); assert.equal(row.deadline, null);
    assert.equal((await call('PUT', `/api/opportunities/admin/${fine}`, { token: adminTok, body: {} })).status, 400);
  });

  test('admin can list by status and review and resolve user reports', async () => {
    await pool.query('TRUNCATE opportunities RESTART IDENTITY CASCADE');
    const id = await seed({ title: 'Flagged' }); await seed({ title: 'Other', status: 'draft' });
    await call('POST', `/api/opportunities/${id}/report`, { token: userTok, body: { reason: 'scam', details: 'asks for payment' } });
    const l = await call('GET', '/api/opportunities/admin/list?status=published', { token: adminTok });
    assert.equal(l.body.opportunities.length, 1); assert.equal(l.body.opportunities[0].open_reports, 1);
    assert.equal((await call('GET', '/api/opportunities/admin/list?status=bogus', { token: adminTok })).status, 400);
    const reps = await call('GET', '/api/opportunities/admin/reports?status=open', { token: adminTok });
    assert.equal(reps.body.reports.length, 1); assert.equal(reps.body.reports[0].reporter_name, 'User1');
    const rid = reps.body.reports[0].id;
    assert.equal((await call('PATCH', `/api/opportunities/admin/reports/${rid}`, { token: adminTok, body: { status: 'bad' } })).status, 400);
    assert.equal((await call('PATCH', `/api/opportunities/admin/reports/${rid}`, { token: adminTok, body: { status: 'resolved', resolution_note: 'Archived listing' } })).status, 200);
    const done = (await pool.query('SELECT status, resolved_by FROM opportunity_reports WHERE id = $1', [rid])).rows[0];
    assert.equal(done.status, 'resolved'); assert.equal(done.resolved_by, ids.admin);
  });
});

describe('regression: existing services unaffected', () => {
  test('existing authenticated routes still work and still require auth', async () => {
    assert.equal((await call('GET', '/api/profile', { token: userTok })).status, 200);
    assert.equal((await call('GET', '/api/profile')).status, 401);
    assert.equal((await call('GET', '/api/notifications', { token: userTok })).status, 200);
    assert.equal((await call('GET', '/api/does-not-exist')).status, 404);
  });
  test('wallet balances, roles and transactions are byte for byte unchanged after all flows', async () => {
    const after = await walletSnapshot();
    assert.equal(after, walletBefore, `BEFORE ${walletBefore}\nAFTER  ${after}`);
  });
  test('opportunity code contains no wallet, coin, transaction or reward logic', () => {
    const files = ['src/controllers/opportunityController.js', 'src/routes/opportunityRoutes.js', 'src/middleware/optionalAuth.js',
      'src/validators/opportunityValidation.js', 'src/config/opportunityUpload.js', 'src/migrations/001_opportunities.up.sql'];
    for (const f of files) {
      const code = fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/^\s*(\/\/|--).*$/gm, '');
      assert.doesNotMatch(code, /coin_balance|transactions|wallet|reward|paystack|campaign_requests|promo_/i, f);
    }
  });
  test('migration only references users as a foreign key target', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'src/migrations/001_opportunities.up.sql'), 'utf8');
    const targets = [...sql.matchAll(/REFERENCES\s+(\w+)/g)].map(m => m[1]);
    assert.ok(targets.every(t => ['users', 'opportunities'].includes(t)), targets.join(','));
  });
  test('profile picture uploader is untouched and separate from the opportunity uploader', () => {
    const prof = fs.readFileSync(path.join(__dirname, '..', 'src/config/cloudinary.js'), 'utf8');
    assert.match(prof, /rewaiq\/profiles/);
    assert.doesNotMatch(prof, /opportunit/i);
  });
});
