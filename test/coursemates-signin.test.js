'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHandler, maskEmail } = require('../api/coursemates-signin');
const { DEFAULT_ADMIN_EMAIL } = require('../api/admin/guard');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const CODE = 'ab'.repeat(32);

function world({ who = { email: 'Ada@Example.com', name: 'Ada' }, users = [], askFails = false } = {}) {
  const made = [], docs = {}, tokens = [];
  const auth = {
    getUserByEmail: async (email) => { const u = users.find((x) => x.email === email); if (!u) throw Object.assign(new Error('none'), { code: 'auth/user-not-found' }); return u; },
    createUser: async (u) => { const x = { uid: 'new' + (made.length + 1), ...u }; made.push(x); users.push(x); return x; },
    createCustomToken: async (uid) => { tokens.push(uid); return 'token-for-' + uid; },
  };
  const db = { collection: (c) => ({ doc: (d) => ({ set: async (v) => { docs[c + '/' + d] = v; } }) }) };
  const asked = [];
  const handler = createHandler({ getAuth: () => auth, getDb: () => db, ask: async (c) => { asked.push(c); if (askFails) throw new Error('down'); return who; } });
  const post = async (body, method = 'POST') => {
    const res = { headers: {}, statusCode: 200, setHeader(k, v) { this.headers[k] = v; }, status(n) { this.statusCode = n; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
    await handler({ method, body, headers: {} }, res);
    return res;
  };
  return { post, made, docs, tokens, asked, auth };
}

test('a new student gets a verified NOVA account, a profile and a token', async () => {
  const w = world(), r = await w.post({ code: CODE });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['Cache-Control'], 'no-store');
  assert.deepEqual(r.body, { ok: true, token: 'token-for-new1', uid: 'new1', name: 'Ada', email: 'ad***@example.com', isNew: true });
  assert.deepEqual(w.made, [{ uid: 'new1', email: 'ada@example.com', emailVerified: true, displayName: 'Ada' }]);
  assert.equal(w.docs['users/new1'].provider, 'coursemates');
});

test('a customer NOVA already knows keeps the same account, and it is not rewritten', async () => {
  const w = world({ users: [{ uid: 'old', email: 'ada@example.com', emailVerified: true, displayName: 'Ada Obi' }] }), r = await w.post({ code: CODE });
  assert.equal(r.body.uid, 'old');
  assert.equal(r.body.isNew, false);
  assert.equal(r.body.name, 'Ada Obi');
  assert.deepEqual([w.made, w.docs], [[], {}]);
});

test('an account whose email was never proven is not opened', async () => {
  const w = world({ users: [{ uid: 'squatter', email: 'ada@example.com', emailVerified: false }] }), r = await w.post({ code: CODE });
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.code, 'USE_NOVA_SIGN_IN');
  assert.deepEqual(w.tokens, []);
});

test('the admin can never be signed in this way', async () => {
  for (const email of [DEFAULT_ADMIN_EMAIL, DEFAULT_ADMIN_EMAIL.toUpperCase(), ' ' + DEFAULT_ADMIN_EMAIL]) {
    const w = world({ who: { email, name: 'x' }, users: [{ uid: 'boss', email: DEFAULT_ADMIN_EMAIL, emailVerified: true }] }), r = await w.post({ code: CODE });
    assert.equal(r.statusCode, 403);
    assert.deepEqual(w.tokens, []);
  }
  const w = world({ users: [{ uid: 'boss', email: 'ada@example.com', emailVerified: true, customClaims: { nova_admin: true } }] });
  assert.equal((await w.post({ code: CODE })).statusCode, 403);
  assert.deepEqual(w.tokens, []);
});

test('a closed account stays closed', async () => {
  const w = world({ users: [{ uid: 'old', email: 'ada@example.com', emailVerified: true, disabled: true }] });
  assert.equal((await w.post({ code: CODE })).statusCode, 403);
  assert.deepEqual(w.tokens, []);
});

test('used, made-up and badly shaped codes give nothing, and the browser cannot name an email', async () => {
  for (const body of [undefined, {}, { code: 'x' }, { code: CODE + '0' }, { code: { a: 1 } }, { email: 'ada@example.com' }]) {
    const w = world();
    assert.equal((await w.post(body)).statusCode, 400);
    assert.deepEqual(w.asked, []);
  }
  for (const who of [null, {}, { email: 'not an email' }, { email: 5 }]) assert.equal((await world({ who }).post({ code: CODE })).statusCode, 400);
  const w = world();
  assert.equal((await w.post({ code: CODE, email: 'victim@example.com' })).body.email, 'ad***@example.com');
  assert.equal((await w.post({}, 'GET')).statusCode, 405);
});

test('when Coursemates is down it says so, and makes no account', async () => {
  const w = world({ askFails: true }), r = await w.post({ code: CODE });
  assert.equal(r.statusCode, 502);
  assert.deepEqual(w.made, []);
});

test('two taps at the same moment end in one account', async () => {
  const w = world();
  const real = w.auth.createUser;
  w.auth.createUser = async (u) => { await real(u); throw Object.assign(new Error('exists'), { code: 'auth/email-already-exists' }); };
  const r = await w.post({ code: CODE });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.isNew, false);
  assert.equal(w.made.length, 1);
});

test('the address keeps enough of an email to recognise it, no more', () => {
  assert.equal(maskEmail('a@b.co'), 'a***@b.co');
  assert.equal(maskEmail('adaobi@example.com'), 'ad***@example.com');
});

function page(hash) {
  const replaced = [], store = {};
  const ctx = vm.createContext({ location: { hash, pathname: '/LEXDEN-NOVA/', search: '' }, history: { state: null, replaceState: (a, b, u) => replaced.push(u) }, localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; }, removeItem: (k) => { delete store[k]; } }, crypto: globalThis.crypto, console });
  vm.runInContext(read('js/coursemates.js'), ctx);
  return { ctx, replaced, store };
}

test('the code leaves the address bar at once, and only known places can follow it', () => {
  assert.deepEqual(page(`#coursemates/${CODE}/-/product/p2`).replaced, ['/LEXDEN-NOVA/#product/p2']);
  assert.deepEqual(page(`#coursemates/${CODE}/-/admin`).replaced, ['/LEXDEN-NOVA/#home']);
  assert.deepEqual(page('#coursemates/nonsense').replaced, ['/LEXDEN-NOVA/#home']);
  assert.deepEqual(page('#product/p2').replaced, []);
});

test('only the browser that asked is signed in without a question, once', () => {
  const p = page('#home');
  p.ctx.startCoursematesSignIn();
  const state = new URL(p.ctx.location.href).searchParams.get('s');
  assert.match(state, /^[0-9a-f]{32}$/);
  assert.ok(p.ctx.location.href.startsWith('https://coursemates.lexdendigital.workers.dev/app/connect?'));
  assert.equal(p.ctx.takeCoursematesState(state), true);
  assert.equal(p.ctx.takeCoursematesState(state), false);
  p.ctx.startCoursematesSignIn();
  assert.equal(p.ctx.takeCoursematesState('0'.repeat(32)), false);
});

test('the shop loads it before boot.js, and the browser never writes the new provider name', () => {
  const html = read('index.html');
  assert.ok(html.indexOf('js/coursemates.js') > 0 && html.indexOf('js/coursemates.js') < html.indexOf('js/boot.js'));
  assert.ok(read('js/firebase.js').includes('window.__signInWithCoursemates = async function(token, isNew, uid){\n  await authPersistenceReady;'));
  assert.ok(read('js/state.js').includes("shopper.provider === 'coursemates' ? {}"));
  assert.ok(!read('firestore.rules').includes('coursemates'));
});
