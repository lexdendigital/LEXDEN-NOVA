'use strict';

// Regression tests for the admin-portal hardening:
//   * the admin console is served only to the verified admin (api/admin-console.js);
//   * the admin rule itself (api/admin/guard.js);
//   * CJ supplier endpoints need the admin over HTTP (api/admin/http-gate.js);
//   * the public website contains no admin console code or admin identity
//     (scripts/build-public-site.js, admin/, js/, sw.js);
//   * the admin AI connector only returns codes to known apps (mcp/lib/redirectPolicy.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const guard = require('../api/admin/guard');
const { createAdminConsole, GENERIC_DENIAL } = require('../api/admin-console');
const httpGate = require('../api/admin/http-gate');
const site = require('../scripts/build-public-site');
const redirectPolicy = require('../mcp/lib/redirectPolicy');
const { makeDb } = require('./helpers/fake-db');

const ADMIN = 'owner@example.com';
const ENV = { ADMIN_EMAILS: ADMIN };
const NOW = 1_800_000_000_000;
const nowS = Math.floor(NOW / 1000);

function token(over = {}) {
  return {
    uid: 'admin-uid', email: ADMIN, email_verified: true, auth_time: nowS - 600,
    firebase: { sign_in_provider: 'password' }, ...over,
  };
}

function res() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    send(b) { this.body = b; return this; },
    end() { return this; },
  };
}

function req({ method = 'POST', auth, ip = '203.0.113.9' } = {}) {
  return { method, ip, headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 14) Chrome/120', ...(auth ? { authorization: auth } : {}) } };
}

const BEARER = 'Bearer ' + 'x'.repeat(40);

function setup({ decoded = token(), verifyThrows = false, verifyError = null, claims = {}, projectConfigFails = null, env = ENV, hang = '', stepTimeoutMs = 20000 } = {}) {
  const never = new Promise(() => {});
  const logs = [];
  const db = makeDb();
  const alerts = [];
  const claimWrites = [];
  const projectConfigs = [];
  const auth = {
    projectConfigManager() {
      return { async updateProjectConfig(cfg) { if (projectConfigFails) throw projectConfigFails; projectConfigs.push(cfg); return cfg; } };
    },
    async verifyIdToken(t, checkRevoked) {
      assert.equal(checkRevoked, true, 'revoked sessions must be refused');
      if (hang === 'verify') return never;
      if (verifyError) throw verifyError;
      if (verifyThrows) throw Object.assign(new Error('bad'), { code: 'auth/argument-error' });
      return typeof decoded === 'function' ? decoded(t) : decoded;
    },
    async getUser() { if (hang === 'getUser') return never; return { customClaims: { ...claims } }; },
    async setCustomUserClaims(uid, c) { claimWrites.push({ uid, c }); },
  };
  const ac = createAdminConsole({
    getAuth: () => auth, getDb: () => db, serverTimestamp: () => ({ __ts: true }),
    readBundle: () => 'function adminDashboard(){ /* console */ }',
    sendAlert: (p) => alerts.push(p), now: () => NOW, env, log: (m) => logs.push(m), stepTimeoutMs,
  });
  return { ac, db, alerts, claimWrites, projectConfigs, logs };
}

// ---------------------------------------------------------------- guard

test('guard: only a verified admin, signed in with the password, recently, passes', () => {
  const ok = (over, env = ENV) => guard.assessConsoleToken(token(over), { env, nowSeconds: nowS });
  assert.deepEqual(ok({}), { ok: true, reason: 'ok' });
  assert.equal(ok({ email: 'someone@example.com' }).reason, 'not_admin_email');
  assert.equal(ok({ email: 'OWNER@example.com' }).ok, true, 'email match ignores case');
  assert.equal(ok({ email_verified: false }).reason, 'email_unverified');
  assert.equal(ok({ firebase: { sign_in_provider: 'google.com' } }).reason, 'not_password_sign_in');
  assert.equal(ok({ firebase: { sign_in_provider: 'custom' } }).reason, 'not_password_sign_in');
  assert.equal(ok({ auth_time: nowS - 13 * 3600 }).reason, 'session_too_old');
  assert.equal(ok({ auth_time: nowS - 13 * 3600 }, { ...ENV, ADMIN_SESSION_MAX_HOURS: '24' }).ok, true);
  assert.equal(ok({ auth_time: nowS + 3600 }).reason, 'auth_time_in_future');
  assert.equal(ok({ auth_time: undefined }).reason, 'no_auth_time');
  assert.equal(ok({}, { ...ENV, ADMIN_ALLOWED_UIDS: 'other-uid' }).reason, 'uid_not_pinned');
  assert.equal(ok({}, { ...ENV, ADMIN_ALLOWED_UIDS: 'other-uid, admin-uid' }).ok, true);
  assert.equal(ok({}, { ...ENV, ADMIN_REQUIRE_MFA: '1' }).reason, 'mfa_required');
  assert.equal(ok({ firebase: { sign_in_provider: 'password', sign_in_second_factor: 'totp' } }, { ...ENV, ADMIN_REQUIRE_MFA: '1' }).ok, true);
  assert.equal(guard.assessConsoleToken(null).ok, false);
});

test('guard: every admin API now needs a VERIFIED admin email', () => {
  assert.equal(guard.isVerifiedAdminToken(token(), ENV), true);
  assert.equal(guard.isVerifiedAdminToken(token({ email_verified: false }), ENV), false);
  assert.equal(guard.isVerifiedAdminToken(token({ email_verified: 'true' }), ENV), false);
  assert.equal(guard.isVerifiedAdminToken(token({ email: 'x@example.com' }), ENV), false);
  for (const file of ['api/affiliate/shared.js', 'api/creator/shared.js', 'api/admin-payment-mode.js']) {
    assert.match(fs.readFileSync(path.join(ROOT, file), 'utf8'), /isVerifiedAdminToken\(decoded\)/, file);
  }
});

test('guard: only well-formed bearer tokens are read', () => {
  assert.equal(guard.bearerToken({ headers: {} }), null);
  assert.equal(guard.bearerToken({ headers: { authorization: 'Basic abc' } }), null);
  assert.equal(guard.bearerToken({ headers: { authorization: 'Bearer short' } }), null);
  assert.equal(guard.bearerToken({ headers: { authorization: BEARER } }), 'x'.repeat(40));
});

// ---------------------------------------------------------------- console endpoint

test('admin console: refused without a sign-in, and nothing of the console is sent', async () => {
  const { ac } = setup();
  const r = res();
  await ac.consoleBundle(req({ method: 'GET' }), r);
  assert.equal(r.statusCode, 401);
  assert.equal(r.body.error, GENERIC_DENIAL);
  assert.doesNotMatch(JSON.stringify(r.body), /adminDashboard/);
  assert.equal(r.headers['cache-control'], 'no-store, max-age=0');
});

test('admin console: a forged or expired token is refused', async () => {
  const { ac, db } = setup({ verifyThrows: true });
  const r = res();
  await ac.consoleBundle(req({ method: 'GET', auth: BEARER }), r);
  assert.equal(r.statusCode, 401);
  assert.ok(Object.values(db._store.adminAccessLog || {}).some((e) => e.reason === 'bad_token'), 'refusal is logged');
});

test('admin console: a real but non-admin account gets the same refusal (no hint which part failed)', async () => {
  for (const over of [{ email: 'shopper@example.com' }, { email_verified: false }, { firebase: { sign_in_provider: 'google.com' } }]) {
    const { ac } = setup({ decoded: token(over) });
    const r = res();
    await ac.consoleBundle(req({ method: 'GET', auth: BEARER }), r);
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.error, GENERIC_DENIAL);
    assert.equal(r.body.code, 'DENIED');
    assert.equal(typeof r.body, 'object');
  }
});

test('admin console: an old admin sign-in must sign in again', async () => {
  const { ac } = setup({ decoded: token({ auth_time: nowS - 20 * 3600 }) });
  const r = res();
  await ac.consoleBundle(req({ method: 'GET', auth: BEARER }), r);
  assert.equal(r.statusCode, 401);
  assert.equal(r.body.code, 'SIGN_IN_AGAIN');
});

test('admin console: the verified admin receives the console, never cached', async () => {
  const { ac } = setup();
  const r = res();
  await ac.consoleBundle(req({ method: 'GET', auth: BEARER }), r);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /adminDashboard/);
  assert.match(r.headers['content-type'], /javascript/);
  assert.equal(r.headers['cache-control'], 'no-store, max-age=0');
  assert.match(r.headers.vary, /Authorization/);
  const post = res();
  await ac.consoleBundle(req({ method: 'POST', auth: BEARER }), post);
  assert.equal(post.statusCode, 405);
});

test('admin console: repeated failures from one address are locked out', async () => {
  const { ac } = setup({ decoded: token({ email: 'stranger@example.com' }) });
  for (let i = 0; i < 8; i++) await ac.session(req({ auth: BEARER }), res());
  const r = res();
  await ac.session(req({ auth: BEARER }), r);
  assert.equal(r.statusCode, 429);
  const other = res();
  await ac.session(req({ auth: BEARER, ip: '198.51.100.7' }), other);
  assert.equal(other.statusCode, 403, 'other addresses are not affected');
});

test('review #4: the real admin still gets in from an address someone else pushed into the slow-down', async () => {
  // Tokens starting with "A" are the admin's; anything else is a stranger's.
  const ADMIN_BEARER = 'Bearer ' + 'A'.repeat(40);
  const { ac } = setup({ decoded: (t) => (t.startsWith('A') ? token() : token({ email: 'stranger@example.com' })) });
  for (let i = 0; i < 12; i++) await ac.session(req({ auth: BEARER }), res());
  const stranger = res();
  await ac.session(req({ auth: BEARER }), stranger);
  assert.equal(stranger.statusCode, 429, 'the stranger is slowed down');
  const admin = res();
  await ac.consoleBundle(req({ method: 'GET', auth: ADMIN_BEARER }), admin);
  assert.equal(admin.statusCode, 200, 'the admin is not locked out by someone sharing the address');
});

test('review #4: requests with no sign-in are refused but do not lock anyone out', async () => {
  const { ac } = setup();
  for (let i = 0; i < 30; i++) {
    const r = res();
    await ac.consoleBundle(req({ method: 'GET' }), r);
    assert.equal(r.statusCode, 401);
  }
  const admin = res();
  await ac.consoleBundle(req({ method: 'GET', auth: BEARER }), admin);
  assert.equal(admin.statusCode, 200);
});

test('review #4: a passing fault fetching Google keys is a 503, not "wrong password", and is not counted', async () => {
  const { ac, db } = setup({ verifyError: Object.assign(new Error('fetch failed: ECONNRESET'), { code: 'app/network-error' }) });
  for (let i = 0; i < 12; i++) {
    const r = res();
    await ac.consoleBundle(req({ method: 'GET', auth: BEARER }), r);
    assert.equal(r.statusCode, 503);
    assert.equal(r.body.code, 'TRY_AGAIN');
  }
  assert.equal(Object.keys(db._store.adminAccessLog || {}).length, 0, 'not logged as a refusal');
  assert.equal(guard.isTokenProblem(Object.assign(new Error('Firebase ID token has expired.'), { code: 'auth/id-token-expired' })), true);
  assert.equal(guard.isTokenProblem(Object.assign(new Error('x'), { code: 'auth/id-token-revoked' })), true);
  assert.equal(guard.isTokenProblem(new Error('getaddrinfo ENOTFOUND www.googleapis.com')), false);
  // The browser gate treats it as "try again", never as a wrong password.
  const gate = fs.readFileSync(path.join(ROOT, 'admin/gate.js'), 'utf8');
  assert.match(gate, /if\(r\.status === 401 \|\| r\.status === 403\)/);
});

test('review #8: the failure list and the access log cannot be flooded', async () => {
  const { ac, db } = setup({ verifyThrows: true });
  for (let i = 0; i < 20; i++) await ac.consoleBundle(req({ method: 'GET', auth: BEARER }), res());
  const logged = Object.values(db._store.adminAccessLog || {}).filter((e) => e.reason === 'bad_token').length;
  assert.ok(logged <= 4, `only a few refusals per address are logged (got ${logged})`);
  for (let i = 0; i < 5100; i++) await ac.consoleBundle(req({ method: 'GET', auth: BEARER, ip: `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}` }), res());
  assert.ok(ac._failures.size <= 5000, `tracked addresses stay bounded (got ${ac._failures.size})`);
});

test('review #7: the session limit comes from the server and a bad setting cannot lock the admin out', async () => {
  assert.equal(guard.maxSessionSeconds({ ADMIN_SESSION_MAX_HOURS: '0.0001' }), 12 * 3600);
  assert.equal(guard.maxSessionSeconds({ ADMIN_SESSION_MAX_HOURS: '2' }), 2 * 3600);
  assert.equal(guard.maxSessionSeconds({ ADMIN_SESSION_MAX_HOURS: 'abc' }), 12 * 3600);
  const { ac } = setup({ env: { ...ENV, ADMIN_SESSION_MAX_HOURS: '2' } });
  const r = res();
  await ac.consoleBundle(req({ method: 'GET', auth: BEARER }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(Number(r.headers['x-nova-session-expires']), (nowS - 600 + 7200) * 1000);
  assert.match(r.headers['access-control-expose-headers'], /X-Nova-Session-Expires/);
  const gate = fs.readFileSync(path.join(ROOT, 'admin/gate.js'), 'utf8');
  assert.match(gate, /r\.headers\.get\('x-nova-session-expires'\)/);
  assert.match(gate, /window\.__adminGate && window\.__adminGate\.expiresAt/);
});

test('review #9: every console opening is logged once per sign-in', async () => {
  const { ac, db } = setup();
  for (let i = 0; i < 3; i++) await ac.consoleBundle(req({ method: 'GET', auth: BEARER }), res());
  const opened = Object.values(db._store.adminAccessLog || {}).filter((e) => e.outcome === 'console_opened');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].uid, 'admin-uid');
});

test('review #9: a server fault on an admin tool is reported as such, not as "sign in"', async () => {
  const handler = async (q, r) => r.status(200).json({ ok: true });
  for (const status of [500, 503]) {
    const gated = httpGate.adminOnly(handler, { requireAdmin: async () => { throw Object.assign(new Error('x'), { status }); } });
    const r = res();
    await gated(req({}), r);
    assert.equal(r.statusCode, 503);
    const auto = httpGate.adminOrAutomation(handler, { env: {}, requireAdmin: async () => { throw Object.assign(new Error('x'), { status }); } });
    const r2 = res();
    await auto(req({}), r2);
    assert.equal(r2.statusCode, 503);
  }
});

test('review #6: admin save/delete helpers are no longer in the public files', () => {
  const pub = ['js/state.js', 'js/support.js', 'js/core.js', 'js/firebase.js', 'admin/gate.js'].map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');
  for (const name of ['pushProductsToCloud', 'pushSettingsToCloud', 'deleteReviewFromCloud', 'notifyNewFeedPost', 'cjApiPost', 'cjBackendUrl', 'explainCloudError']) {
    assert.doesNotMatch(pub, new RegExp(`function ${name}\\(`), `${name} must not be defined in public code`);
  }
  const consoleSrc = fs.readFileSync(path.join(ROOT, 'admin-console/admin.js'), 'utf8');
  for (const name of ['pushProductsToCloud', 'pushSettingsToCloud', 'deleteReviewFromCloud', 'notifyNewFeedPost', 'cjApiPost', 'cjBackendUrl']) {
    assert.match(consoleSrc, new RegExp(`function ${name}\\(`), `${name} now lives in the console`);
  }
});

test('pages workflow fails loudly when it cannot read the Pages setting', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/pages-deploy.yml'), 'utf8');
  assert.match(wf, /::error title=Could not read the GitHub Pages setting::[\s\S]*?exit 1/);
});

// ---------------------------------------------------------------- session endpoint

test('admin session: marks the admin account, logs it and alerts once per sign-in', async () => {
  const { ac, db, alerts, claimWrites } = setup({ claims: { other: 1 } });
  const r = res();
  await ac.session(req({ auth: BEARER }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.refreshToken, true);
  assert.deepEqual(claimWrites, [{ uid: 'admin-uid', c: { other: 1, nova_admin: true } }], 'existing claims are kept');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].to.email, ADMIN);
  assert.equal(alerts[0].templateKey, 'security');
  assert.equal(alerts[0].params.event_type, 'Admin console sign-in');
  assert.match(alerts[0].params.location, /203\.0\.x\.x/, 'address is masked');
  assert.ok(Object.values(db._store.adminAccessLog).some((e) => e.outcome === 'granted'));

  const again = res();
  await ac.session(req({ auth: BEARER }), again);
  assert.equal(again.statusCode, 200);
  assert.equal(alerts.length, 1, 'same sign-in, no second alert');
});

test('admin session: no marker for anyone else, and a stray marker is removed', async () => {
  const { ac, claimWrites } = setup({ decoded: token({ email: 'shopper@example.com', nova_admin: true }), claims: { nova_admin: true, keep: 'x' } });
  const r = res();
  await ac.session(req({ auth: BEARER }), r);
  assert.equal(r.statusCode, 403);
  assert.deepEqual(claimWrites, [{ uid: 'admin-uid', c: { keep: 'x' } }]);
  const get = res();
  await ac.session(req({ method: 'GET', auth: BEARER }), get);
  assert.equal(get.statusCode, 405);
});

test('two-step sign-in switch: verified admin only, TOTP allowed (never forced)', async () => {
  const stranger = setup({ decoded: token({ email: 'shopper@example.com' }) });
  const r1 = res();
  await stranger.ac.mfaSetup(req({ auth: BEARER }), r1);
  assert.equal(r1.statusCode, 403);
  assert.equal(stranger.projectConfigs.length, 0);

  const admin = setup();
  const r2 = res();
  await admin.ac.mfaSetup(req({ auth: BEARER }), r2);
  assert.equal(r2.statusCode, 200);
  assert.deepEqual(admin.projectConfigs, [{ multiFactorConfig: { providerConfigs: [{ state: 'ENABLED', totpProviderConfig: { adjacentIntervals: 5 } }] } }]);
  assert.ok(!('state' in admin.projectConfigs[0].multiFactorConfig), 'project-wide MFA is not made mandatory');

  const blocked = setup({ projectConfigFails: Object.assign(new Error('CONFIGURATION_NOT_FOUND'), { code: 'auth/internal-error' }) });
  const r3 = res();
  await blocked.ac.mfaSetup(req({ auth: BEARER }), r3);
  assert.equal(r3.statusCode, 409);
  assert.equal(r3.body.code, 'NEEDS_IDENTITY_PLATFORM');
  const get = res();
  await admin.ac.mfaSetup(req({ method: 'GET', auth: BEARER }), get);
  assert.equal(get.statusCode, 405);
});

test('server wires the admin console endpoints and rate limits them', () => {
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(server, /app\.all\('\/api\/admin-session', safeHandler\(adminConsole\.sessionHandler\)\)/);
  assert.match(server, /app\.all\('\/api\/admin-console', safeHandler\(adminConsole\.consoleHandler\)\)/);
  assert.match(server, /app\.all\('\/api\/admin-mfa-setup', safeHandler\(adminConsole\.mfaSetupHandler\)\)/);
  assert.doesNotMatch(server, /express\.static/, 'the API never serves repository files');
  const { DEFAULT_LIMITS } = require('../server-security');
  assert.ok(DEFAULT_LIMITS['/api/admin-session']);
  assert.ok(DEFAULT_LIMITS['/api/admin-console']);
});

// ---------------------------------------------------------------- CJ endpoints

test('CJ endpoints: admin sign-in required over HTTP', async () => {
  let called = 0;
  const handler = async (rq, rs) => { called += 1; rs.status(200).json({ ok: true }); };
  const refuse = async () => { throw Object.assign(new Error('Missing Authorization header.'), { status: 401 }); };
  const forbid = async () => { throw Object.assign(new Error('Not authorized.'), { status: 403 }); };
  const allow = async () => ({ uid: 'a' });

  const r1 = res();
  await httpGate.adminOnly(handler, { requireAdmin: refuse })(req({ method: 'POST' }), r1);
  assert.equal(r1.statusCode, 401);
  const r2 = res();
  await httpGate.adminOnly(handler, { requireAdmin: forbid })(req({ method: 'POST', auth: BEARER }), r2);
  assert.equal(r2.statusCode, 403);
  assert.equal(called, 0, 'the supplier was never contacted');
  const r3 = res();
  await httpGate.adminOnly(handler, { requireAdmin: allow })(req({ method: 'POST', auth: BEARER }), r3);
  assert.equal(r3.statusCode, 200);
  assert.equal(called, 1);

  for (const name of ['cj-auth', 'cj-product', 'cj-products', 'cj-stock', 'cj-order', 'cj-orders', 'cj-shipping', 'cj-tracking']) {
    assert.ok(httpGate.ADMIN_ONLY_ENDPOINTS.includes(name), name);
  }
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(server, /httpGate\.ADMIN_ONLY_ENDPOINTS\.includes\(name\)\) handler = httpGate\.adminOnly\(handler\)/);
});

test('get-product-fulfilment: admin or the automation secret only', async () => {
  const handler = async (rq, rs) => rs.status(200).json({ ok: true });
  const refuse = async () => { throw Object.assign(new Error('x'), { status: 401 }); };
  const env = { CRON_SECRET: 's'.repeat(24) };
  const open = res();
  await httpGate.adminOrAutomation(handler, { requireAdmin: refuse, env })(req({ method: 'GET' }), open);
  assert.equal(open.statusCode, 401);
  const viaSecret = res();
  await httpGate.adminOrAutomation(handler, { requireAdmin: refuse, env })({ method: 'GET', headers: { 'x-cron-secret': 's'.repeat(24) } }, viaSecret);
  assert.equal(viaSecret.statusCode, 200);
  const wrong = res();
  await httpGate.adminOrAutomation(handler, { requireAdmin: refuse, env })({ method: 'GET', headers: { 'x-cron-secret': 'nope' } }, wrong);
  assert.equal(wrong.statusCode, 401);
  const noSecretConfigured = res();
  await httpGate.adminOrAutomation(handler, { requireAdmin: refuse, env: {} })({ method: 'GET', headers: { 'x-cron-secret': '' } }, noSecretConfigured);
  assert.equal(noSecretConfigured.statusCode, 401);
});

test('admin CJ calls from the console send the admin sign-in', () => {
  const support = fs.readFileSync(path.join(ROOT, 'js/support.js'), 'utf8');
  assert.match(support, /headers:Object\.assign\(\{'Content-Type':'application\/json'\}, await novaAuthHeaders\(\)\)/);
  const consoleSrc = fs.readFileSync(path.join(ROOT, 'admin-console/admin.js'), 'utf8');
  assert.match(consoleSrc, /fetch\(base\+path, \{headers: await novaAuthHeaders\(\)/);
});

// ---------------------------------------------------------------- public website

function adminIdentity() {
  const rules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
  return /request\.auth\.token\.email\s*==\s*"([^"]+)"/.exec(rules)[1].toLowerCase();
}

test('public website: allow-list publishes the sign-in box only, never the console or server', () => {
  const files = site.listPublicFiles(ROOT);
  for (const must of ['index.html', 'sw.js', 'admin/index.html', 'admin/gate.js', 'admin/main.js', 'js/firebase.js']) {
    assert.ok(files.includes(must), `missing ${must}`);
  }
  for (const f of files) {
    assert.doesNotMatch(f, /^(admin-console|api|mcp|node_modules|test|scripts|chatgpt|policies|docs|\.github)\//, f);
    assert.doesNotMatch(f, /\.md$|^firestore\.|^server|^package|lexden-nova-data\.json$|^vercel\.json$|^firebase/, f);
  }
  assert.ok(!files.includes('admin/admin.js'));
  assert.deepEqual(site.checkPublicFiles(ROOT, files), []);
});

test('public website: the build refuses to publish console code or the admin identity', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-site-'));
  try {
    fs.mkdirSync(path.join(tmp, 'js'));
    fs.copyFileSync(path.join(ROOT, 'firestore.rules'), path.join(tmp, 'firestore.rules'));
    fs.writeFileSync(path.join(tmp, 'index.html'), '<!doctype html>');
    fs.writeFileSync(path.join(tmp, 'js', 'leak.js'), 'const ADMIN_TABS = [];');
    fs.writeFileSync(path.join(tmp, 'js', 'who.js'), `const x = "${adminIdentity()}";`);
    const files = site.listPublicFiles(tmp);
    const problems = site.checkPublicFiles(tmp, files);
    assert.ok(problems.some((p) => /admin console code found in js\/leak\.js/.test(p)));
    assert.ok(problems.some((p) => /admin identity found in js\/who\.js/.test(p)));
    assert.throws(() => site.buildPublicSite(tmp, path.join(tmp, '_site')), /Refusing to publish/);
    assert.equal(fs.existsSync(path.join(tmp, '_site')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('public code holds no admin identity and no console', () => {
  const id = adminIdentity();
  for (const rel of site.listPublicFiles(ROOT).filter((f) => /\.(js|html|json)$/.test(f))) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!text.toLowerCase().includes(id), `${rel} names the admin`);
    assert.ok(!/__ADMIN_EMAIL/.test(text), `${rel} still references __ADMIN_EMAIL`);
  }
  assert.equal(fs.existsSync(path.join(ROOT, 'admin/admin.js')), false, 'console moved out of the public folder');
  const gate = fs.readFileSync(path.join(ROOT, 'admin/gate.js'), 'utf8');
  for (const marker of site.CONSOLE_MARKERS) assert.ok(!gate.includes(marker), marker);
  const page = fs.readFileSync(path.join(ROOT, 'admin/index.html'), 'utf8');
  assert.match(page, /<script src="gate\.js"><\/script>/);
  assert.doesNotMatch(page, /admin\.js/);
});

test('offline cache never stores the admin console', () => {
  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  assert.doesNotMatch(sw, /admin\.js|admin-console/);
  assert.match(sw, /'\.\/admin\/gate\.js'/);
  assert.doesNotMatch(sw, /nova-shell-v5'/, 'cache version bumped so old copies are deleted');
});

test('the sign-in gate downloads the console with the token, uncached, and locks itself', () => {
  const gate = fs.readFileSync(path.join(ROOT, 'admin/gate.js'), 'utf8');
  assert.match(gate, /API_BASE \+ '\/api\/admin-console'/);
  assert.match(gate, /Authorization: 'Bearer ' \+ token/);
  assert.match(gate, /cache: 'no-store'/);
  assert.match(gate, /ADMIN_GATE_IDLE_MS = 30 \* 60 \* 1000/);
  assert.match(gate, /window\.top !== window\.self/);
  assert.match(gate, /'Incorrect email or password\.'/);
  const fb = fs.readFileSync(path.join(ROOT, 'js/firebase.js'), 'utf8');
  assert.match(fb, /res\.claims\.nova_admin === true/);
});

test('pages workflow publishes the allow-listed folder and warns while the whole repo is public', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/pages-deploy.yml'), 'utf8');
  assert.match(wf, /node scripts\/build-public-site\.js _site/);
  assert.match(wf, /actions\/upload-pages-artifact@v3[\s\S]*path: _site/);
  assert.match(wf, /actions\/deploy-pages@v4/);
  assert.match(wf, /::warning title=The whole repository is on the public web::/);
  const sync = fs.readFileSync(path.join(ROOT, '.github/workflows/sync-product-share-pages.yml'), 'utf8');
  assert.match(sync, /uses: \.\/\.github\/workflows\/pages-deploy\.yml/);
});

// ---------------------------------------------------------------- AI connector

test('admin AI connector only sends codes back to Claude, ChatGPT, listed or local apps', () => {
  const ok = (u, env = {}) => redirectPolicy.adminRedirectAllowed(u, env);
  assert.equal(ok('https://claude.ai/api/mcp/auth_callback'), true);
  assert.equal(ok('https://claude.com/api/mcp/auth_callback'), true);
  assert.equal(ok('https://chatgpt.com/connector_platform_oauth_redirect'), true);
  assert.equal(ok('http://localhost:33418/callback'), true);
  assert.equal(ok('http://127.0.0.1:5000/cb'), true);
  assert.equal(ok('https://evil.example/cb'), false);
  assert.equal(ok('https://claude.ai.evil.example/cb'), false);
  assert.equal(ok('http://claude.ai/api/mcp/auth_callback'), false, 'plain http to a real host');
  assert.equal(ok('javascript:alert(1)'), false);
  assert.equal(ok('https://user:pw@claude.ai/cb'), false);
  assert.equal(ok('https://claude.ai/cb#frag'), false);
  assert.equal(ok('https://tools.example/cb', { MCP_EXTRA_REDIRECT_URIS: 'https://tools.example/cb' }), true);
  assert.equal(ok(42), false);
  const oauth = fs.readFileSync(path.join(ROOT, 'mcp/oauth.js'), 'utf8');
  assert.match(oauth, /requested\.filter\(\(u\) => redirectPolicy\.adminRedirectAllowed\(u\)\)/);
  assert.equal((oauth.match(/!redirectPolicy\.adminRedirectAllowed\(String\(/g) || []).length, 2, '/authorize and /authorize/complete');
  assert.doesNotMatch(oauth, /is not the LEXDEN NOVA admin account/);
});

test('review #3: any other page on those sites is refused, and a pinned GPT id is enforced', () => {
  const ok = (u, env = {}) => redirectPolicy.adminRedirectAllowed(u, env);
  assert.equal(ok('https://claude.ai/some/other/page'), false);
  assert.equal(ok('https://evil.claude.ai/api/mcp/auth_callback'), false);
  assert.equal(ok('https://cdn.openai.com/x'), false);
  assert.equal(ok('https://chatgpt.com/aip/g-ATTACKER1/oauth/callback'), true, 'unpinned: any GPT callback shape');
  const pin = { CHATGPT_ALLOWED_GPT_IDS: 'g-mine1234' };
  assert.equal(ok('https://chatgpt.com/aip/g-ATTACKER1/oauth/callback', pin), false, 'pinned: a stranger\'s GPT is refused');
  assert.equal(ok('https://chatgpt.com/aip/g-mine1234/oauth/callback', pin), true);
  // The consent page shows the full return address.
  const oauth = fs.readFileSync(path.join(ROOT, 'mcp/oauth.js'), 'utf8');
  assert.match(oauth, /The approval will be sent to:<br><code[^>]*>\$\{escHtml\(redirectUri\)\}<\/code>/);
});

test('review #2: the connector sign-in uses the console rule, checks revocation, and records the sign-in', () => {
  const oauth = fs.readFileSync(path.join(ROOT, 'mcp/oauth.js'), 'utf8');
  assert.match(oauth, /verifyIdToken\(String\(idToken \|\| ''\), true\)/);
  assert.match(oauth, /adminGuard\.assessConsoleToken\(decoded\)/);
  assert.match(oauth, /authTime: decoded\.auth_time,/);
  assert.equal((oauth.match(/assertAdminSignIn\(\{ email, uid, authTime, mfa \}\)/g) || []).length, 2, 'code exchange and refresh');
  // Two-step sign-in works on the connector page too (review #5).
  assert.match(oauth, /auth\/multi-factor-auth-required/);
  assert.match(oauth, /TotpMultiFactorGenerator\.assertionForSignIn\(hint\.uid, code\)/);
});

test('review #2: every connector request re-checks the live admin account', async () => {
  const { makeAdminIdentityCheck, assessGrant } = require('../mcp/lib/adminIdentity');
  const env = { ADMIN_EMAILS: ADMIN };
  const signedIn = nowS - 3600;
  const user = { email: ADMIN, emailVerified: true, disabled: false, tokensValidAfterTime: new Date((signedIn - 86400) * 1000).toUTCString() };
  const check = (u, extra, e = env) => makeAdminIdentityCheck({ getUser: async () => u, env: e, now: () => NOW, log: () => {} })({ extra });
  const good = { email: ADMIN, uid: 'admin-uid', authTime: signedIn };
  assert.deepEqual(await check(user, good), { ok: true });
  // Changing the admin password (or "sign out everywhere") ends the connector.
  assert.equal((await check({ ...user, tokensValidAfterTime: new Date((signedIn + 60) * 1000).toUTCString() }, good)).ok, false);
  // Old tokens with no sign-in time must reconnect.
  assert.equal((await check(user, { email: ADMIN, uid: 'admin-uid' })).ok, false);
  // The account is disabled, unverified or no longer the admin.
  assert.equal((await check({ ...user, disabled: true }, good)).ok, false);
  assert.equal((await check({ ...user, emailVerified: false }, good)).ok, false);
  assert.equal((await check({ ...user, email: 'other@example.com' }, good)).ok, false);
  // Pinned uid, second step, and the sign-in age limit.
  assert.equal((await check(user, good, { ...env, ADMIN_ALLOWED_UIDS: 'someone-else' })).ok, false);
  assert.equal((await check(user, good, { ...env, ADMIN_REQUIRE_MFA: '1' })).ok, false);
  assert.equal((await check(user, { ...good, mfa: true }, { ...env, ADMIN_REQUIRE_MFA: '1' })).ok, true);
  assert.equal(assessGrant({ ...good, authTime: nowS - 15 * 86400 }, { env, nowSeconds: nowS }).reason, 'sign_in_too_old');
  assert.equal(assessGrant({ ...good, authTime: nowS - 15 * 86400 }, { env: { ...env, MCP_ADMIN_SIGNIN_DAYS: '30' }, nowSeconds: nowS }).ok, true);
  // A lookup failure fails closed.
  const down = await makeAdminIdentityCheck({ getUser: async () => { throw new Error('ETIMEDOUT'); }, env, now: () => NOW, log: () => {} })({ extra: good });
  assert.equal(down.ok, false);
});

test('review #2: tokens carry the sign-in time from the code to every refresh', () => {
  const src = fs.readFileSync(path.join(ROOT, 'mcp/lib/tokens.js'), 'utf8');
  assert.equal((src.match(/\.\.\.signInFields\(authTime, mfa\)/g) || []).length, 3, 'code, access token and refresh token');
  assert.equal((src.match(/authTime: data\.authTime \|\| null/g) || []).length, 3, 'read back from code, access and refresh');
  const mw = fs.readFileSync(path.join(ROOT, 'mcp/lib/authMiddleware.js'), 'utf8');
  assert.match(mw, /authTime: info\.authTime \|\| null, mfa: info\.mfa === true/);
  const idx = fs.readFileSync(path.join(ROOT, 'mcp/index.js'), 'utf8');
  assert.match(idx, /makeAdminIdentityCheck\(\{/);
});

// ---------------------------------------------------------------- stalled sign-in (Dec 2026 report)

test('admin sign-in: a stalled Google check ends quickly as "try again", and is logged', async () => {
  for (const hang of ['verify', 'getUser']) {
    const { ac, logs } = setup({ hang, stepTimeoutMs: 30 });
    const r = res();
    const started = Date.now();
    await ac.session(req({ auth: BEARER }), r);
    assert.ok(Date.now() - started < 2000, `${hang}: answered within the step limit`);
    assert.equal(r.statusCode, 503, `${hang}: a server-side stall is not "wrong password"`);
    assert.equal(r.body.code, 'TRY_AGAIN');
    assert.ok(logs.some((m) => /\[admin-console\].*took longer than/.test(m)), `${hang}: the stall is in the server log`);
  }
});

test('admin sign-in: a granted sign-in and the console download are logged', async () => {
  const { ac, logs } = setup();
  await ac.session(req({ auth: BEARER }), res());
  await ac.consoleBundle(req({ method: 'GET', auth: BEARER }), res());
  assert.ok(logs.some((m) => /session granted \(new sign-in\)/.test(m)));
  assert.ok(logs.some((m) => /console sent to the admin/.test(m)));
});

test('admin sign-in page: a background refresh cannot wipe the box mid sign-in; failures are explained', () => {
  const gate = fs.readFileSync(path.join(ROOT, 'admin/gate.js'), 'utf8');
  assert.match(gate, /if\(window\.__adminGate\.signingIn && \$\('#adminUnlockBtn'\)\) return;/);
  assert.match(gate, /could not connect to the secure server \(lexden-nova\.onrender\.com\)/);
  assert.match(gate, /if\(r\.status === 503\)/);
  assert.match(gate, /r = await call\(\);\s*\}\s*catch\(first\)/, 'a dropped connection is retried once');
});
