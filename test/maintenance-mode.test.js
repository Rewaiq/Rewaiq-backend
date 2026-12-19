// Maintenance mode tests. Uses the real app against a disposable LOCAL database.
// Run: TEST_DATABASE_URL=postgres://postgres@localhost:5433/rewaiq_security_test npm test
const { test, before, beforeEach, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const dbUrl = process.env.TEST_DATABASE_URL;
if (!dbUrl) throw new Error('Set TEST_DATABASE_URL to a disposable local database');
const u = new URL(dbUrl);
if (!['localhost', '127.0.0.1'].includes(u.hostname) || !/test/i.test(u.pathname)) {
  throw new Error('Refusing to run: TEST_DATABASE_URL must be localhost and the database name must contain "test"');
}
Object.assign(process.env, {
  DATABASE_URL: dbUrl, JWT_SECRET: 'test-secret', SESSION_SECRET: 'test-session',
  GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x', GOOGLE_CALLBACK_URL: 'http://localhost/cb',
  PAYSTACK_SECRET_KEY: 'sk_test_dummy', MAINTENANCE_MODE: 'false'
});

// No real email is ever sent. Must be replaced before the controllers load.
const email = require('../src/config/email');
email.sendOTP = async () => {};
email.sendWelcome = async () => {};

const realSetInterval = global.setInterval;
global.setInterval = (...a) => { const t = realSetInterval(...a); t.unref(); return t; };
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const app = require('../src/app');
global.setInterval = realSetInterval;
const pool = require('../src/config/db');
const passport = require('../src/config/passport');

const ADMIN = 1, USER = 2, ARTIST = 3, PASSWORD = 'Correct-horse-1';
let server, base, hash;
let ipCounter = 0;
const tokens = {};
const maintenance = (on) => { process.env.MAINTENANCE_MODE = on ? 'true' : 'false'; };

const call = async (method, p, { token, body, headers = {} } = {}) => {
  ipCounter += 1; // a fresh client address per request, so rate limits do not interfere
  const res = await fetch(base + p, {
    method,
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    body: body && !['GET', 'HEAD'].includes(method) ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json, headers: res.headers };
};

const assertBlocked = (r, label) => {
  assert.equal(r.status, 503, `${label} -> ${r.status} ${JSON.stringify(r.body)}`);
  if (r.body) assert.equal(r.body.code, 'MAINTENANCE_MODE', label);
};

// Everything except activity_logs, which is an append only request log.
const TABLES = ['users', 'tasks', 'task_completions', 'transactions', 'notifications', 'tracks',
  'campaign_requests', 'blocked_ips', 'login_attempts', 'otp_codes', 'referrals', 'stream_sessions'];
const snapshot = async () => {
  const out = {};
  for (const t of TABLES) out[t] = (await pool.query(`SELECT * FROM ${t} ORDER BY 1`)).rows;
  return JSON.stringify(out);
};

const reset = async () => {
  await pool.query(`TRUNCATE ${TABLES.join(', ')}, activity_logs RESTART IDENTITY CASCADE`);
  await pool.query(`INSERT INTO users (full_name,email,password,role,coin_balance,is_email_verified) VALUES
    ('Admin','admin@test.local',$1,'admin',500,true),
    ('Ordinary User','user@test.local',$1,'user',100,true),
    ('Artist','artist@test.local',$1,'artist',20,true)`, [hash]);
  await pool.query(`INSERT INTO tasks (title, reward_coins, task_type, is_active) VALUES ('Task', 50, 'social', true)`);
  await pool.query(`INSERT INTO task_completions (user_id, task_id, status) VALUES (2, 1, 'pending')`);
  await pool.query(`INSERT INTO transactions (user_id, type, amount, status, metadata) VALUES (2, 'cashout', 1000, 'pending', '{}')`);
  await pool.query(`INSERT INTO tracks (artist_id, title, content_type, original_url, embed_url, is_active)
    VALUES (3, 'Track', 'audio', 'https://example.org/a', 'https://example.org/e', true)`);
};

before(async () => {
  await pool.query(fs.readFileSync(path.join(__dirname, 'fixtures/security_schema.sql'), 'utf8'));
  hash = await bcrypt.hash(PASSWORD, 4);
  server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`;
  tokens.admin = jwt.sign({ id: ADMIN }, 'test-secret');
  tokens.user = jwt.sign({ id: USER }, 'test-secret', { expiresIn: '7d' });
  tokens.artist = jwt.sign({ id: ARTIST }, 'test-secret');
  tokens.forgedClaim = jwt.sign({ id: USER, role: 'admin' }, 'test-secret');
  tokens.wrongSecret = jwt.sign({ id: ADMIN }, 'not-the-secret');
  tokens.expiredAdmin = jwt.sign({ id: ADMIN, exp: Math.floor(Date.now() / 1000) - 60 }, 'test-secret');
  tokens.unsigned = jwt.sign({ id: ADMIN }, null, { algorithm: 'none' });
  tokens.ghost = jwt.sign({ id: 9999 }, 'test-secret');
  tokens.badId = jwt.sign({ id: 'abc' }, 'test-secret');
});
beforeEach(async () => { maintenance(false); await reset(); });
after(async () => {
  maintenance(false);
  server.closeAllConnections(); server.close();
  await Promise.race([pool.end(), new Promise(r => setTimeout(r, 500))]);
  for (const c of [...(pool._clients || [])]) c.end().catch(() => {});
});

// Build the inventory from app.js, so a newly mounted router is tested too.
const inventory = () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8');
  const files = Object.fromEntries([...src.matchAll(/const (\w+) = require\('\.\/(routes\/\w+)'\)/g)].map(m => [m[1], m[2]]));
  const routes = [];
  for (const m of src.matchAll(/app\.use\('(\/api\/[\w-]+)',\s*(?:\w+Limiter,\s*)?(\w+)\)/g)) {
    const [, prefix, name] = m;
    assert.ok(files[name], `unknown router ${name}`);
    for (const layer of require(`../src/${files[name]}`).stack) {
      if (!layer.route) continue;
      for (const method of Object.keys(layer.route.methods)) {
        const p = (prefix + layer.route.path).replace(/:\w+/g, '1').replace(/\/$/, '');
        routes.push([method.toUpperCase(), p]);
      }
    }
  }
  return routes;
};

const PUBLIC = new Set(['POST /api/auth/login', 'GET /api/auth/google', 'GET /api/auth/google/callback',
  'GET /api/email/unsubscribe', 'POST /api/webhooks/paystack', 'POST /api/webhooks/resend']);

describe('maintenance mode disabled', () => {
  for (const value of [undefined, '', 'false', '0', 'off']) {
    test(`MAINTENANCE_MODE=${JSON.stringify(value)} leaves the API open`, async () => {
      if (value === undefined) delete process.env.MAINTENANCE_MODE; else process.env.MAINTENANCE_MODE = value;
      assert.equal((await call('GET', '/api/profile', { token: tokens.user })).status, 200);
      assert.equal((await call('GET', '/api/profile')).status, 401);
      assert.equal((await call('GET', '/api/admin/stats', { token: tokens.user })).status, 403);
      assert.equal((await call('GET', '/api/nope')).status, 404);
      assert.deepEqual((await call('GET', '/api/status')).body, { maintenance: false });
    });
  }
  test('ordinary users can still log in', async () => {
    const r = await call('POST', '/api/auth/login', { body: { email: 'user@test.local', password: PASSWORD } });
    assert.equal(r.status, 200); assert.ok(r.body.token);
  });
});

describe('maintenance mode enabled: every route on every router', () => {
  const routes = inventory();
  test('the inventory is complete', () => {
    assert.ok(routes.length > 50, `only ${routes.length} routes found`);
    const app_js = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8');
    const mounted = (app_js.match(/app\.use\('\/api\/[\w-]+'/g) || []).length;
    assert.equal(mounted, 18, 'a router was added or removed: update the inventory test');
    assert.ok(app_js.indexOf('app.use(maintenanceGate)') < app_js.indexOf("app.use('/api/notifications'"));
  });
  for (const [method, p] of routes) {
    const key = `${method} ${p}`;
    if (PUBLIC.has(key)) continue;
    test(`${key} is refused to visitors, users, artists and bad tokens`, async () => {
      maintenance(true);
      const before = await snapshot();
      for (const t of [undefined, 'user', 'artist', 'forgedClaim', 'wrongSecret', 'expiredAdmin', 'unsigned', 'ghost', 'badId']) {
        assertBlocked(await call(method, p, { token: t && tokens[t], body: {} }), `${key} as ${t || 'visitor'}`);
      }
      assert.equal(await snapshot(), before, 'data changed');
    });
    test(`${key} is not blocked for an administrator`, async () => {
      // Requests are deliberately empty; only the gate's decision is under test.
      maintenance(true);
      const r = await call(method, p, { token: tokens.admin, body: {} });
      assert.notEqual(r.body?.code, 'MAINTENANCE_MODE', key);
      // This one answers 401 by design: it is the Google sign in failure page.
      if (p !== '/api/auth/google/error') assert.notEqual(r.status, 401, key);
    });
  }
});

describe('direct requests cannot bypass the gate', () => {
  test('path spelling, unknown routes, HEAD, method override and query tricks', async () => {
    maintenance(true);
    for (const p of ['/API/PROFILE', '/api/profile/', '//api/profile', '/api//profile', '/api/%70rofile',
      '/api/profile?admin=true', '/api/does-not-exist', '/api/auth/login/../../profile', '/API/COINS/BALANCE/']) {
      assertBlocked(await call('GET', p, { token: tokens.user }), p);
    }
    assertBlocked(await call('HEAD', '/api/profile', { token: tokens.user }), 'HEAD');
    assertBlocked(await call('GET', '/api/coins/cashout', { token: tokens.user }), 'GET on a POST route');
    assertBlocked(await call('POST', '/api/coins/cashout', { token: tokens.user, headers: { 'X-HTTP-Method-Override': 'GET' } }), 'override');
    assertBlocked(await call('POST', '/api/webhooks/anything-else', { token: tokens.user }), 'webhook prefix');
  });
  test('a passport session cookie is not accepted in place of an admin token', async () => {
    maintenance(true);
    assertBlocked(await call('GET', '/api/profile', { headers: { Cookie: 'connect.sid=s%3Aforged.sig' } }), 'cookie');
  });
  test('an already issued user token stops working the moment maintenance starts', async () => {
    assert.equal((await call('GET', '/api/coins/balance', { token: tokens.user })).status, 200);
    maintenance(true);
    assertBlocked(await call('GET', '/api/coins/balance', { token: tokens.user }), 'same token');
    maintenance(false);
    assert.equal((await call('GET', '/api/coins/balance', { token: tokens.user })).status, 200);
  });
  test('a demoted administrator is blocked immediately', async () => {
    maintenance(true);
    assert.equal((await call('GET', '/api/admin/stats', { token: tokens.admin })).status, 200);
    await pool.query(`UPDATE users SET role = 'user' WHERE id = 1`);
    assertBlocked(await call('GET', '/api/admin/stats', { token: tokens.admin }), 'demoted');
  });
  test('the gate fails closed when the role cannot be read', async () => {
    maintenance(true);
    const real = pool.query;
    pool.query = async (sql, ...rest) => {
      if (String(sql).startsWith('SELECT role')) throw new Error('database down');
      return real.call(pool, sql, ...rest);
    };
    try { assertBlocked(await call('GET', '/api/admin/stats', { token: tokens.admin }), 'db failure'); }
    finally { pool.query = real; }
  });
});

describe('responses and intentional public routes', () => {
  test('the 503 is consistent, uncached and readable cross origin', async () => {
    maintenance(true);
    const r = await call('GET', '/api/profile', { headers: { Origin: 'https://app.rewaiq.com.ng' } });
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, { status: 'maintenance', code: 'MAINTENANCE_MODE', message: 'Rewaiq is undergoing scheduled maintenance. Please check back shortly.' });
    assert.equal(r.headers.get('retry-after'), '3600');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
  });
  test('CORS preflight still succeeds', async () => {
    maintenance(true);
    assert.equal((await call('OPTIONS', '/api/admin/stats')).status, 204);
  });
  test('health check, status, Google start and unsubscribe stay reachable', async () => {
    process.env.MAINTENANCE_MODE = ' TRUE ';
    assert.equal((await call('GET', '/')).status, 200);
    assert.deepEqual((await call('GET', '/api/status')).body, { maintenance: true });
    assert.equal((await call('GET', '/api/auth/google')).status, 302);
    assert.equal((await call('GET', '/api/email/unsubscribe')).status, 400);
  });
  test('the Paystack webhook still reaches its signature check', async () => {
    maintenance(true);
    const r = await call('POST', '/api/webhooks/paystack', { body: {}, headers: { 'x-paystack-signature': 'bad' } });
    assert.equal(r.status, 401);
  });
  test('the Resend webhook still reaches its signature check', async () => {
    maintenance(true);
    process.env.RESEND_WEBHOOK_SECRET = 'whsec_' + Buffer.from('maintenance-test-secret').toString('base64');
    const r = await call('POST', '/api/webhooks/resend', { body: {}, headers: { 'svix-id': 'x', 'svix-timestamp': '1', 'svix-signature': 'v1,bad' } });
    delete process.env.RESEND_WEBHOOK_SECRET;
    assert.equal(r.status, 401);
  });
});

describe('authentication during maintenance', () => {
  const login = (who, password = PASSWORD) => call('POST', '/api/auth/login', { body: { email: `${who}@test.local`, password } });

  test('administrator login works and the token opens the admin API', async () => {
    maintenance(true);
    const r = await login('admin');
    assert.equal(r.status, 200); assert.equal(r.body.user.role, 'admin');
    for (const p of ['/api/profile', '/api/admin/stats', '/api/admin/users', '/api/admin/completions/pending',
      '/api/admin/cashouts/pending', '/api/tracks?admin=true', '/api/campaigns/all']) {
      assert.equal((await call('GET', p, { token: r.body.token })).status, 200, p);
    }
  });
  test('ordinary users and artists get no token and nothing is recorded', async () => {
    maintenance(true);
    const before = await snapshot();
    for (const who of ['user', 'artist']) {
      const r = await login(who);
      assertBlocked(r, who); assert.equal(r.body.token, undefined);
    }
    assert.equal(await snapshot(), before);
  });
  test('wrong passwords are refused exactly as before', async () => {
    maintenance(true);
    for (const who of ['admin', 'user', 'nobody']) {
      const r = await login(who, 'wrong');
      assert.equal(r.status, 400); assert.equal(r.body.message, 'Invalid credentials');
    }
  });
  test('sign up, OTP and password reset are closed and write nothing', async () => {
    maintenance(true);
    const before = await snapshot();
    for (const p of ['register', 'verify-otp', 'resend-otp', 'forgot-password', 'reset-password']) {
      assertBlocked(await call('POST', `/api/auth/${p}`, { body: { email: 'user@test.local', password: 'x', full_name: 'x' } }), p);
    }
    assert.equal(await snapshot(), before);
  });
  test('Google sign in admits existing administrators only and creates no accounts', async () => {
    maintenance(true);
    const verify = (address) => new Promise((resolve, reject) => passport._strategies.google._verify(
      'at', 'rt', { id: `g-${address}`, displayName: 'G', emails: [{ value: address }] },
      (err, user) => (err ? reject(err) : resolve(user))));
    const before = await snapshot();
    assert.equal(await verify('user@test.local'), false);
    assert.equal(await verify('newcomer@test.local'), false);
    assert.equal(await snapshot(), before);
    assert.equal((await verify('admin@test.local')).id, ADMIN);
  });
});

describe('public sign up cannot create privileged accounts', () => {
  const register = (role, address) => call('POST', '/api/auth/register', { body: { full_name: 'N', email: address, password: PASSWORD, role } });
  const roleOf = async (address) => (await pool.query('SELECT role FROM users WHERE email = $1', [address])).rows[0].role;

  test('admin, superadmin and odd values all become user', async () => {
    let i = 0;
    for (const role of ['admin', 'superadmin', 'ADMIN', ['admin'], { a: 1 }, undefined]) {
      const address = `n${i += 1}@test.local`;
      assert.equal((await register(role, address)).status, 201);
      assert.equal(await roleOf(address), 'user', JSON.stringify(role));
    }
  });
  test('artist sign up is unchanged', async () => {
    assert.equal((await register('artist', 'new-artist@test.local')).status, 201);
    assert.equal(await roleOf('new-artist@test.local'), 'artist');
  });
});
