// /api/creator-payout-account.js
//
// LEXDEN NOVA CREATOR — Stage F.
//
// GET  /api/creator-payout-account -> { payoutAccount } (own, or null)
// POST /api/creator-payout-account { bankCode, bankName, accountNumber }
//      -> verifies accountNumber+bankCode against Paystack server-side and
//         stores the result on creatorPrivate/{uid}. A client-supplied
//         accountName is ignored: only the name Paystack returns is stored.
//
// The bank LIST and live account-number check reuse the existing,
// affiliate-agnostic /api/affiliate-banks and /api/affiliate-resolve-account
// endpoints (plain Paystack pass-throughs); only the final SAVE is here.
const { requireActiveCreator, getDb, writeCreatorAuditLog, ok, fail, setCors } = require('./creator/shared');
const { resolvePaystackSecretKey } = require('./_paystackMode');
const guard = require('./creator/payout-guard');

// Tells the creator their payout account was set or changed (security alert
// template). Never blocks the save.
function notifyPayoutChange(email, payoutAccount, holdUntil) {
  if (!email) return;
  try {
    require('./email-shared').queueEmailBackground({
      templateKey: 'security',
      to: { email },
      params: {
        event_type: holdUntil
          ? 'Your creator payout bank account was changed. Withdrawals are on hold for 48 hours. If this was not you, contact LEXDEN NOVA support now.'
          : 'A payout bank account was added to your creator account.',
        device: (payoutAccount.bankName || 'Bank') + ' account ending ' + String(payoutAccount.accountNumber || '').slice(-4),
        browser: '',
        location: '',
        event_time: new Date().toLocaleString('en-GB', { timeZone: 'Africa/Lagos' }) + ' WAT',
      },
    });
  } catch (e) {
    console.warn('payout change email not queued:', e && e.message);
  }
}

async function resolveAccountName(accountNumber, bankCode) {
  const secret = await resolvePaystackSecretKey();
  if (!secret) {
    const e = new Error('PAYSTACK_SECRET_KEY not set on the server.');
    e.status = 500; e.code = 'MISSING_ENV_VAR'; throw e;
  }
  const r = await fetch(
    `https://api.paystack.co/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
    { headers: { Authorization: `Bearer ${secret}` } }
  );
  const data = await r.json();
  if (!data.status) {
    const e = new Error(data.message || 'Could not verify that account number with Paystack.');
    e.status = 400; e.code = 'PAYSTACK_REJECTED'; throw e;
  }
  return data.data.account_name;
}

module.exports = async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  let decoded, creator;
  try {
    ({ decoded, creator } = await requireActiveCreator(req));
  } catch (e) {
    return fail(res, e);
  }
  const uid = decoded.uid;

  if (req.method === 'GET') {
    try {
      const snap = await getDb().collection('creatorPrivate').doc(uid).get();
      const priv = (snap.exists && snap.data()) || {};
      const hold = guard.withdrawalHoldError(priv);
      return ok(res, { payoutAccount: priv.payoutAccount || null, payoutChangeHoldUntil: hold ? hold.holdUntil : null });
    } catch (e) {
      return fail(res, e);
    }
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET or POST.' } });
  }

  const { bankCode, bankName, accountNumber } = req.body || {};
  if (typeof bankCode !== 'string' || !bankCode.trim() || typeof accountNumber !== 'string' || !accountNumber.trim()) {
    return fail(res, { status: 422, code: 'MISSING_FIELDS', message: 'bankCode and accountNumber are required.' });
  }

  // #13: a recent real sign-in is required before anything else happens.
  const reauth = guard.recentSignInError(decoded);
  if (reauth) return fail(res, reauth);

  try {
    const accountName = await resolveAccountName(accountNumber.trim(), bankCode.trim());
    const payoutAccount = {
      bankCode: bankCode.trim(),
      bankName: typeof bankName === 'string' ? bankName.trim() : null,
      accountNumber: accountNumber.trim(),
      accountName,
      verifiedAt: new Date().toISOString(),
      // For the admin who approves withdrawals; never blocks the save.
      nameMatchesCreator: guard.nameLooksLike(accountName, creator && creator.displayName, creator && creator.legalName, creator && creator.fullName, decoded && decoded.name),
    };
    const privRef = getDb().collection('creatorPrivate').doc(uid);
    const before = await privRef.get();
    const previous = (before.exists && before.data().payoutAccount) || null;
    const holdUntil = guard.holdUntilAfterSave(previous, payoutAccount);
    const update = { payoutAccount };
    if (holdUntil) update.payoutChangeHoldUntil = holdUntil;
    await privRef.set(update, { merge: true });
    await writeCreatorAuditLog({ actorUid: uid, actorRole: 'creator', action: previous ? 'payout_account.changed' : 'payout_account.added', targetType: 'creator', targetId: uid, metadata: { bankCode: payoutAccount.bankCode, last4: payoutAccount.accountNumber.slice(-4), holdUntil, nameMatchesCreator: payoutAccount.nameMatchesCreator } });
    if (!guard.sameAccount(previous, payoutAccount)) notifyPayoutChange(decoded.email, payoutAccount, holdUntil);
    return ok(res, { payoutAccount, payoutChangeHoldUntil: holdUntil });
  } catch (e) {
    return fail(res, e);
  }
};
