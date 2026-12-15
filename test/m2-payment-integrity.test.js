'use strict';

// Regression tests for the payment-verification fixes (M2 batch):
//   #16  a repeat verification no longer hands the paid download link to
//        anyone who knows the payment reference;
//   #4   a Paystack TEST-mode payment cannot complete a real order while the
//        shop is live, and an unsupported currency is refused;
//   #10  affiliate credit needs the buyer's verified sign-in (a uid typed into
//        the request proves nothing) and blocks same-email self-referral.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const access = require('../api/payments/order-access');
const mode = require('../api/_paystackMode');

const NOW = Date.parse('2026-12-14T12:00:00Z');
const order = { uid: 'buyer-uid', email: 'Buyer@Example.com', status: 'paid', paidAt: '2026-12-14T11:50:00.000Z', productId: 'p1' };

test('#16: only the buyer gets the paid download link again', () => {
  const ok = (o) => access.canReceiveDelivery({ order, nowMs: NOW, ...o });
  // Someone who only knows the reference.
  assert.equal(ok({}), false);
  assert.equal(ok({ bodyEmail: 'attacker@example.com' }), false);
  // The buyer's own sign-in.
  assert.equal(ok({ decoded: { uid: 'buyer-uid' } }), true);
  assert.equal(ok({ decoded: { uid: 'other', email: 'buyer@example.com', email_verified: true } }), true);
  assert.equal(ok({ decoded: { uid: 'other', email: 'buyer@example.com', email_verified: false } }), false, 'unverified email does not count');
  assert.equal(ok({ decoded: { uid: 'other', email: 'someone@example.com', email_verified: true } }), false);
  // The checkout email, only in the 30 minutes after paying (automatic retries, guests).
  assert.equal(ok({ bodyEmail: ' buyer@example.COM ' }), true);
  assert.equal(ok({ bodyEmail: 'buyer@example.com', nowMs: NOW + 25 * 60 * 1000 }), false, '35 minutes after payment');
  assert.equal(access.canReceiveDelivery({ order: { ...order, paidAt: null, timestamp: { toMillis: () => NOW - 60000 } }, bodyEmail: 'buyer@example.com', nowMs: NOW }), true);
  assert.equal(access.canReceiveDelivery({ order: { ...order, paidAt: null }, bodyEmail: 'buyer@example.com', nowMs: NOW }), false, 'no payment time: no email shortcut');
  assert.equal(access.canReceiveDelivery({ order: null, decoded: { uid: 'x' } }), false);
});

test('#16: a bad or missing sign-in is simply "no caller", never an error', async () => {
  const getAuth = () => ({ async verifyIdToken(t) { if (t === 'g'.repeat(30)) return { uid: 'u1' }; throw new Error('bad'); } });
  assert.equal(await access.optionalCaller({ headers: {} }, getAuth), null);
  assert.equal(await access.optionalCaller({ headers: { authorization: 'Bearer ' + 'b'.repeat(30) } }, getAuth), null);
  assert.equal(await access.optionalCaller({ headers: { authorization: 'Basic abc' } }, getAuth), null);
  assert.deepEqual(await access.optionalCaller({ headers: { authorization: 'Bearer ' + 'g'.repeat(30) } }, getAuth), { uid: 'u1' });
});

test('#16: the verification endpoint uses the check, and the shop sends the sign-in', () => {
  const src = read('api/verify-paystack.js');
  assert.match(src, /orderAccess\.canReceiveDelivery\(\{ order: o, decoded: caller, bodyEmail: email \}\)/);
  assert.match(src, /return res\.status\(200\)\.json\(\{ ok: true, deliveryInOrderHistory: true \}\);/);
  // The old unconditional repeat of the link is gone.
  assert.doesNotMatch(src, /o\.status === 'paid' && !o\.creatorProductId\s*\n\s*\? await withDelivery/);
  assert.match(src, /'Access-Control-Allow-Headers', 'Content-Type, Authorization'/);
  const state = read('js/state.js');
  assert.match(state, /fetch\(verifyEndpoint, \{ method:'POST', headers:Object\.assign\(\{'Content-Type':'application\/json'\}, await novaAuthHeaders\(\)\)/);
  assert.match(state, /data && data\.deliveryInOrderHistory/);
});

test('#4: a Paystack test-mode payment never completes a real order while the shop is live', () => {
  const allowed = (domain, m, env = {}) => mode.transactionModeAllowed(domain, m, env);
  assert.equal(allowed('live', 'live'), true);
  assert.equal(allowed('live', 'test'), true, 'real money is always accepted');
  assert.equal(allowed('live', null), true);
  assert.equal(allowed('test', 'live'), false);
  assert.equal(allowed('test', 'test'), true);
  assert.equal(allowed('test', null, { PAYSTACK_SECRET_KEY_LIVE: 'sk_live_x', PAYSTACK_SECRET_KEY_TEST: 'sk_test_x' }), false, 'mode unknown: test refused');
  assert.equal(allowed('test', null, { PAYSTACK_SECRET_KEY: 'sk_live_x' }), false);
  assert.equal(allowed('test', null, { PAYSTACK_SECRET_KEY: 'sk_test_x' }), true, 'old setup with only a test key');
  assert.equal(allowed(undefined, 'live'), false);
  assert.equal(allowed('weird', 'test'), false);
  const src = read('api/verify-paystack.js');
  const verdictAt = src.indexOf("if (paystackData.status !== 'success')");
  const modeAt = src.indexOf('if (!transactionModeAllowed(paystackData.domain, shopMode))');
  const writeAt = src.indexOf(".collection('orders').doc(reference).create(");
  assert.ok(verdictAt > 0 && modeAt > verdictAt, 'checked right after Paystack confirms');
  assert.ok(writeAt < 0 || modeAt < writeAt, 'and before any order is written');
});

test('#4: a payment in a currency the shop does not charge is refused, not guessed', () => {
  const src = read('api/verify-paystack.js');
  assert.match(src, /if \(!PAYSTACK_CHARGEABLE_CURRENCIES\.includes\(paidCurrency\)\) \{[\s\S]{0,400}code: 'UNSUPPORTED_CURRENCY'/);
});

function stubDb(docs) {
  const calls = [];
  return {
    calls,
    collection(name) {
      return {
        doc(id) {
          return {
            async get() { calls.push(`get ${name}/${id}`); const d = docs[`${name}/${id}`]; return { exists: !!d, data: () => d }; },
            async set() { calls.push(`set ${name}/${id}`); },
            async update() { calls.push(`update ${name}/${id}`); },
          };
        },
      };
    },
  };
}

test('#10: no affiliate credit without a verified buyer, and no self-referral by email', async () => {
  const { attributeAffiliateCommission } = require('../api/verify-paystack')._internals;
  const base = { reference: 'ref123456', productId: 'p1', amountMajor: 5000, currency: 'NGN', affiliateRef: 'affiliateUid01', affiliateRefSource: 'product' };
  const affiliate = { 'affiliates/affiliateUid01': { status: 'active', email: 'Aff@Example.com' } };

  // A uid typed into the request is no longer passed through: buyerUid is null.
  let db = stubDb(affiliate);
  await attributeAffiliateCommission(db, { ...base, buyerUid: null });
  assert.deepEqual(db.calls, [], 'nothing read or written without a verified buyer');

  // Self-referral with a second account that has the affiliate's email.
  db = stubDb(affiliate);
  await attributeAffiliateCommission(db, { ...base, buyerUid: 'buyer-uid', buyerEmail: 'aff@example.com' });
  assert.ok(!db.calls.some((c) => c.startsWith('set ')), 'no commission written');

  // Same account.
  db = stubDb(affiliate);
  await attributeAffiliateCommission(db, { ...base, buyerUid: 'affiliateUid01' });
  assert.deepEqual(db.calls, []);

  // Garbage reference or source.
  for (const bad of [{ affiliateRef: '../x' }, { affiliateRef: { a: 1 } }, { affiliateRefSource: 'other' }]) {
    db = stubDb(affiliate);
    await attributeAffiliateCommission(db, { ...base, buyerUid: 'buyer-uid', ...bad });
    assert.deepEqual(db.calls, []);
  }

  const src = read('api/verify-paystack.js');
  assert.match(src, /reference, buyerUid: verifiedBuyerUid,/);
  assert.doesNotMatch(src, /reference, buyerUid: uid,/);
});
