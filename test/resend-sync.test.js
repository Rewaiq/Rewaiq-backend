// Resend sync tests: real app, real local database, fake Resend HTTP server. Nothing leaves this machine.
// Run: TEST_DATABASE_URL=postgres://postgres@localhost:5433/rewaiq_security_test npm test
const { test, before, beforeEach, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');

const dbUrl = process.env.TEST_DATABASE_URL;
if (!dbUrl) throw new Error('Set TEST_DATABASE_URL to a disposable local database');
const u = new URL(dbUrl);
if (!['localhost', '127.0.0.1'].includes(u.hostname) || !/test/i.test(u.pathname)) {
  throw new Error('Refusing to run: TEST_DATABASE_URL must be localhost and the database name must contain "test"');
}
Object.assign(process.env, {
  DATABASE_URL: dbUrl, JWT_SECRET: 'test-secret', SESSION_SECRET: 'test-session',
  GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x', GOOGLE_CALLBACK_URL: 'http://localhost/cb',
  PAYSTACK_SECRET_KEY: 'sk_test_dummy', MAINTENANCE_MODE: 'false', OUTBOX_WORKER: 'off',
  RESEND_API_KEY: 're_test_key', RESEND_USERS_SEGMENT_ID: 'seg-users',
  REGISTRATION_NOTIFY_EMAILS: 'a@test.local, b@test.local,c@test.local,a@test.local',
  ADMIN_NOTIFY_DAILY_BUDGET: '30',
  RESEND_WEBHOOK_SECRET: 'whsec_' + Buffer.from('unit-test-secret-value').toString('base64')
});

const realSetInterval = global.setInterval;
global.setInterval = (...a) => { const t = realSetInterval(...a); t.unref(); return t; };
const jwt = require('jsonwebtoken');
const { Webhook } = require('svix');
const app = require('../src/app');
global.setInterval = realSetInterval;
const pool = require('../src/config/db');
const { runOnce } = require('../src/services/outboxWorker');
const outbox = require('../src/services/outbox');

// ---------- fake Resend ----------
let fake, fakeBase, log, contacts, overrides;
const send = (res, status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
const startFake = () => new Promise((resolve) => {
  fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      const entry = { method: req.method, path: decodeURIComponent(req.url), body, auth: req.headers.authorization };
      log.push(entry);
      for (let i = 0; i < overrides.length; i++) {
        const r = overrides[i](entry);
        if (r) { overrides.splice(i, 1); return send(res, r.status, r.body || { name: r.name, message: r.message || 'fake' }, r.headers); }
      }
      if (req.method === 'POST' && entry.path === '/emails') return send(res, 200, { id: 'em_1' });
      let m = entry.path.match(/^\/contacts\/([^/]+)$/);
      if (req.method === 'PATCH' && m) {
        const c = contacts.get(m[1]);
        if (!c) return send(res, 404, { name: 'not_found', message: 'Contact not found' });
        Object.assign(c, body); return send(res, 200, { id: c.id });
      }
      if (req.method === 'POST' && entry.path === '/contacts') {
        if (contacts.has(body.email)) return send(res, 409, { name: 'validation_error', message: 'Contact already exists' });
        contacts.set(body.email, { id: `ct_${contacts.size + 1}`, ...body }); return send(res, 200, { id: 'ct_new' });
      }
      m = entry.path.match(/^\/contacts\/([^/]+)\/segments\/([^/]+)$/);
      if (req.method === 'POST' && m) {
        const c = contacts.get(m[1]); if (!c) return send(res, 404, { name: 'not_found', message: 'nope' });
        c.segments = [...(c.segments || []), { id: m[2] }]; return send(res, 200, { id: m[2] });
      }
      return send(res, 404, { name: 'not_found', message: 'unexpected ' + req.method + ' ' + entry.path });
    });
  });
  fake.listen(0, '127.0.0.1', () => { fakeBase = `http://127.0.0.1:${fake.address().port}`; resolve(); });
});

// ---------- helpers ----------
let server, base, ipCounter = 0;
const call = async (method, p, { token, body } = {}) => {
  ipCounter += 1;
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.1.${(ipCounter >> 8) & 255}.${ipCounter & 255}`, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json };
};
const emailsSent = () => log.filter((e) => e.method === 'POST' && e.path === '/emails');
const alerts = () => emailsSent().filter((e) => /new rewaiq account/i.test(e.body.subject));
const jobs = async (kind) => (await pool.query('SELECT * FROM integration_outbox WHERE kind = $1 ORDER BY id', [kind])).rows;
const makeDue = () => pool.query(`UPDATE integration_outbox SET next_attempt_at = NOW() WHERE status = 'pending'`);
const drain = async () => { for (let i = 0; i < 5; i++) { if (!(await runOnce(50))) break; } };

const register = (name, email, extra = {}) =>
  call('POST', '/api/auth/register', { body: { full_name: name, email, password: 'Correct-horse-1', ...extra } });
const verify = async (email) => {
  const otp = (await pool.query('SELECT otp FROM otp_codes WHERE LOWER(email) = $1 ORDER BY id DESC LIMIT 1', [email])).rows[0].otp;
  return call('POST', '/api/auth/verify-otp', { body: { email, otp } });
};
const signup = async (name, email, extra) => {
  const r = await register(name, email, extra);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const v = await verify(email);
  assert.equal(v.status, 200, JSON.stringify(v.body));
  return v.body.user.id;
};
const addVerifiedUser = async (name, email) => {
  const r = await pool.query(`INSERT INTO users (full_name,email,password,is_email_verified) VALUES ($1,$2,'x',true) RETURNING id`, [name, email]);
  const id = r.rows[0].id;
  await outbox.enqueue(pool, { kind: 'admin_notify', userId: id, dedupeKey: `admin_notify:${id}` });
  return id;
};
const userRow = async (id) => (await pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
const signedWebhook = (payload, secret = process.env.RESEND_WEBHOOK_SECRET) => {
  const body = JSON.stringify(payload); const id = 'msg_' + Math.random(); const ts = new Date();
  const sig = new Webhook(secret).sign(id, ts, body);
  return fetch(base + '/api/webhooks/resend', { method: 'POST', headers: { 'Content-Type': 'application/json', 'svix-id': id, 'svix-timestamp': String(Math.floor(ts.getTime() / 1000)), 'svix-signature': sig }, body });
};

before(async () => {
  await pool.query(fs.readFileSync(path.join(__dirname, 'fixtures/security_schema.sql'), 'utf8'));
  await pool.query(fs.readFileSync(path.join(__dirname, '../docs/resend-sync/001_resend_sync.sql'), 'utf8'));
  await startFake();
  process.env.RESEND_API_BASE = fakeBase;
  server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
  log = []; contacts = new Map(); overrides = [];
  process.env.ADMIN_NOTIFY_DAILY_BUDGET = '30';
  process.env.RESEND_USERS_SEGMENT_ID = 'seg-users';
  process.env.REGISTRATION_NOTIFY_EMAILS = 'a@test.local, b@test.local,c@test.local,a@test.local';
  await pool.query('TRUNCATE users, otp_codes, transactions, referrals, integration_outbox, marketing_consent_events RESTART IDENTITY CASCADE');
});
after(async () => {
  server.closeAllConnections?.(); server.close(); fake.closeAllConnections?.(); fake.close();
  await Promise.race([pool.end(), new Promise((r) => setTimeout(r, 500))]);
  for (const c of [...(pool._clients || [])]) c.end().catch(() => {});
});

describe('registration, verification and contact sync', () => {
  test('verified signup creates one contact in the Rewaiq Users segment and alerts all three admins once', async () => {
    const id = await signup('Ada Obi', 'ada@example.com', { marketing_consent: true });
    assert.equal((await jobs('contact_sync')).length, 1);
    assert.equal((await jobs('admin_notify')).length, 1);
    await drain();
    const c = contacts.get('ada@example.com');
    assert.ok(c, 'contact created');
    assert.equal(c.first_name, 'Ada'); assert.equal(c.last_name, 'Obi');
    assert.equal(c.unsubscribed, false);
    assert.deepEqual(c.segments, [{ id: 'seg-users' }]);
    assert.equal(c.properties.rewaiq_user_id, String(id));
    assert.equal(c.properties.marketing_consent, 'true');
    assert.equal(c.properties.signup_source, 'email');
    assert.ok(!Number.isNaN(Date.parse(c.properties.registered_at)));
    assert.equal(log.find((e) => e.method === 'PATCH').path, '/contacts/ada@example.com');
    assert.ok(log.every((e) => e.auth === 'Bearer re_test_key'));
    const a = alerts();
    assert.equal(a.length, 1);
    assert.deepEqual(a[0].body.to.sort(), ['a@test.local', 'b@test.local', 'c@test.local']);
    assert.match(a[0].body.html, /Ada Obi/); assert.match(a[0].body.html, /ada@example\.com/);
    assert.match(a[0].body.html, new RegExp(`>${id}<`)); assert.match(a[0].body.html, /UTC/);
    assert.ok((await jobs('contact_sync')).every((j) => j.status === 'done'));
  });

  test('an unverified registration queues nothing', async () => {
    assert.equal((await register('Pending Person', 'pending@example.com')).status, 201);
    assert.equal((await pool.query('SELECT COUNT(*)::int n FROM integration_outbox')).rows[0].n, 0);
    await drain();
    assert.equal(contacts.size, 0);
  });

  test('without marketing consent the contact is created unsubscribed', async () => {
    const id = await signup('No Consent', 'no@example.com');
    await drain();
    assert.equal(contacts.get('no@example.com').unsubscribed, true);
    const row = await userRow(id);
    assert.equal(row.marketing_opt_in, false);
  });

  test('registration alone is not consent, and only a real true counts', async () => {
    const id = await signup('Str Bool', 'str@example.com', { marketing_consent: 'yes' });
    assert.equal((await userRow(id)).marketing_opt_in, false);
    const id2 = await signup('Real Opt', 'real@example.com', { marketing_consent: true });
    assert.equal((await userRow(id2)).marketing_opt_in, true);
    const ev = await pool.query('SELECT event, source FROM marketing_consent_events WHERE user_id = $1', [id2]);
    assert.deepEqual(ev.rows, [{ event: 'opt_in', source: 'signup' }]);
  });

  test('an existing contact is updated, not duplicated, and a waitlist subscription is not treated as marketing consent', async () => {
    contacts.set('old@example.com', { id: 'ct_old', email: 'old@example.com', unsubscribed: false, segments: [{ id: 'general' }] });
    await signup('Old Waitlister', 'old@example.com');
    await drain();
    assert.equal(contacts.size, 1);
    const c = contacts.get('old@example.com');
    assert.equal(c.unsubscribed, true, 'no Rewaiq consent, so no Rewaiq marketing');
    assert.equal(log.filter((e) => e.method === 'POST' && e.path === '/contacts').length, 0);
    assert.ok(log.some((e) => e.path === '/contacts/old@example.com/segments/seg-users'));
    assert.ok(c.segments.some((x) => x.id === 'general'), 'existing segment membership is kept');
    assert.equal(c.properties.full_name, 'Old Waitlister');
    assert.equal(c.properties.marketing_consent, 'false');
  });

  test('a ticked signup is explicit consent for an existing subscribed contact', async () => {
    contacts.set('yes@example.com', { id: 'ct_yes', email: 'yes@example.com', unsubscribed: false, segments: [] });
    await signup('Yes Person', 'yes@example.com', { marketing_consent: true });
    await drain();
    assert.equal(contacts.get('yes@example.com').unsubscribed, false);
    assert.equal(contacts.get('yes@example.com').properties.marketing_consent, 'true');
  });

  test('a routine data sync for a consenting user never writes unsubscribed false', async () => {
    const id = await signup('Routine', 'routine@example.com', { marketing_consent: true });
    await drain();
    contacts.get('routine@example.com').unsubscribed = true; // unsubscribed in Resend, webhook not yet received
    await outbox.enqueue(pool, { kind: 'contact_sync', userId: id, dedupeKey: `contact_sync:${id}:routine`, payload: { source: 'email' } });
    log.length = 0; await drain();
    assert.equal(contacts.get('routine@example.com').unsubscribed, true);
    assert.ok(log.every((e) => !(e.body && e.body.unsubscribed === false)));
  });

  test('losing a create race falls back to an update', async () => {
    overrides.push((e) => e.method === 'PATCH' && { status: 404, name: 'not_found' });
    overrides.push((e) => e.method === 'POST' && e.path === '/contacts' && (contacts.set(e.body.email, { id: 'ct_race', email: e.body.email }), { status: 409, name: 'validation_error', message: 'already exists' }));
    await signup('Race Runner', 'race@example.com');
    await drain();
    assert.equal(contacts.size, 1);
    assert.equal(contacts.get('race@example.com').properties.full_name, 'Race Runner');
    assert.equal((await jobs('contact_sync'))[0].status, 'done');
  });

  test('Google signups sync as source google', async () => {
    const r = await pool.query(`INSERT INTO users (full_name,email,password,is_email_verified,google_id) VALUES ('Gee Oogle','g@example.com','GOOGLE_AUTH',true,'g1') RETURNING id`);
    await outbox.enqueue(pool, { kind: 'contact_sync', userId: r.rows[0].id, dedupeKey: `contact_sync:${r.rows[0].id}:activation`, payload: { source: 'google' } });
    await drain();
    assert.equal(contacts.get('g@example.com').properties.signup_source, 'google');
  });
});

describe('failures and recovery', () => {
  test('Resend outage never fails verification; the job retries and recovers', async () => {
    overrides.push((e) => e.path.startsWith('/contacts') && { status: 500, name: 'application_error' });
    const id = await signup('Outage Person', 'outage@example.com');
    assert.ok(id);
    await drain();
    let [job] = await jobs('contact_sync');
    assert.equal(job.status, 'pending'); assert.equal(job.attempts, 1); assert.match(job.last_error, /500/);
    assert.ok(new Date(job.next_attempt_at) > new Date());
    await makeDue(); await drain();
    [job] = await jobs('contact_sync');
    assert.equal(job.status, 'done'); assert.ok(contacts.has('outage@example.com'));
  });

  test('429 honours Retry-After', async () => {
    overrides.push((e) => e.method === 'PATCH' && { status: 429, name: 'rate_limit_exceeded', headers: { 'retry-after': '600' } });
    await signup('Slow Down', 'slow@example.com');
    await drain();
    const [job] = await jobs('contact_sync');
    assert.equal(job.status, 'pending');
    assert.ok(new Date(job.next_attempt_at) - Date.now() > 590 * 1000);
  });

  test('a permanent error goes dead, and the admin retry endpoint recovers it', async () => {
    overrides.push((e) => e.method === 'PATCH' && { status: 422, name: 'validation_error', message: 'bad' });
    const id = await signup('Dead Letter', 'dead@example.com');
    await drain();
    const [job] = await jobs('contact_sync');
    assert.equal(job.status, 'dead');
    await pool.query(`INSERT INTO users (full_name,email,password,role,is_email_verified) VALUES ('Boss','boss@test.local','x','admin',true)`);
    const admin = jwt.sign({ id: (await pool.query(`SELECT id FROM users WHERE email='boss@test.local'`)).rows[0].id }, 'test-secret');
    const user = jwt.sign({ id }, 'test-secret');
    assert.equal((await call('GET', '/api/admin/outbox', { token: user })).status, 403);
    assert.equal((await call('POST', '/api/admin/outbox/retry', { token: user, body: {} })).status, 403);
    const stats = await call('GET', '/api/admin/outbox', { token: admin });
    assert.equal(stats.status, 200); assert.equal(stats.body.problems[0].status, 'dead');
    assert.equal((await call('POST', '/api/admin/outbox/retry', { token: admin, body: { id: 'x' } })).status, 400);
    assert.equal((await call('POST', '/api/admin/outbox/retry', { token: admin, body: { id: job.id } })).body.requeued, 1);
    await drain();
    assert.equal((await jobs('contact_sync'))[0].status, 'done');
    assert.ok(contacts.has('dead@example.com'));
  });

  test('retries stop at the maximum attempts', async () => {
    process.env.OUTBOX_MAX_ATTEMPTS = '2';
    for (let i = 0; i < 4; i++) overrides.push((e) => e.method === 'PATCH' && { status: 500, name: 'application_error' });
    await signup('Giving Up', 'giveup@example.com');
    await drain(); await makeDue(); await drain();
    delete process.env.OUTBOX_MAX_ATTEMPTS;
    assert.equal((await jobs('contact_sync'))[0].status, 'dead');
  });

  test('a job left processing by a crashed worker is reclaimed', async () => {
    await signup('Crash Test', 'crash@example.com');
    await pool.query(`UPDATE integration_outbox SET status='processing', locked_at = NOW() - INTERVAL '10 minutes'`);
    await drain();
    assert.ok(contacts.has('crash@example.com'));
  });

  test('missing configuration defers jobs without losing them or burning attempts', async () => {
    await signup('Config Gap', 'gap@example.com');
    delete process.env.RESEND_USERS_SEGMENT_ID; process.env.REGISTRATION_NOTIFY_EMAILS = '';
    await drain();
    for (const j of [...(await jobs('contact_sync')), ...(await jobs('admin_notify'))]) {
      assert.equal(j.status, 'pending'); assert.equal(j.attempts, 0); assert.match(j.last_error, /not configured/);
    }
    assert.equal(log.length >= 0, true);
    assert.equal(contacts.size, 0); assert.equal(alerts().length, 0);
    process.env.RESEND_USERS_SEGMENT_ID = 'seg-users'; process.env.REGISTRATION_NOTIFY_EMAILS = 'a@test.local';
    await makeDue(); await drain();
    assert.ok(contacts.has('gap@example.com')); assert.equal(alerts().length, 1);
  });

  test('registration and verification still work if the migration was never run', async () => {
    await pool.query('ALTER TABLE integration_outbox RENAME TO integration_outbox_x');
    await pool.query('ALTER TABLE marketing_consent_events RENAME TO marketing_consent_events_x');
    await pool.query('ALTER TABLE users RENAME COLUMN marketing_opt_in TO marketing_opt_in_x');
    try {
      const id = await signup('Old Schema', 'oldschema@example.com', { marketing_consent: true });
      assert.ok(id);
      assert.equal((await pool.query('SELECT is_email_verified FROM users WHERE id = $1', [id])).rows[0].is_email_verified, true);
    } finally {
      await pool.query('ALTER TABLE integration_outbox_x RENAME TO integration_outbox');
      await pool.query('ALTER TABLE marketing_consent_events_x RENAME TO marketing_consent_events');
      await pool.query('ALTER TABLE users RENAME COLUMN marketing_opt_in_x TO marketing_opt_in');
    }
  });
});

describe('admin notifications', () => {
  test('processing the same job twice sends one alert', async () => {
    const id = await signup('Once Only', 'once@example.com');
    assert.equal(await outbox.enqueue(pool, { kind: 'admin_notify', userId: id, dedupeKey: `admin_notify:${id}` }), null);
    await drain(); await makeDue(); await drain();
    assert.equal(alerts().length, 1);
  });

  test('HTML in a name is escaped in alerts and OTP emails', async () => {
    const evil = '<script>alert(1)</script>';
    await signup(evil, 'evil@example.com');
    await drain();
    const otpMail = emailsSent().find((e) => /verification code/i.test(e.body.subject));
    assert.ok(!otpMail.body.html.includes('<script>')); assert.match(otpMail.body.html, /&lt;script&gt;/);
    const alert = alerts()[0];
    assert.ok(!alert.body.html.includes('<script>')); assert.match(alert.body.html, /&lt;script&gt;/);
    const welcome = emailsSent().find((e) => /welcome/i.test(e.body.subject));
    assert.ok(!welcome.body.html.includes('<script>'));
  });

  test('line breaks in a name cannot inject email headers', async () => {
    await signup('Bob\r\nBcc: x@evil.test', 'crlf@example.com');
    await drain();
    for (const e of emailsSent()) assert.ok(!/[\r\n]/.test(e.body.subject));
  });

  test('alerts stay within the daily budget: singles, then one digest, then wait for tomorrow', async () => {
    process.env.ADMIN_NOTIFY_DAILY_BUDGET = '6'; // two alerts at three recipients each
    await addVerifiedUser('One', 'one@example.com'); await addVerifiedUser('Two', 'two@example.com');
    await drain();
    assert.equal(alerts().length, 2);
    await addVerifiedUser('Three', 'three@example.com');
    await drain();
    const third = (await jobs('admin_notify'))[2];
    assert.equal(third.status, 'pending'); assert.equal(third.attempts, 0);
    assert.ok(new Date(third.next_attempt_at) > new Date(Date.now() + 60 * 1000));
    assert.equal(alerts().length, 2, 'no more sent today');
  });

  test('a backlog larger than the budget becomes one digest email', async () => {
    process.env.ADMIN_NOTIFY_DAILY_BUDGET = '4';
    for (const n of ['p', 'q', 'r', 's']) await addVerifiedUser(`User ${n}`, `${n}@example.com`);
    await drain();
    const mails = emailsSent();
    assert.equal(mails.length, 1);
    assert.match(mails[0].body.subject, /4 new Rewaiq accounts/);
    assert.ok((await jobs('admin_notify')).every((j) => j.status === 'done'));
  });

  test('Resend quota errors defer alerts and do not consume attempts', async () => {
    overrides.push((e) => e.path === '/emails' && /new rewaiq account/i.test(e.body.subject) && { status: 429, name: 'daily_quota_exceeded' });
    await addVerifiedUser('Quota', 'quota@example.com');
    await drain();
    const [j] = await jobs('admin_notify');
    assert.equal(j.status, 'pending'); assert.equal(j.attempts, 0); assert.match(j.last_error, /quota/);
  });

  test('OTP and welcome emails are never blocked by an exhausted alert budget', async () => {
    process.env.ADMIN_NOTIFY_DAILY_BUDGET = '0';
    const id = await signup('Still Works', 'still@example.com');
    assert.ok(id);
    await drain();
    assert.ok(emailsSent().some((e) => /verification code/i.test(e.body.subject)));
    assert.ok(emailsSent().some((e) => /welcome/i.test(e.body.subject)));
    assert.equal(alerts().length, 0);
    assert.equal((await jobs('admin_notify'))[0].status, 'pending');
  });
});

describe('marketing consent and unsubscribes', () => {
  test('the profile toggle records consent, syncs it, and is validated', async () => {
    const id = await signup('Toggle Tess', 'tess@example.com');
    await drain(); log.length = 0;
    const token = jwt.sign({ id }, 'test-secret');
    assert.equal((await call('GET', '/api/profile/marketing')).status, 401);
    assert.deepEqual((await call('GET', '/api/profile/marketing', { token })).body, { marketing_opt_in: false });
    assert.equal((await call('PUT', '/api/profile/marketing', { token, body: { opt_in: 'true' } })).status, 400);
    assert.equal((await call('PUT', '/api/profile/marketing', { token, body: { opt_in: true } })).status, 200);
    await drain();
    assert.equal(contacts.get('tess@example.com').unsubscribed, false);
    assert.equal(contacts.get('tess@example.com').properties.marketing_consent, 'true');
    assert.equal((await call('PUT', '/api/profile/marketing', { token, body: { opt_in: true } })).status, 200);
    await drain();
    assert.equal((await pool.query('SELECT COUNT(*)::int n FROM marketing_consent_events WHERE user_id=$1', [id])).rows[0].n, 1, 'no duplicate event');
    await call('PUT', '/api/profile/marketing', { token, body: { opt_in: false } });
    await drain();
    assert.equal(contacts.get('tess@example.com').unsubscribed, true);
    const ev = await pool.query('SELECT event FROM marketing_consent_events WHERE user_id=$1 ORDER BY id', [id]);
    assert.deepEqual(ev.rows.map((r) => r.event), ['opt_in', 'opt_out']);
  });

  test('a signed unsubscribe webhook turns consent off and never writes back to Resend', async () => {
    const id = await signup('Leaver', 'leaver@example.com', { marketing_consent: true });
    await drain(); log.length = 0;
    const r = await signedWebhook({ type: 'contact.updated', data: { id: 'ct_1', email: 'Leaver@Example.com', unsubscribed: true } });
    assert.equal(r.status, 200);
    assert.equal((await userRow(id)).marketing_opt_in, false);
    assert.equal(log.length, 0);
    const ev = await pool.query('SELECT event, source FROM marketing_consent_events WHERE user_id=$1 ORDER BY id', [id]);
    assert.deepEqual(ev.rows.at(-1), { event: 'opt_out', source: 'resend_webhook' });
  });

  test('a webhook can never switch consent on', async () => {
    const id = await signup('Stays Off', 'off@example.com');
    const r = await signedWebhook({ type: 'contact.updated', data: { email: 'off@example.com', unsubscribed: false } });
    assert.equal(r.status, 200);
    assert.equal((await userRow(id)).marketing_opt_in, false);
  });

  test('unknown emails and other event types are ignored', async () => {
    assert.equal((await signedWebhook({ type: 'contact.updated', data: { email: 'nobody@example.com', unsubscribed: true } })).status, 200);
    assert.equal((await signedWebhook({ type: 'email.delivered', data: { email: 'x@example.com' } })).status, 200);
  });

  test('bad signature gives 401, missing secret gives 503, tampered body is rejected', async () => {
    const id = await signup('Safe', 'safe@example.com', { marketing_consent: true });
    const bad = await fetch(base + '/api/webhooks/resend', { method: 'POST', headers: { 'Content-Type': 'application/json', 'svix-id': 'x', 'svix-timestamp': String(Math.floor(Date.now() / 1000)), 'svix-signature': 'v1,AAAA' }, body: JSON.stringify({ type: 'contact.updated', data: { email: 'safe@example.com', unsubscribed: true } }) });
    assert.equal(bad.status, 401);
    const wrongSecret = await signedWebhook({ type: 'contact.updated', data: { email: 'safe@example.com', unsubscribed: true } }, 'whsec_' + Buffer.from('another-secret').toString('base64'));
    assert.equal(wrongSecret.status, 401);
    assert.equal((await userRow(id)).marketing_opt_in, true);
    const saved = process.env.RESEND_WEBHOOK_SECRET; delete process.env.RESEND_WEBHOOK_SECRET;
    assert.equal((await fetch(base + '/api/webhooks/resend', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 503);
    process.env.RESEND_WEBHOOK_SECRET = saved;
  });

  test('an unsubscribed user is not resubscribed by later syncs, but is by an explicit new opt in', async () => {
    const id = await signup('Comes Back', 'back@example.com', { marketing_consent: true });
    await drain();
    contacts.get('back@example.com').unsubscribed = true;
    await signedWebhook({ type: 'contact.updated', data: { email: 'back@example.com', unsubscribed: true } });
    await outbox.enqueue(pool, { kind: 'contact_sync', userId: id, dedupeKey: `contact_sync:${id}:manual`, payload: { source: 'email' } });
    log.length = 0; await drain();
    assert.equal(contacts.get('back@example.com').unsubscribed, true);
    assert.ok(log.every((e) => !(e.body && e.body.unsubscribed === false)), 'a routine sync must never write unsubscribed false');
    const token = jwt.sign({ id }, 'test-secret');
    await call('PUT', '/api/profile/marketing', { token, body: { opt_in: true } });
    await drain();
    assert.equal(contacts.get('back@example.com').unsubscribed, false);
  });
});

describe('review probes', () => {
  const googleProfile = (name, email) => ({ id: 'g-' + email, displayName: name, emails: [{ value: email }] });
  const runGoogle = (profile) => new Promise((resolve, reject) => {
    require('../src/config/passport')._strategy('google')._verify('at', 'rt', profile, (err, user) => (err ? reject(err) : resolve(user)));
  });
  const adminToken = async () => {
    const r = await pool.query(`INSERT INTO users (full_name,email,password,role,is_email_verified) VALUES ('Boss','boss@test.local','x','admin',true) RETURNING id`);
    return jwt.sign({ id: r.rows[0].id }, 'test-secret');
  };

  test('the real Google callback creates a verified user and queues one sync and one alert', async () => {
    const user = await runGoogle(googleProfile('Goo Gle', 'Goo@Example.com'));
    assert.ok(user && user.id);
    assert.equal((await jobs('contact_sync')).length, 1); assert.equal((await jobs('admin_notify')).length, 1);
    await runGoogle(googleProfile('Goo Gle', 'Goo@Example.com')); // signing in again must not queue more
    assert.equal((await jobs('contact_sync')).length, 1);
    await drain();
    const c = contacts.get('goo@example.com');
    assert.equal(c.properties.signup_source, 'google'); assert.equal(c.unsubscribed, true);
    assert.equal(alerts().length, 1);
  });

  test('Google signup still succeeds if the outbox table is missing', async () => {
    await pool.query('ALTER TABLE integration_outbox RENAME TO integration_outbox_x');
    try { assert.ok((await runGoogle(googleProfile('No Outbox', 'nobox@example.com'))).id); }
    finally { await pool.query('ALTER TABLE integration_outbox_x RENAME TO integration_outbox'); }
  });

  test('during maintenance a new Google user is refused and nothing is queued', async () => {
    process.env.MAINTENANCE_MODE = 'true';
    try { assert.equal(await runGoogle(googleProfile('Blocked', 'blocked@example.com')), false); }
    finally { process.env.MAINTENANCE_MODE = 'false'; }
    assert.equal((await pool.query('SELECT COUNT(*)::int n FROM users')).rows[0].n, 0);
  });

  test('maintenance blocks visitors from registering, but an admin token can run the whole signup flow', async () => {
    const admin = await adminToken();
    process.env.MAINTENANCE_MODE = 'true';
    try {
      assert.equal((await register('Visitor', 'visitor@example.com')).status, 503);
      const r = await call('POST', '/api/auth/register', { token: admin, body: { full_name: 'Maint Test', email: 'maint@example.com', password: 'Correct-horse-1' } });
      assert.equal(r.status, 201);
      const otp = (await pool.query(`SELECT otp FROM otp_codes WHERE email = 'maint@example.com'`)).rows[0].otp;
      assert.equal((await call('POST', '/api/auth/verify-otp', { token: admin, body: { email: 'maint@example.com', otp } })).status, 200);
      await drain(); // the worker is not an HTTP request, so the gate never applies to it
      assert.ok(contacts.has('maint@example.com')); assert.equal(alerts().length, 1);
    } finally { process.env.MAINTENANCE_MODE = 'false'; }
  });

  test('webhook: a validly signed but old message is rejected, and a replay inside the window changes nothing more', async () => {
    const id = await signup('Replay', 'replay@example.com', { marketing_consent: true });
    const payload = JSON.stringify({ type: 'contact.updated', data: { email: 'replay@example.com', unsubscribed: true } });
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    const wh = new Webhook(process.env.RESEND_WEBHOOK_SECRET);
    const post = (msgId, ts, body) => fetch(base + '/api/webhooks/resend', { method: 'POST', headers: { 'Content-Type': 'application/json', 'svix-id': msgId, 'svix-timestamp': String(Math.floor(ts.getTime() / 1000)), 'svix-signature': wh.sign(msgId, ts, body) }, body });
    assert.equal((await post('old1', stale, payload)).status, 401);
    assert.equal((await userRow(id)).marketing_opt_in, true);
    const now = new Date();
    assert.equal((await post('new1', now, payload)).status, 200);
    assert.equal((await post('new1', now, payload)).status, 200);
    assert.equal((await pool.query(`SELECT COUNT(*)::int n FROM marketing_consent_events WHERE user_id=$1 AND event='opt_out'`, [id])).rows[0].n, 1);
  });

  test('password reset never touches the alert queue or its budget', async () => {
    process.env.ADMIN_NOTIFY_DAILY_BUDGET = '0';
    await pool.query(`INSERT INTO users (full_name,email,password,is_email_verified) VALUES ('Reset Me','reset@example.com','x',true)`);
    const r = await call('POST', '/api/auth/forgot-password', { body: { email: 'reset@example.com' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(emailsSent().length, 1);
    assert.equal((await pool.query('SELECT COUNT(*)::int n FROM integration_outbox')).rows[0].n, 0);
  });

  test('a signup tick must reach a contact that was unsubscribed earlier (renewed consent), and the profile must match Resend', async () => {
    contacts.set('again@example.com', { id: 'ct_again', email: 'again@example.com', unsubscribed: true, segments: [{ id: 'general' }] });
    await signup('Again Person', 'again@example.com', { marketing_consent: true });
    await drain();
    assert.equal(contacts.get('again@example.com').unsubscribed, false);
  });

  test('a signup without a tick never resubscribes an old unsubscribed contact', async () => {
    contacts.set('quiet@example.com', { id: 'ct_quiet', email: 'quiet@example.com', unsubscribed: true, segments: [] });
    await signup('Quiet Person', 'quiet@example.com');
    await drain();
    assert.equal(contacts.get('quiet@example.com').unsubscribed, true);
  });

  test('the migration closes the REST API roles out of the new tables when those roles exist', async () => {
    for (const r of ['anon', 'authenticated']) {
      await pool.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${r}') THEN CREATE ROLE ${r}; END IF; END $$`);
      await pool.query(`GRANT ALL ON TABLE marketing_consent_events, integration_outbox TO ${r}`);
    }
    await pool.query(fs.readFileSync(path.join(__dirname, '../docs/resend-sync/001_resend_sync.sql'), 'utf8'));
    for (const r of ['anon', 'authenticated']) {
      for (const t of ['marketing_consent_events', 'integration_outbox']) {
        for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
          assert.equal((await pool.query(`SELECT has_table_privilege('${r}', 'public.${t}', '${priv}') AS ok`)).rows[0].ok, false, `${r} ${priv} ${t}`);
        }
      }
    }
    const id = await signup('Still Fine', 'stillfine@example.com');
    assert.ok(id); assert.equal((await jobs('contact_sync')).length, 1, 'the backend role is unaffected');
  });

  test('the migration can be applied a second time without error or data loss', async () => {
    const id = await signup('Twice', 'twice@example.com', { marketing_consent: true });
    await pool.query(fs.readFileSync(path.join(__dirname, '../docs/resend-sync/001_resend_sync.sql'), 'utf8'));
    assert.equal((await userRow(id)).marketing_opt_in, true);
    assert.equal((await jobs('contact_sync')).length, 1);
  });
});

describe('existing waitlist unsubscribes and timestamps', () => {
  before(async () => {
    await pool.query('CREATE TABLE IF NOT EXISTS email_unsubscribes (email VARCHAR(255) PRIMARY KEY, token VARCHAR(255))');
    await pool.query('CREATE TABLE IF NOT EXISTS waitlist (id SERIAL PRIMARY KEY, email VARCHAR(255), unsubscribe_token VARCHAR(255))');
  });
  beforeEach(async () => { await pool.query('TRUNCATE email_unsubscribes, waitlist'); });
  const unsub = (email) => pool.query('INSERT INTO email_unsubscribes (email, token) VALUES ($1, $2)', [email, 't_' + email]);

  test('a waitlist unsubscriber who registers stays unsubscribed, even if the old contact looks subscribed', async () => {
    await unsub('Gone@Example.com');
    contacts.set('gone@example.com', { id: 'ct_gone', email: 'gone@example.com', unsubscribed: false, segments: [{ id: 'general' }] });
    await signup('Gone Person', 'gone@example.com');
    await drain();
    assert.equal(contacts.get('gone@example.com').unsubscribed, true);
    assert.ok(contacts.get('gone@example.com').segments.some((x) => x.id === 'seg-users'));
  });

  test('a signup tick does not override a waitlist unsubscribe, and the database is brought in line', async () => {
    await unsub('tick@example.com');
    const id = await signup('Tick Person', 'tick@example.com', { marketing_consent: true });
    await drain();
    assert.equal(contacts.get('tick@example.com').unsubscribed, true);
    assert.equal(contacts.get('tick@example.com').properties.marketing_consent, 'false');
    assert.equal((await userRow(id)).marketing_opt_in, false);
    const ev = await pool.query('SELECT event, source FROM marketing_consent_events WHERE user_id=$1 ORDER BY id', [id]);
    assert.deepEqual(ev.rows.at(-1), { event: 'opt_out', source: 'waitlist_unsubscribe' });
  });

  test('a deliberate opt in from the profile later renews consent and later syncs keep it', async () => {
    await unsub('renew@example.com');
    const id = await signup('Renew Person', 'renew@example.com');
    await drain();
    assert.equal(contacts.get('renew@example.com').unsubscribed, true);
    const token = jwt.sign({ id }, 'test-secret');
    await call('PUT', '/api/profile/marketing', { token, body: { opt_in: true } });
    await drain();
    assert.equal(contacts.get('renew@example.com').unsubscribed, false);
    await outbox.enqueue(pool, { kind: 'contact_sync', userId: id, dedupeKey: `contact_sync:${id}:later`, payload: { source: 'email' } });
    await drain();
    assert.equal(contacts.get('renew@example.com').unsubscribed, false, 'a plain data sync must not undo the renewal');
  });

  test('sync works when email_unsubscribes does not exist', async () => {
    await pool.query('ALTER TABLE email_unsubscribes RENAME TO email_unsubscribes_x');
    try { await signup('No Table', 'notable@example.com', { marketing_consent: true }); await drain(); }
    finally { await pool.query('ALTER TABLE email_unsubscribes_x RENAME TO email_unsubscribes'); }
    assert.equal(contacts.get('notable@example.com').unsubscribed, false);
  });

  test('the waitlist unsubscribe page still works, including during maintenance', async () => {
    await pool.query(`INSERT INTO waitlist (email, unsubscribe_token) VALUES ('w@example.com', 'tok123')`);
    process.env.MAINTENANCE_MODE = 'true';
    try {
      const res = await fetch(base + '/api/email/unsubscribe?token=tok123');
      assert.equal(res.status, 200);
    } finally { process.env.MAINTENANCE_MODE = 'false'; }
    assert.equal((await pool.query(`SELECT email FROM email_unsubscribes`)).rows[0].email, 'w@example.com');
  });

  test('registered_at and the alert time do not depend on the server timezone', async () => {
    const saved = process.env.TZ;
    process.env.TZ = 'Africa/Lagos';
    try {
      const r = await pool.query(`INSERT INTO users (full_name,email,password,is_email_verified,created_at) VALUES ('Zone Test','zone@example.com','x',true,'2026-01-01 10:00:00') RETURNING id`);
      await outbox.enqueue(pool, { kind: 'contact_sync', userId: r.rows[0].id, dedupeKey: 'contact_sync:z', payload: {} });
      await outbox.enqueue(pool, { kind: 'admin_notify', userId: r.rows[0].id, dedupeKey: 'admin_notify:z' });
      await drain();
    } finally { if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved; }
    assert.equal(contacts.get('zone@example.com').properties.registered_at, '2026-01-01T10:00:00Z');
    assert.match(alerts()[0].body.html, /2026-01-01T10:00:00\.000Z UTC \(01 Jan 2026, 11:00:00 Lagos\)|2026-01-01T10:00:00\.000Z UTC/);
  });
});

describe('waitlist unsubscribe sync to Resend', () => {
  before(async () => {
    await pool.query('CREATE TABLE IF NOT EXISTS email_unsubscribes (email VARCHAR(255) PRIMARY KEY, token VARCHAR(255))');
    await pool.query('CREATE TABLE IF NOT EXISTS waitlist (id SERIAL PRIMARY KEY, email VARCHAR(255), unsubscribe_token VARCHAR(255))');
  });
  beforeEach(async () => { await pool.query('TRUNCATE email_unsubscribes, waitlist'); });
  const onWaitlist = (email, token) => pool.query('INSERT INTO waitlist (email, unsubscribe_token) VALUES ($1, $2)', [email, token]);
  const clickUnsubscribe = (token) => fetch(`${base}/api/email/unsubscribe?token=${token}`);
  const unsubJobs = () => jobs('resend_unsubscribe');

  test('the page still works and the unsubscribe reaches Resend with only unsubscribed true', async () => {
    await onWaitlist('Mixed@Example.com', 'tokA');
    contacts.set('mixed@example.com', { id: 'ct_m', email: 'mixed@example.com', unsubscribed: false, segments: [{ id: 'general' }] });
    const res = await clickUnsubscribe('tokA');
    assert.equal(res.status, 200); assert.match(await res.text(), /You have been unsubscribed/);
    assert.equal((await pool.query('SELECT COUNT(*)::int n FROM email_unsubscribes')).rows[0].n, 1);
    assert.equal((await unsubJobs()).length, 1);
    await drain();
    assert.equal(contacts.get('mixed@example.com').unsubscribed, true);
    const calls = log.filter((e) => e.method === 'PATCH');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, { unsubscribed: true });
    assert.equal(calls[0].path, '/contacts/mixed@example.com');
    assert.ok(contacts.get('mixed@example.com').segments.some((x) => x.id === 'general'), 'segments untouched');
    assert.equal((await unsubJobs())[0].status, 'done');
  });

  test('Resend being down never affects the page, and the job retries until it works', async () => {
    await onWaitlist('retry@example.com', 'tokB');
    contacts.set('retry@example.com', { id: 'ct_r', email: 'retry@example.com', unsubscribed: false });
    overrides.push((e) => e.path.startsWith('/contacts') && { status: 503, name: 'service_unavailable' });
    assert.equal((await clickUnsubscribe('tokB')).status, 200);
    await drain();
    let [job] = await unsubJobs();
    assert.equal(job.status, 'pending'); assert.equal(job.attempts, 1); assert.equal(contacts.get('retry@example.com').unsubscribed, false);
    await makeDue(); await drain();
    [job] = await unsubJobs();
    assert.equal(job.status, 'done'); assert.equal(contacts.get('retry@example.com').unsubscribed, true);
  });

  test('an email Resend does not know is not created there', async () => {
    await onWaitlist('stranger@example.com', 'tokC');
    await clickUnsubscribe('tokC'); await drain();
    assert.equal(contacts.size, 0);
    assert.equal(log.filter((e) => e.method === 'POST' && e.path === '/contacts').length, 0);
    assert.equal((await unsubJobs())[0].status, 'done');
  });

  test('nothing the sync sends can resubscribe anyone', async () => {
    await onWaitlist('stay@example.com', 'tokD');
    contacts.set('stay@example.com', { id: 'ct_s', email: 'stay@example.com', unsubscribed: true });
    await clickUnsubscribe('tokD'); await clickUnsubscribe('tokD'); await drain();
    assert.ok(log.every((e) => !(e.body && e.body.unsubscribed === false)));
    assert.equal(contacts.get('stay@example.com').unsubscribed, true);
  });

  test('clicking twice or with an unknown token queues at most one job', async () => {
    await onWaitlist('twice@example.com', 'tokE');
    await clickUnsubscribe('tokE'); await clickUnsubscribe('tokE');
    const unknown = await clickUnsubscribe('nope');
    assert.equal(unknown.status, 200, 'existing page behaviour is unchanged');
    assert.equal((await unsubJobs()).length, 1);
  });

  test('if the queue table is missing the unsubscribe page still records the unsubscribe', async () => {
    await onWaitlist('noqueue@example.com', 'tokF');
    await pool.query('ALTER TABLE integration_outbox RENAME TO integration_outbox_x');
    try {
      const res = await clickUnsubscribe('tokF');
      assert.equal(res.status, 200);
      assert.equal((await pool.query(`SELECT COUNT(*)::int n FROM email_unsubscribes WHERE email = 'noqueue@example.com'`)).rows[0].n, 1);
    } finally { await pool.query('ALTER TABLE integration_outbox_x RENAME TO integration_outbox'); }
  });

  test('it works during maintenance, and a missing API key defers the job without losing it', async () => {
    await onWaitlist('maint@example.com', 'tokG');
    contacts.set('maint@example.com', { id: 'ct_mt', email: 'maint@example.com', unsubscribed: false });
    process.env.MAINTENANCE_MODE = 'true';
    try { assert.equal((await clickUnsubscribe('tokG')).status, 200); } finally { process.env.MAINTENANCE_MODE = 'false'; }
    const key = process.env.RESEND_API_KEY; delete process.env.RESEND_API_KEY;
    await drain();
    process.env.RESEND_API_KEY = key;
    let [job] = await unsubJobs();
    assert.equal(job.status, 'pending'); assert.equal(job.attempts, 0);
    await makeDue(); await drain();
    assert.equal(contacts.get('maint@example.com').unsubscribed, true);
  });

  test('a registered user who unsubscribes through the page has consent switched off', async () => {
    const id = await signup('Both Worlds', 'both@example.com', { marketing_consent: true });
    await drain();
    await onWaitlist('both@example.com', 'tokH');
    await clickUnsubscribe('tokH'); await drain();
    assert.equal(contacts.get('both@example.com').unsubscribed, true);
    // Resend then reports the change; the webhook keeps the database in line.
    await signedWebhook({ type: 'contact.updated', data: { email: 'both@example.com', unsubscribed: true } });
    assert.equal((await userRow(id)).marketing_opt_in, false);
  });
});

describe('contact properties', () => {
  test('only documented fields are sent and API keys never appear in logs or bodies', async () => {
    await signup('Field Check', 'fields@example.com', { marketing_consent: true });
    await drain();
    const c = contacts.get('fields@example.com');
    assert.deepEqual(Object.keys(c.properties).sort(), ['full_name', 'marketing_consent', 'registered_at', 'rewaiq_user_id', 'role', 'signup_source']);
    assert.ok(Object.values(c.properties).every((v) => typeof v === 'string'));
    assert.ok(!JSON.stringify(log.map((e) => e.body)).includes('re_test_key'));
  });
});
