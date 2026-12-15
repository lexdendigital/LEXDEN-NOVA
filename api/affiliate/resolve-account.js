// /api/affiliate/resolve-account.js
//
// GET ?account_number=&bank_code= — verifies the account and returns the
// real account holder name via Paystack, so an affiliate can't typo their
// own payout details (and so you're not paying out to a name that
// doesn't match what they typed). Requires Paystack's account-resolve
// feature to be enabled for your business (usually on by default for NGN).

//
// Security fix (NOVA 2.0, audit finding #12): this used to answer anyone,
// which made it a free tool for looking up whose name is behind any Nigerian
// account number (and spent the store's Paystack quota). It now needs a
// signed-in account, accepts only a 10-digit account number and a bank code,
// and allows 10 look-ups per account per hour (plus the per-address limit in
// server-security.js).

const shared = require('./shared');
const { setCors } = shared;
const { resolvePaystackSecretKey } = require('../_paystackMode');

const PER_USER_MAX = 10;
const PER_USER_WINDOW_MS = 60 * 60 * 1000;
const lookups = new Map(); // uid -> [timestamps]

function allowLookup(uid, now = Date.now()) {
  const recent = (lookups.get(uid) || []).filter((t) => now - t < PER_USER_WINDOW_MS);
  if (recent.length >= PER_USER_MAX) { lookups.set(uid, recent); return false; }
  recent.push(now);
  lookups.set(uid, recent);
  if (lookups.size > 5000) lookups.delete(lookups.keys().next().value);
  return true;
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'Method not allowed.' });

  let caller;
  try {
    caller = await shared.requireAffiliateAuth(req);
  } catch (e) {
    return res.status(e && e.status === 503 ? 503 : 401).json({ ok: false, code: 'SIGN_IN_REQUIRED', error: 'Please sign in again, then verify your account.' });
  }

  const account_number = String((req.query && req.query.account_number) || '').trim();
  const bank_code = String((req.query && req.query.bank_code) || '').trim();
  if (!/^\d{10}$/.test(account_number) || !/^[0-9A-Za-z-]{2,12}$/.test(bank_code)) {
    return res.status(400).json({ ok: false, code: 'BAD_INPUT', error: 'Pick a bank and enter a valid 10-digit account number.' });
  }
  if (!allowLookup(String(caller.uid))) {
    return res.status(429).json({ ok: false, manualAllowed: true, code: 'TOO_MANY_LOOKUPS', error: 'Too many account checks. Type the exact account name instead; it will be confirmed before your first payout.' });
  }

  const secret = await resolvePaystackSecretKey();
  if (!secret) {
    return res.status(500).json({ ok: false, code: 'MISSING_ENV_VAR', error: 'PAYSTACK_SECRET_KEY not set on the server.' });
  }
  const isTestKey = secret.startsWith('sk_test_');

  try {
    const r = await fetch(
      `https://api.paystack.co/bank/resolve?account_number=${encodeURIComponent(account_number)}&bank_code=${encodeURIComponent(bank_code)}`,
      { headers: { Authorization: `Bearer ${secret}` } }
    );
    const data = await r.json();
    if (!data.status) {
      // FIX: Paystack's own message text for the test-mode quota literally
      // contains "limit" (e.g. "You have reached your test API request
      // limit for today") — detect it and give the admin the real fix
      // instead of a bare "could not verify" that looks like a typo issue.
      const testLimited = isTestKey && /limit/i.test(data.message || '');
      return res.status(400).json({
        ok: false,
        manualAllowed: testLimited || /limit|unavailable|try again/i.test(data.message || ''),
        code: testLimited ? 'PAYSTACK_TEST_MODE' : 'PAYSTACK_REJECTED',
        error: testLimited
          ? 'Paystack test-mode daily verification limit reached. This server is using a TEST secret key — switch PAYSTACK_SECRET_KEY on Render to your LIVE key to lift this limit.'
          : (data.message || 'Could not verify that account number.'),
      });
    }
    return res.status(200).json({ ok: true, accountName: data.data.account_name, testMode: isTestKey });
  } catch (e) {
    console.error('affiliate-resolve-account failed:', e.message);
    return res.status(502).json({ ok: false, manualAllowed: true, code: 'PAYSTACK_UNREACHABLE', error: e.message || 'Could not reach Paystack to verify the account — try again shortly.' });
  }
};

module.exports._resetLookups = () => lookups.clear();
