// Security finding #13: a creator's payout bank account cannot be redirected
// with a stolen sign-in alone. Mocked database, Paystack and email; no real money.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const guard = require('../api/creator/payout-guard');

const NOW = Date.parse('2026-12-15T12:00:00Z');
const fresh = { uid: 'c1', email: 'c1@example.com', auth_time: NOW / 1000 - 60 };
const stale = { uid: 'c1', email: 'c1@example.com', auth_time: NOW / 1000 - 3600 };

test('#13 changing the account needs a sign-in from the last 10 minutes', () => {
  assert.equal(guard.recentSignInError(fresh, NOW), null);
  assert.equal(guard.recentSignInError(stale, NOW).code, 'REAUTH_REQUIRED');
  assert.equal(guard.recentSignInError({ uid: 'c1' }, NOW).code, 'REAUTH_REQUIRED', 'no auth_time (e.g. the creator AI connection) is refused');
});

test('#13 replacing an account holds withdrawals 48h; first account and re-verify do not', () => {
  const a = { bankCode: '058', accountNumber: '0123456789' };
  const b = { bankCode: '058', accountNumber: '9876543210' };
  assert.equal(guard.holdUntilAfterSave(null, a, NOW), null);
  assert.equal(guard.holdUntilAfterSave(a, { ...a }, NOW), null);
  assert.equal(guard.holdUntilAfterSave(a, b, NOW), new Date(NOW + 48 * 3600e3).toISOString());
  assert.equal(guard.holdUntilAfterSave(a, { ...a, bankCode: '011' }, NOW) !== null, true, 'same number at another bank is a change');
});

test('#13 withdrawal hold blocks until it expires, also for Firestore timestamps', () => {
  const until = new Date(NOW + 3600e3).toISOString();
  assert.equal(guard.withdrawalHoldError({ payoutChangeHoldUntil: until }, NOW).code, 'PAYOUT_ACCOUNT_HOLD');
  assert.equal(guard.withdrawalHoldError({ payoutChangeHoldUntil: { toDate: () => new Date(until) } }, NOW).code, 'PAYOUT_ACCOUNT_HOLD');
  assert.equal(guard.withdrawalHoldError({ payoutChangeHoldUntil: until }, NOW + 7200e3), null);
  assert.equal(guard.withdrawalHoldError({}, NOW), null);
});

test('#13 name check is advisory and tolerant', () => {
  assert.equal(guard.nameLooksLike('ADEBAYO CHIOMA GRACE', 'Chioma Designs'), true);
  assert.equal(guard.nameLooksLike('JOHN DOE', 'Chioma Designs'), false);
  assert.equal(guard.nameLooksLike('', 'Chioma'), null);
});

// ---- the route itself, with its dependencies replaced ----
function loadRoute({ priv, decoded }) {
  const root = path.join(__dirname, '..');
  const sharedPath = require.resolve(path.join(root, 'api/creator/shared'));
  const modePath = require.resolve(path.join(root, 'api/_paystackMode'));
  const emailPath = require.resolve(path.join(root, 'api/email-shared'));
  const routePath = require.resolve(path.join(root, 'api/creator-payout-account'));
  const withdrawPath = require.resolve(path.join(root, 'api/creator-withdraw'));
  const saved = { shared: require.cache[sharedPath], mode: require.cache[modePath], email: require.cache[emailPath] };
  const store = { priv: priv ? JSON.parse(JSON.stringify(priv)) : null, audit: [], emails: [] };
  const privRef = {
    get: async () => ({ exists: !!store.priv, data: () => store.priv }),
    set: async (d) => { store.priv = { ...(store.priv || {}), ...d }; },
  };
  const db = {
    collection: (name) => ({
      doc: () => (name === 'creatorPrivate' ? privRef : { get: async () => ({ exists: false }) }),
    }),
    runTransaction: async (fn) => fn({ get: (r) => r.get(), set: () => {} }),
  };
  const fail = (res, e) => res.status(e.status || 500).json({ ok: false, error: { code: e.code, message: e.message } });
  require.cache[sharedPath] = { id: sharedPath, filename: sharedPath, loaded: true, exports: {
    requireActiveCreator: async () => ({ decoded, creator: { displayName: 'Chioma Designs' } }),
    getDb: () => db, FieldValue: { increment: (n) => n, serverTimestamp: () => 'ts' },
    writeCreatorAuditLog: async (e) => { store.audit.push(e); },
    ok: (res, data) => res.status(200).json({ ok: true, ...data }), fail, setCors: () => {},
  } };
  require.cache[modePath] = { id: modePath, filename: modePath, loaded: true, exports: { resolvePaystackSecretKey: async () => 'sk_test_x' } };
  require.cache[emailPath] = { id: emailPath, filename: emailPath, loaded: true, exports: { queueEmailBackground: (p) => store.emails.push(p) } };
  delete require.cache[routePath];
  delete require.cache[withdrawPath];
  const route = require(routePath);
  const withdraw = require(withdrawPath);
  const restore = () => {
    for (const [p, v] of [[sharedPath, saved.shared], [modePath, saved.mode], [emailPath, saved.email]]) {
      if (v) require.cache[p] = v; else delete require.cache[p];
    }
    delete require.cache[routePath];
    delete require.cache[withdrawPath];
  };
  return { route, withdraw, store, restore };
}

function call(handler, body) {
  return new Promise((resolve) => {
    const res = { code: 0, status(c) { this.code = c; return this; }, json(d) { resolve({ code: this.code, body: d }); return this; }, end() { resolve({ code: this.code }); }, setHeader() {} };
    handler({ method: 'POST', body, headers: {} }, res);
  });
}

test('#13 route: stale sign-in is refused before Paystack is even called', async (t) => {
  const realFetch = global.fetch;
  let paystackCalls = 0;
  global.fetch = async () => { paystackCalls++; return { json: async () => ({ status: true, data: { account_name: 'CHIOMA X' } }) }; };
  const env = loadRoute({ priv: { payoutAccount: { bankCode: '058', accountNumber: '0123456789' } }, decoded: { ...stale, auth_time: Date.now() / 1000 - 3600 } });
  t.after(() => { env.restore(); global.fetch = realFetch; });
  const r = await call(env.route, { bankCode: '058', accountNumber: '9876543210' });
  assert.equal(r.code, 401);
  assert.equal(r.body.error.code, 'REAUTH_REQUIRED');
  assert.equal(paystackCalls, 0);
  assert.equal(env.store.priv.payoutAccount.accountNumber, '0123456789', 'account unchanged');
});

test('#13 route: a fresh change saves, sets a 48h hold, emails the creator and blocks withdrawal', async (t) => {
  const realFetch = global.fetch;
  global.fetch = async () => ({ json: async () => ({ status: true, data: { account_name: 'CHIOMA OKAFOR' } }) });
  const env = loadRoute({ priv: { balanceAvailable: 50000, payoutAccount: { bankCode: '058', accountNumber: '0123456789' } }, decoded: { ...fresh, auth_time: Date.now() / 1000 - 30 } });
  t.after(() => { env.restore(); global.fetch = realFetch; });
  const r = await call(env.route, { bankCode: '058', bankName: 'GTBank', accountNumber: '9876543210', accountName: 'IGNORED' });
  assert.equal(r.code, 200);
  assert.equal(env.store.priv.payoutAccount.accountNumber, '9876543210');
  assert.equal(env.store.priv.payoutAccount.accountName, 'CHIOMA OKAFOR', 'client-sent name ignored');
  assert.equal(env.store.priv.payoutAccount.nameMatchesCreator, true);
  assert.ok(Date.parse(env.store.priv.payoutChangeHoldUntil) > Date.now() + 47 * 3600e3);
  assert.equal(env.store.emails.length, 1);
  assert.equal(env.store.emails[0].templateKey, 'security');
  assert.equal(env.store.emails[0].to.email, 'c1@example.com');
  assert.match(env.store.emails[0].params.device, /ending 3210$/);
  assert.equal(env.store.audit[0].action, 'payout_account.changed');

  const w = await call(env.withdraw, { amount: 10000 });
  assert.equal(w.code, 400);
  assert.equal(w.body.error.code, 'PAYOUT_ACCOUNT_HOLD');
});

test('#13 route: adding the first account emails a notice but has no hold', async (t) => {
  const realFetch = global.fetch;
  global.fetch = async () => ({ json: async () => ({ status: true, data: { account_name: 'CHIOMA OKAFOR' } }) });
  const env = loadRoute({ priv: null, decoded: { ...fresh, auth_time: Date.now() / 1000 - 30 } });
  t.after(() => { env.restore(); global.fetch = realFetch; });
  const r = await call(env.route, { bankCode: '058', accountNumber: '0123456789' });
  assert.equal(r.code, 200);
  assert.equal(r.body.payoutChangeHoldUntil, null);
  assert.equal(env.store.priv.payoutChangeHoldUntil, undefined);
  assert.equal(env.store.emails.length, 1);
  assert.equal(env.store.audit[0].action, 'payout_account.added');
});
