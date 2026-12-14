// Admin route protection tests.
// Run: TEST_DATABASE_URL=postgres://postgres@localhost:5433/rewaiq_security_test node --test --test-concurrency=1 test/admin-security.test.js
// Uses the REAL express app against a disposable LOCAL database and refuses anything else.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const dbUrl = process.env.TEST_DATABASE_URL;
if (!dbUrl) throw new Error('Set TEST_DATABASE_URL to a disposable local database');
const u = new URL(dbUrl);
if (!['localhost', '127.0.0.1'].includes(u.hostname) || !/test/i.test(u.pathname)) {
  throw new Error('Refusing to run: TEST_DATABASE_URL must be localhost and the database name must contain "test"');
}
process.env.DATABASE_URL = dbUrl;
process.env.JWT_SECRET = 'test-secret'; process.env.SESSION_SECRET = 'test-session';
process.env.GOOGLE_CLIENT_ID = 'x'; process.env.GOOGLE_CLIENT_SECRET = 'x'; process.env.GOOGLE_CALLBACK_URL = 'http://localhost/cb';

const realSetInterval = global.setInterval;
global.setInterval = (...a) => { const t = realSetInterval(...a); t.unref(); return t; };
const jwt = require('jsonwebtoken');
const app = require('../src/app');
global.setInterval = realSetInterval;
const pool = require('../src/config/db');

const ADMIN = 1, USER = 2, OTHER = 3;
let server, base;
const tokens = {};
const call = async (method, p, { token, body } = {}) => {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body && !['GET', 'HEAD'].includes(method) ? JSON.stringify(body) : undefined,
  });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, body: json };
};

const TABLES = ['users', 'tasks', 'task_completions', 'transactions', 'tracks', 'campaign_requests', 'blocked_ips'];
// Full state of everything an admin action could change (notifications and activity_logs are append only side effects).
const snapshot = async () => {
  const out = {};
  for (const t of TABLES) out[t] = (await pool.query(`SELECT * FROM ${t} ORDER BY 1`)).rows;
  out.notifications = (await pool.query('SELECT COUNT(*)::int n FROM notifications')).rows[0].n;
  return JSON.stringify(out);
};

// Known state before every test: ids are fixed so paths in the endpoint table are stable.
const reset = async () => {
  await pool.query('TRUNCATE users, tasks, task_completions, transactions, notifications, tracks, campaign_requests, blocked_ips, activity_logs, stream_sessions, referrals RESTART IDENTITY CASCADE');
  await pool.query(`INSERT INTO users (full_name,email,password,role,coin_balance,phone,is_email_verified) VALUES
    ('Admin','admin@test.local','x','admin',500,'0800','t'),
    ('Ordinary User','user@test.local','x','user',100,'0801','t'),
    ('Other Artist','other@test.local','x','user',20,'0802','t')`);
  await pool.query(`INSERT INTO tasks (title, description, reward_coins, task_type, target_url, is_active) VALUES
    ('Test task', 'desc', 50, 'social', 'https://example.org/t', true), ('Second task', 'desc', 30, 'social', null, true)`);
  await pool.query(`INSERT INTO task_completions (user_id, task_id, proof_url, status) VALUES ($1, 1, 'https://img.example/p.png', 'pending')`, [USER]);
  await pool.query(`INSERT INTO transactions (user_id, type, amount, status, metadata) VALUES
    ($1, 'cashout', 1000, 'pending', '{}'), ($1, 'task_reward', 25, 'completed', '{}')`, [USER]);
  await pool.query(`INSERT INTO tracks (artist_id, title, content_type, original_url, embed_url, is_active) VALUES
    ($1, 'Pending track', 'audio', 'https://example.org/a', 'https://example.org/e', false),
    ($1, 'Live track', 'audio', 'https://example.org/b', 'https://example.org/f', true)`, [OTHER]);
  await pool.query(`INSERT INTO campaign_requests (brand_name, task_title, task_description, target_url, contact_email, contact_phone, package_name, price, coins_per_completion, paystack_reference, status)
    VALUES ('Brand X', 'Brand task', 'd', 'https://brand.example', 'brand@example.org', '0803', 'Starter', 5000, 40, 'PSK_REF_1', 'pending')`);
  await pool.query(`INSERT INTO blocked_ips (ip_address) VALUES ('203.0.113.9')`);
};

before(async () => {
  server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`;
  tokens.admin = jwt.sign({ id: ADMIN }, process.env.JWT_SECRET);
  tokens.user = jwt.sign({ id: USER }, process.env.JWT_SECRET);
  tokens.other = jwt.sign({ id: OTHER }, process.env.JWT_SECRET);
  tokens.forged = jwt.sign({ id: USER, role: 'admin' }, process.env.JWT_SECRET);      // user id with an admin claim
  tokens.ghost = jwt.sign({ id: 9999 }, process.env.JWT_SECRET);                       // valid token, no such user
});
after(async () => {
  server.closeAllConnections(); server.close();
  // config/db.js checks out one client at startup and never releases it, so pool.end() would wait forever.
  await Promise.race([pool.end(), new Promise(r => setTimeout(r, 500))]);
  for (const c of [...(pool._clients || [])]) c.end().catch(() => {});
});

// Every endpoint that must be administrator only. okStatus is what a real admin gets today.
const PROTECTED = [
  ['GET',    '/api/admin/stats', null, 200],
  ['GET',    '/api/admin/users', null, 200],
  ['GET',    '/api/admin/completions/pending', null, 200],
  ['PATCH',  '/api/admin/completions/1/approve', {}, 200],
  ['PATCH',  '/api/admin/completions/1/reject', { reason: 'no' }, 200],
  ['GET',    '/api/admin/cashouts/pending', null, 200],
  ['PATCH',  '/api/admin/cashouts/1/approve', {}, 200],
  ['POST',   '/api/admin/tasks/create', { title: 'New', task_type: 'social', reward_coins: 10 }, 201],
  ['PATCH',  '/api/admin/tasks/1/deactivate', {}, 200],
  ['PATCH',  '/api/admin/tracks/1/approve', {}, 200],
  ['PATCH',  '/api/admin/tracks/1/pause', {}, 200],
  ['PATCH',  '/api/admin/tracks/1/resume', {}, 200],
  ['GET',    '/api/admin/blocked-ips', null, 200],
  ['DELETE', '/api/admin/blocked-ips/1', null, 200],
  ['PUT',    '/api/tasks/1/approve', {}, 200],
  ['POST',   '/api/tasks/create', { title: 'Made', task_type: 'social', reward_coins: 10 }, 201],
  ['GET',    '/api/campaigns/all', null, 200],
  ['POST',   '/api/campaigns/approve/1', {}, 200],
  ['POST',   '/api/campaigns/reject/1', { reason: 'no' }, 200],
  ['GET',    '/api/tracks?admin=true', null, 200],
];

describe('every administrator endpoint', () => {
  for (const [method, p, body, okStatus] of PROTECTED) {
    const label = `${method} ${p}`;

    test(`${label}: no token gets 401 and nothing changes`, async () => {
      await reset(); const before = await snapshot();
      assert.equal((await call(method, p, { body })).status, 401);
      assert.equal(await snapshot(), before);
    });

    test(`${label}: ordinary user gets 403 and nothing changes`, async () => {
      await reset(); const before = await snapshot();
      assert.equal((await call(method, p, { token: tokens.user, body })).status, 403);
      assert.equal(await snapshot(), before);
    });

    test(`${label}: forged admin claim, unknown user and artist all get 403 and nothing changes`, async () => {
      await reset(); const before = await snapshot();
      for (const t of ['forged', 'ghost', 'other']) assert.equal((await call(method, p, { token: tokens[t], body })).status, 403, t);
      assert.equal(await snapshot(), before);
    });

    test(`${label}: a real administrator still gets ${okStatus}`, async () => {
      await reset();
      const r = await call(method, p, { token: tokens.admin, body });
      assert.equal(r.status, okStatus, JSON.stringify(r.body));
    });
  }

  test('routes added to /api/admin in future are protected automatically (router level guard)', async () => {
    await reset();
    assert.equal((await call('GET', '/api/admin/does-not-exist-yet', { token: tokens.user })).status, 403);
    assert.equal((await call('GET', '/api/admin/does-not-exist-yet')).status, 401);
    assert.equal((await call('GET', '/api/admin/does-not-exist-yet', { token: tokens.admin })).status, 404);
  });
});

describe('role is read from the database on every request', () => {
  test('an administrator who is demoted loses access immediately even with an old token', async () => {
    await reset();
    assert.equal((await call('GET', '/api/admin/stats', { token: tokens.admin })).status, 200);
    await pool.query(`UPDATE users SET role = 'user' WHERE id = $1`, [ADMIN]);
    assert.equal((await call('GET', '/api/admin/stats', { token: tokens.admin })).status, 403);
  });
  test('a user promoted to admin gains access without a new token', async () => {
    await reset();
    await pool.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [USER]);
    assert.equal((await call('GET', '/api/admin/stats', { token: tokens.user })).status, 200);
  });
});

describe('the specific abuse paths found in the audit', () => {
  test('an ordinary user cannot approve their own task completion to mint coins (tasks route)', async () => {
    await reset();
    const r = await call('PUT', '/api/tasks/1/approve', { token: tokens.user });
    assert.equal(r.status, 403);
    assert.equal((await pool.query('SELECT coin_balance FROM users WHERE id = $1', [USER])).rows[0].coin_balance, 100);
    assert.equal((await pool.query('SELECT status FROM task_completions WHERE id = 1')).rows[0].status, 'pending');
    assert.equal((await pool.query(`SELECT COUNT(*)::int n FROM transactions WHERE type = 'task_reward' AND amount = 50`)).rows[0].n, 0);
  });
  test('an ordinary user cannot approve their own completion through /api/admin either', async () => {
    await reset();
    assert.equal((await call('PATCH', '/api/admin/completions/1/approve', { token: tokens.user })).status, 403);
    assert.equal((await pool.query('SELECT coin_balance FROM users WHERE id = $1', [USER])).rows[0].coin_balance, 100);
  });
  test('an ordinary user cannot mark a cashout as paid', async () => {
    await reset();
    assert.equal((await call('PATCH', '/api/admin/cashouts/1/approve', { token: tokens.user })).status, 403);
    assert.equal((await pool.query('SELECT status FROM transactions WHERE id = 1')).rows[0].status, 'pending');
  });
  test('an ordinary user cannot read brand contact details or payment references', async () => {
    await reset();
    const r = await call('GET', '/api/campaigns/all', { token: tokens.user });
    assert.equal(r.status, 403);
    assert.doesNotMatch(JSON.stringify(r.body), /brand@example\.org|PSK_REF_1/);
  });
  test('an ordinary user cannot list all users with emails, phones and balances', async () => {
    await reset();
    const r = await call('GET', '/api/admin/users', { token: tokens.user });
    assert.equal(r.status, 403);
    assert.doesNotMatch(JSON.stringify(r.body), /admin@test\.local|0800/);
  });
  test('an ordinary user cannot approve a campaign into a live rewarded task', async () => {
    await reset();
    assert.equal((await call('POST', '/api/campaigns/approve/1', { token: tokens.user })).status, 403);
    assert.equal((await pool.query(`SELECT COUNT(*)::int n FROM tasks WHERE task_type = 'campaign'`)).rows[0].n, 0);
    assert.equal((await pool.query('SELECT status FROM campaign_requests WHERE id = 1')).rows[0].status, 'pending');
  });
  test('an ordinary user cannot unblock an IP address', async () => {
    await reset();
    assert.equal((await call('DELETE', '/api/admin/blocked-ips/1', { token: tokens.user })).status, 403);
    assert.equal((await pool.query('SELECT COUNT(*)::int n FROM blocked_ips')).rows[0].n, 1);
  });
});

describe('GET /api/tracks admin mode', () => {
  const titles = (r) => r.body.tracks.map(t => t.title).sort();
  test('ordinary users see only active tracks, exactly as before', async () => {
    await reset();
    assert.deepEqual(titles(await call('GET', '/api/tracks', { token: tokens.user })), ['Live track']);
  });
  test('ordinary users asking for admin mode are refused and never see pending tracks', async () => {
    await reset();
    const r = await call('GET', '/api/tracks?admin=true', { token: tokens.user });
    assert.equal(r.status, 403); assert.equal(r.body.tracks, undefined);
  });
  test('admin mode lookalikes do not widen access', async () => {
    await reset();
    for (const q of ['admin=TRUE', 'admin=1', 'admin=false', 'admin=true%20', 'admin[]=true', 'admin=true&admin=true']) {
      const r = await call('GET', `/api/tracks?${q}`, { token: tokens.user });
      if (r.status === 200) assert.deepEqual(titles(r), ['Live track'], q); else assert.equal(r.status, 403, q);
    }
  });
  test('administrators in admin mode see inactive tracks too; without the flag they see active only', async () => {
    await reset();
    assert.deepEqual(titles(await call('GET', '/api/tracks?admin=true', { token: tokens.admin })), ['Live track', 'Pending track']);
    assert.deepEqual(titles(await call('GET', '/api/tracks', { token: tokens.admin })), ['Live track']);
  });
});

describe('regression: ordinary user activities still work', () => {
  test('profile, notifications, task lists, task detail, balance and history', async () => {
    await reset();
    const t = tokens.user;
    for (const p of ['/api/profile', '/api/notifications', '/api/tasks', '/api/tasks/my-tasks', '/api/tasks/1', '/api/coins/balance', '/api/coins/history', '/api/feed/tasks', '/api/referrals']) {
      const r = await call('GET', p, { token: t });
      assert.equal(r.status, 200, `${p} -> ${r.status} ${JSON.stringify(r.body)}`);
    }
    assert.equal((await call('GET', '/api/coins/balance', { token: t })).body.coin_balance, 100);
  });
  test('submitting a task works, duplicates are refused, and nothing is paid until an admin approves', async () => {
    await reset();
    const a = await call('POST', '/api/tasks/complete', { token: tokens.other, body: { task_id: 1, proof_url: 'https://img.example/x.png' } });
    assert.equal(a.status, 201); assert.equal(a.body.coins_awarded, 0);
    assert.equal((await call('POST', '/api/tasks/complete', { token: tokens.other, body: { task_id: 1, proof_url: 'https://img.example/x.png' } })).status, 409);
    const b = await call('POST', '/api/tasks/2/complete', { token: tokens.other, body: { proof_url: 'https://img.example/y.png' } });
    assert.equal(b.status, 201);
    assert.equal((await pool.query('SELECT coin_balance FROM users WHERE id = $1', [OTHER])).rows[0].coin_balance, 20);
    assert.equal((await call('POST', '/api/tasks/complete', { token: tokens.other, body: { task_id: 1 } })).status, 400);
  });
  test('cashout request validation is unchanged (no money moves, Paystack is never reached)', async () => {
    await reset(); const before = await snapshot();
    assert.equal((await call('POST', '/api/coins/cashout', { token: tokens.user, body: {} })).status, 400);
    assert.equal((await call('POST', '/api/coins/cashout', { token: tokens.user, body: { amount: 100, account_number: '0123456789', bank_code: '058' } })).status, 400);       // below minimum
    assert.equal((await call('POST', '/api/coins/cashout', { token: tokens.user, body: { amount: 5000, account_number: '0123456789', bank_code: '058' } })).status, 400);      // insufficient
    assert.equal(await snapshot(), before);
    assert.equal((await call('POST', '/api/coins/cashout', { body: { amount: 500 } })).status, 401);
  });
  test('tracks: list active, own tracks, single track; artists can only deactivate their own', async () => {
    await reset();
    assert.equal((await call('GET', '/api/tracks', { token: tokens.user })).body.tracks.length, 1);
    assert.equal((await call('GET', '/api/tracks/mine', { token: tokens.other })).body.tracks.length, 2);
    assert.equal((await call('GET', '/api/tracks/2', { token: tokens.user })).status, 200);
    await call('DELETE', '/api/tracks/2', { token: tokens.user });                              // not the artist
    assert.equal((await pool.query('SELECT is_active FROM tracks WHERE id = 2')).rows[0].is_active, true);
    assert.equal((await call('DELETE', '/api/tracks/2', { token: tokens.other })).status, 200); // the artist
    assert.equal((await pool.query('SELECT is_active FROM tracks WHERE id = 2')).rows[0].is_active, false);
  });
  test('Brand Promotion: brands can still submit a campaign without logging in', async () => {
    await reset();
    const r = await call('POST', '/api/campaigns/submit', { body: { brand_name: 'New Brand', task_title: 'T', contact_email: 'n@example.org', package_name: 'Starter', price: 5000 } });
    assert.equal(r.status, 201);
    assert.equal((await pool.query(`SELECT COUNT(*)::int n FROM campaign_requests WHERE brand_name = 'New Brand' AND status = 'pending'`)).rows[0].n, 1);
  });
  test('routes that were already admin guarded stay guarded', async () => {
    await reset();
    for (const p of ['/api/founders-live/admin/overview', '/api/founders-live/admin/submissions/pending']) {
      assert.equal((await call('GET', p, { token: tokens.user })).status, 403, p);
    }
  });
  test('a legitimate admin approval still pays the user exactly once (existing logic untouched)', async () => {
    await reset();
    const r1 = await call('PUT', '/api/tasks/1/approve', { token: tokens.admin });
    assert.equal(r1.status, 200); assert.equal(r1.body.coin_balance, 150);
    assert.equal((await call('PUT', '/api/tasks/1/approve', { token: tokens.admin })).status, 409);
    assert.equal((await pool.query('SELECT coin_balance FROM users WHERE id = $1', [USER])).rows[0].coin_balance, 150);
  });
});

describe('scope: only route files changed, wallet and payment code untouched', () => {
  test('the admin protection patch touched only the four route files, tests and docs', () => {
    let files;
    try { files = execSync('git diff --name-only 183baff 5e23013', { cwd: path.join(__dirname, '..'), encoding: 'utf8' }).split('\n').filter(Boolean); }
    catch { return; /* base commit not available in this checkout */ }
    const allowed = ['src/routes/adminRoutes.js', 'src/routes/taskRoutes.js', 'src/routes/campaignRoutes.js', 'src/routes/trackRoutes.js'];
    for (const f of files) assert.ok(allowed.includes(f) || f.startsWith('test/') || f.startsWith('docs/'), `unexpected change: ${f}`);
    for (const f of ['src/controllers/paystackController.js', 'src/controllers/coinController.js', 'src/routes/webhookRoutes.js', 'src/routes/paystackRoutes.js', 'src/routes/coinRoutes.js', 'src/controllers/adminController.js', 'src/controllers/taskController.js']) {
      assert.ok(!files.includes(f), `${f} must not change`);
    }
  });
  test('the guard is applied with the existing middleware, not a new one', () => {
    for (const f of ['adminRoutes', 'taskRoutes', 'campaignRoutes', 'trackRoutes']) {
      assert.match(fs.readFileSync(path.join(__dirname, '..', 'src/routes', `${f}.js`), 'utf8'), /require\('\.\.\/middleware\/requireAdmin'\)/, f);
    }
    assert.equal(fs.existsSync(path.join(__dirname, '..', 'src/middleware/requireAdmin.js')), true);
  });
});
