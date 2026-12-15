// api/_paystackMode.js
//
// Single source of truth for "which Paystack secret key should this
// request use right now." Used by verify-paystack.js, affiliate/admin.js
// (payouts), affiliate/banks.js, and affiliate/resolve-account.js — ALL
// FOUR, not just checkout — a live/test toggle that only flipped checkout
// while payouts kept using a different key would be worse than no toggle
// at all.
//
// Mode lives in catalog/settings.content.paymentMode ('live' | 'test'),
// the exact same Firestore doc/field index.html's admin portal already
// edits every other setting through — see api/admin-payment-mode.js for
// the endpoint that changes it. A Firestore flag rather than swapping the
// Render env var itself: flipping it is instant (no redeploy), and the
// app never needs a RENDER_API_KEY secret of its own.
// Reads catalog/settings through the Admin SDK. Without a service account it
// falls back to a plain REST GET of catalog/publicSettings (paymentMode is
// public), then of catalog/settings for databases still on the old rules.
const FIRESTORE_PROJECT = process.env.FIREBASE_PROJECT_ID || 'lexden-nova';

function fsFields(fields) {
  const out = {};
  for (const k in fields) {
    const v = fields[k];
    if (v.stringValue !== undefined) out[k] = v.stringValue;
    else if (v.booleanValue !== undefined) out[k] = v.booleanValue;
    else if (v.integerValue !== undefined) out[k] = parseInt(v.integerValue, 10);
    else if (v.doubleValue !== undefined) out[k] = v.doubleValue;
    else if (v.mapValue) out[k] = fsFields(v.mapValue.fields || {});
    else out[k] = null;
  }
  return out;
}

// 30s cache + stale-on-error: this runs on EVERY verification, and a public
// REST round trip to Firestore each time was pure latency. If Firestore is
// briefly unreachable the last known mode is used instead of silently
// flipping to the legacy key.
const MODE_TTL_MS = 30 * 1000;
let modeCache = { at: 0, mode: undefined };

async function getPaymentMode(opts = {}) {
  if (!FIRESTORE_PROJECT) return null;
  const now = Date.now();
  if (!opts.fresh && modeCache.mode !== undefined && now - modeCache.at < MODE_TTL_MS) return modeCache.mode;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 3000);
    let content = null;
    // Admin SDK first: catalog/settings is admin-only once firestore.rules is deployed.
    try {
      const { getDb } = require('./affiliate/shared');
      const snap = await getDb().doc('catalog/settings').get();
      if (snap.exists) content = (snap.data() || {}).content || null;
    } catch (_) { /* no service account here; use the public copy below */ }
    if (!content) {
      const base = `https://firestore.googleapis.com/v1/projects/${FIRESTORE_PROJECT}/databases/(default)/documents/catalog/`;
      let r = await fetch(base + 'publicSettings', { signal: ctl.signal });
      if (r.status === 404 || r.status === 403) r = await fetch(base + 'settings', { signal: ctl.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      content = data && data.fields ? fsFields(data.fields).content : null;
    }
    clearTimeout(timer);
    const mode = content && content.paymentMode;
    const resolved = mode === 'live' || mode === 'test' ? mode : null;
    modeCache = { at: now, mode: resolved };
    return resolved;
  } catch {
    return modeCache.mode !== undefined ? modeCache.mode : null; // stale beats wrong
  }
}

function keyForMode(mode) {
  if (mode === 'live') return process.env.PAYSTACK_SECRET_KEY_LIVE || process.env.PAYSTACK_SECRET_KEY || null;
  if (mode === 'test') return process.env.PAYSTACK_SECRET_KEY_TEST || process.env.PAYSTACK_SECRET_KEY || null;
  return process.env.PAYSTACK_SECRET_KEY || null;
}

/** Resolves the Paystack SECRET key to use right now. Legacy-safe: if no
 * mode has ever been set in Firestore, behaves exactly like the old
 * single-PAYSTACK_SECRET_KEY code did. */
async function resolvePaystackSecretKey() {
  return keyForMode(await getPaymentMode());
}

/** Every distinct secret key configured (mode key first). Used when the mode
 * can't be read: a reference belongs to exactly one mode, so trying each key
 * is safe and means a Firestore hiccup can never block a payment. */
async function paystackKeyCandidates() {
  const first = await resolvePaystackSecretKey();
  const all = [first, process.env.PAYSTACK_SECRET_KEY_LIVE, process.env.PAYSTACK_SECRET_KEY_TEST, process.env.PAYSTACK_SECRET_KEY].filter(Boolean);
  return [...new Set(all)];
}

// May a VERIFIED Paystack transaction become an order?
// Live-mode transactions are real money and are always accepted. Test-mode
// transactions (Paystack's free test cards) are accepted only while the shop
// is switched to test mode, or on an old setup whose only key is a test key.
// Before this check the server also tried the test key in live mode, so
// anyone could "pay" with a public test card and receive real goods.
function transactionModeAllowed(domain, mode, env = process.env) {
  if (domain === 'live') return true;
  if (domain !== 'test') return false;
  if (mode === 'test') return true;
  if (mode === 'live') return false;
  const legacy = String(env.PAYSTACK_SECRET_KEY || '');
  return !env.PAYSTACK_SECRET_KEY_LIVE && legacy.startsWith('sk_test_');
}

function invalidatePaymentModeCache() { modeCache = { at: 0, mode: undefined }; }

module.exports = { invalidatePaymentModeCache, getPaymentMode, resolvePaystackSecretKey, paystackKeyCandidates, keyForMode, transactionModeAllowed };
