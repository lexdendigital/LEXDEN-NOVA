'use strict';

// Regression tests for the earlier Milestone 2 fixes:
//   B1 inline-handler arguments (jsArg) and record ids
//   B2 cloud reviews normalised before display (normalizeReview, clampRating)
//   B3 /api/send-email is no longer an open branded-email relay
//   B4 lifecycle emails rebuild names/links from the catalogue, 1 per address/day

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} not found`);
  let i = source.indexOf('{', start);
  let depth = 0;
  for (; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) break;
  }
  return source.slice(start, i + 1);
}

// ---------------------------------------------------------------- B1

test('B1: jsArg makes any text a harmless argument inside an inline handler', () => {
  const core = read('js/core.js');
  const ctx = {};
  vm.runInNewContext(extractFunction(core, 'escapeHtml') + '\n' + extractFunction(core, 'jsArg') + '\nthis.jsArg = jsArg;', ctx);
  const evil = [`x');alert(1);//`, `"><img src=x onerror=alert(1)>`, `\\'); alert(2); ('`, '</script><script>alert(3)</script>', 'a b'];
  for (const value of evil) {
    const attr = ctx.jsArg(value);
    assert.doesNotMatch(attr, /["<>']/, 'nothing that can close the attribute or open a tag');
    // What the browser does: decode the attribute, then run it as JS.
    const decoded = attr.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    let received;
    vm.runInNewContext(`f(${decoded})`, { f: (v) => { received = v; }, alert: () => assert.fail('script ran') });
    assert.equal(received, value, 'the handler receives exactly the original text');
  }
  assert.equal(ctx.jsArg(null), '&quot;&quot;');
});

test('B1: no inline handler still builds a quoted argument from raw data', () => {
  const files = ['admin-console/admin.js', 'creator/creator.js', 'js/shopper.js', 'js/state.js', 'js/support.js', 'js/core.js'];
  const risky = /on[a-z]+="[^"]*'\$\{(?!jsArg)[^}]*\}'/g;
  for (const f of files) {
    const hits = read(f).match(risky) || [];
    assert.deepEqual(hits, [], `${f} has quoted \${…} inside an on* handler`);
  }
  for (const f of ['admin-console/admin.js', 'js/state.js', 'affiliate/index.html']) {
    assert.doesNotMatch(read(f), /\{\s*id:\s*d\.id,\s*\.\.\.d\.data\(\)\s*\}/, `${f}: stored data must not override its own id`);
  }
});

// ---------------------------------------------------------------- B2

test('B2: cloud reviews are cut down to known, safe fields before display', () => {
  const ctx = {};
  vm.runInNewContext(extractFunction(read('js/state.js'), 'normalizeReview') + '\nthis.normalizeReview = normalizeReview;', ctx);
  const r = ctx.normalizeReview({
    rating: 999, name: 'x'.repeat(500), text: 'y'.repeat(5000), date: '<img onerror=1>',
    productId: 'p1', verifiedPurchase: 'yes', isAdmin: true, onclick: 'alert(1)',
  }, 'doc1');
  assert.equal(r.rating, 5);
  assert.equal(r.name.length, 60);
  assert.equal(r.text.length, 2000);
  assert.equal(r.date, '');
  assert.equal(r.id, 'doc1');
  assert.equal(r.verifiedPurchase, undefined, 'only a real boolean true counts');
  assert.equal(r.isAdmin, undefined);
  assert.equal(r.onclick, undefined);
  assert.equal(ctx.normalizeReview({ rating: -4 }, 'a').rating, 1);
  assert.equal(ctx.normalizeReview({ rating: 'abc' }, 'a').rating, 5);
  assert.equal(ctx.normalizeReview({ date: '2026-03-04T10:00' }, 'a').date, '2026-03-04');
  assert.equal(ctx.normalizeReview(null), null);
  assert.match(read('js/state.js'), /normalizeReview\(d\.data\(\), d\.id\)/);

  const core = {};
  vm.runInNewContext(extractFunction(read('js/core.js'), 'clampRating') + '\nthis.clampRating = clampRating;', core);
  assert.equal(core.clampRating(1e9), 5);
  assert.equal(core.clampRating(-3), 0);
  assert.equal(core.clampRating('NaN'), 0);
});

// ---------------------------------------------------------------- B3

function loadSendEmail() {
  const sent = [];
  const emailShared = require.resolve('../api/email-shared');
  require.cache[emailShared] = { id: emailShared, filename: emailShared, loaded: true, exports: { sendEmailGuaranteed: async (p) => { sent.push(p); return { ok: true, messageId: 'm1' }; } } };
  const shared = require('../api/affiliate/shared');
  shared.requireAffiliateAuth = async (req) => {
    if (req.headers.authorization === 'Bearer good-token') return { uid: 'u1', email: 'caller@example.com', email_verified: true };
    throw Object.assign(new Error('bad'), { status: 401 });
  };
  delete require.cache[require.resolve('../api/send-email')];
  const handler = require('../api/send-email');
  handler._resetRecipientLog();
  return { handler, sent };
}
function call(handler, body, headers = {}) {
  const res = { statusCode: 200, headers: {}, body: undefined,
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; } };
  return handler({ method: 'POST', headers, body }, res).then(() => res);
}

test('B3: send-email refuses server-only templates and never mails a chosen stranger', async () => {
  const env = { ...process.env };
  Object.assign(process.env, { BREVO_API_KEY: 'k', BREVO_TPL_WELCOME: '1', BREVO_TPL_SECURITY: '2', BREVO_TPL_CONTACT: '3', BREVO_TPL_ADMIN: '4', BREVO_TPL_NEWSLETTER: '5', ADMIN_NOTIFY_EMAIL: 'inbox@example.com' });
  try {
    const { handler, sent } = loadSendEmail();
    for (const t of ['reset', 'verify', 'order', 'order_update', 'anything']) {
      assert.equal((await call(handler, { templateKey: t, to: { email: 'victim@example.com' } })).statusCode, 400, t);
    }
    assert.equal((await call(handler, { templateKey: 'welcome', to: { email: 'victim@example.com' } })).statusCode, 401);
    const ok = await call(handler, { templateKey: 'security', to: { email: 'victim@example.com' }, params: { event_type: 'New sign-in', link: 'https://phish.example' } }, { authorization: 'Bearer good-token' });
    assert.equal(ok.statusCode, 200);
    assert.equal(sent.at(-1).to.email, 'caller@example.com', 'goes to the signed-in caller only');
    assert.deepEqual(Object.keys(sent.at(-1).params), ['event_type'], 'unknown params dropped');

    await call(handler, { templateKey: 'contact', to: { email: 'guest@example.com' }, params: { topic: 'Click <a href=x>here</a>', message: 'free text', ticket_id: 'T1' } });
    assert.equal(sent.at(-1).params.topic, 'Other');
    assert.equal(sent.at(-1).params.message, undefined, 'free text is not echoed');

    await call(handler, { templateKey: 'admin', to: { email: 'victim@example.com' }, params: { details: '<b>x</b>' } });
    assert.equal(sent.at(-1).to.email, 'inbox@example.com');
    assert.equal(sent.at(-1).params.details, 'bx/b');

    assert.equal((await call(handler, { templateKey: 'newsletter', to: { email: 'not-an-email' } })).statusCode, 400);
    for (let i = 0; i < 3; i++) assert.equal((await call(handler, { templateKey: 'newsletter', to: { email: 'flood@example.com' } })).statusCode, 200);
    assert.equal((await call(handler, { templateKey: 'newsletter', to: { email: 'FLOOD@example.com' } })).statusCode, 429, 'per-recipient limit, any capitalisation');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env, env);
  }
});

// ---------------------------------------------------------------- B4

test('B4: lifecycle emails use catalogue names and fixed links, one per address per day', async () => {
  const { makeDb } = require('./helpers/fake-db');
  const old = Date.now() - 5 * 3600 * 1000;
  const db = makeDb({
    catalog: { publicProducts: { list: [{ id: 'p1', name: 'Real Course', status: 'published' }, { id: 'p2', name: 'Draft', status: 'draft' }] } },
    productViewEvents: {
      e1: { eventType: 'product_view', email: 'a@example.com', name: 'Ada<script>', productId: 'p1', productName: 'FREE iPhone - click', productUrl: 'https://phish.example', ts: old, emailed: false },
      e2: { eventType: 'product_view', email: 'a@example.com', productId: 'p1', ts: old, emailed: false },
      e3: { eventType: 'product_view', email: 'b@example.com', productId: 'does-not-exist', ts: old, emailed: false },
      e4: { eventType: 'product_view', email: 'c@example.com', productId: 'p2', ts: old, emailed: false },
      e5: { eventType: 'product_view', email: 'not an email', productId: 'p1', ts: old, emailed: false },
    },
  });
  const queued = [];
  const sharedPath = require.resolve('../api/affiliate/shared');
  const emailPath = require.resolve('../api/email-shared');
  const savedShared = require.cache[sharedPath];
  const savedEmail = require.cache[emailPath];
  require.cache[sharedPath] = { id: sharedPath, filename: sharedPath, loaded: true, exports: { getDb: () => db } };
  require.cache[emailPath] = { id: emailPath, filename: emailPath, loaded: true, exports: { queueEmailBackground: (p) => queued.push(p) } };
  delete require.cache[require.resolve('../api/affiliate/abandon-emails')];
  try {
    const handler = require('../api/affiliate/abandon-emails');
    const res = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await handler({ method: 'POST', headers: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(queued.length, 1, 'only one email to a@example.com, none for unknown/draft products or bad addresses');
    const p = queued[0];
    assert.equal(p.params.product_name, 'Real Course', 'name comes from the catalogue');
    assert.match(p.params.product_url, /^https:\/\/lexdendigital\.github\.io\/LEXDEN-NOVA\/index\.html#product\/p1$/);
    assert.doesNotMatch(JSON.stringify(p), /phish|iPhone|<script>/);
    const store = db._store.productViewEvents;
    assert.equal(store.e3.skipReason, 'unknown_product');
    assert.equal(store.e4.skipReason, 'unknown_product');
    assert.equal(store.e5.skipReason, 'missing_email');
  } finally {
    if (savedShared) require.cache[sharedPath] = savedShared; else delete require.cache[sharedPath];
    if (savedEmail) require.cache[emailPath] = savedEmail; else delete require.cache[emailPath];
  }
});

// ---------------------------------------------------------------- #12

test('#12: bank-account name look-up needs a signed-in account, valid input, and is limited', async () => {
  const shared = require('../api/affiliate/shared');
  const mode = require('../api/_paystackMode');
  const savedAuth = shared.requireAffiliateAuth;
  const savedKey = mode.resolvePaystackSecretKey;
  const savedFetch = global.fetch;
  const calls = [];
  shared.requireAffiliateAuth = async (req) => {
    if (req.headers.authorization === 'Bearer good') return { uid: 'aff1', email: 'a@example.com' };
    throw Object.assign(new Error('no'), { status: 401 });
  };
  mode.resolvePaystackSecretKey = async () => 'sk_live_x';
  global.fetch = async (url) => { calls.push(url); return { json: async () => ({ status: true, data: { account_name: 'ADA OBI' } }) }; };
  delete require.cache[require.resolve('../api/affiliate/resolve-account')];
  try {
    const handler = require('../api/affiliate/resolve-account');
    handler._resetLookups();
    const run = async (query, headers = {}) => {
      const res = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
      await handler({ method: 'GET', query, headers }, res);
      return res;
    };
    assert.equal((await run({ account_number: '0123456789', bank_code: '058' })).statusCode, 401, 'anonymous look-ups refused');
    assert.equal(calls.length, 0, 'Paystack never contacted for anonymous callers');
    assert.equal((await run({ account_number: '12345', bank_code: '058' }, { authorization: 'Bearer good' })).statusCode, 400);
    assert.equal((await run({ account_number: '0123456789', bank_code: '058&x=1' }, { authorization: 'Bearer good' })).statusCode, 400);
    const ok = await run({ account_number: '0123456789', bank_code: '058' }, { authorization: 'Bearer good' });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.accountName, 'ADA OBI');
    for (let i = 0; i < 9; i++) await run({ account_number: '0123456789', bank_code: '058' }, { authorization: 'Bearer good' });
    const limited = await run({ account_number: '0123456789', bank_code: '058' }, { authorization: 'Bearer good' });
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.body.manualAllowed, true, 'the applicant can still type the name by hand');
    assert.equal(calls.length, 10);
    assert.match(fs.readFileSync(path.join(ROOT, 'affiliate/index.html'), 'utf8'), /affiliate-resolve-account[^\n]*\n\s*\{ headers: state\.user \? \{ Authorization: 'Bearer ' \+ await state\.user\.getIdToken\(\) \}/);
  } finally {
    shared.requireAffiliateAuth = savedAuth;
    mode.resolvePaystackSecretKey = savedKey;
    global.fetch = savedFetch;
  }
});

// ---------------------------------------------------------------- #8

test('#8: a purchase made by email only counts for a VERIFIED email', async () => {
  const dl = fs.readFileSync(path.join(ROOT, 'api/creator-product-download.js'), 'utf8');
  assert.match(dl, /findActiveEntitlement\(db, \{ uid: decoded\.uid, email: decoded\.email_verified === true \? decoded\.email : null, productId \}\)/);
  const fu = fs.readFileSync(path.join(ROOT, 'api/creator-order-fulfillment.js'), 'utf8');
  const src = /function isOwnedByBuyer\(fulfillment, decoded\) \{[\s\S]*?\n\}/.exec(fu)[0];
  const isOwnedByBuyer = new Function(`${src}; return isOwnedByBuyer;`)();
  const f = { buyerUid: 'real-buyer', buyerEmail: 'buyer@example.com' };
  assert.equal(isOwnedByBuyer(f, { uid: 'someone', email: 'buyer@example.com', email_verified: false }), false, 'unverified look-alike account refused');
  assert.equal(isOwnedByBuyer(f, { uid: 'someone', email: 'buyer@example.com' }), false);
  assert.equal(isOwnedByBuyer(f, { uid: 'someone', email: 'buyer@example.com', email_verified: true }), true);
  assert.equal(isOwnedByBuyer(f, { uid: 'real-buyer', email: 'x@example.com', email_verified: false }), true, 'the buying account itself always counts');
});
