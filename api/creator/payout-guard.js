// Protection for a creator's payout bank account (security finding #13).
//
// A stolen sign-in must not be enough to redirect a creator's earnings:
//  1. Changing the account needs a sign-in from the last 10 minutes.
//  2. When an existing account is REPLACED, withdrawals are held for 48 hours.
//  3. The creator is emailed every time the account is set or changed (the
//     route does this), so the real owner hears about it during the hold.
// Adding the first account has no hold: there is nothing to redirect yet.

const REAUTH_WINDOW_SECONDS = 10 * 60;
const CHANGE_HOLD_HOURS = 48;

function httpErr(status, code, message, extra) {
  return Object.assign(new Error(message), { status, code }, extra || {});
}

// Firebase ID tokens carry auth_time: when the person last actually signed
// in (not when the token was refreshed).
function recentSignInError(decoded, nowMs = Date.now()) {
  const authTime = Number(decoded && decoded.auth_time);
  if (!Number.isFinite(authTime) || authTime <= 0) {
    return httpErr(401, 'REAUTH_REQUIRED', 'For your safety, sign out and sign in again, then change your payout account.');
  }
  const age = nowMs / 1000 - authTime;
  if (age > REAUTH_WINDOW_SECONDS) {
    return httpErr(401, 'REAUTH_REQUIRED', 'For your safety, sign out and sign in again, then change your payout account within 10 minutes.');
  }
  return null;
}

function sameAccount(a, b) {
  if (!a || !b) return false;
  return String(a.bankCode || '').trim() === String(b.bankCode || '').trim()
    && String(a.accountNumber || '').trim() === String(b.accountNumber || '').trim();
}

// ISO time until which withdrawals are held after this save, or null.
function holdUntilAfterSave(previous, next, nowMs = Date.now()) {
  if (!previous || !previous.accountNumber) return null; // first account
  if (sameAccount(previous, next)) return null;           // re-verifying the same account
  return new Date(nowMs + CHANGE_HOLD_HOURS * 3600 * 1000).toISOString();
}

function toMs(v) {
  if (!v) return NaN;
  if (typeof v.toDate === 'function') return v.toDate().getTime();
  return new Date(v).getTime();
}

// Error to throw when a withdrawal is requested during the hold, else null.
function withdrawalHoldError(priv, nowMs = Date.now()) {
  const until = toMs(priv && priv.payoutChangeHoldUntil);
  if (!Number.isFinite(until) || until <= nowMs) return null;
  const when = new Date(until).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  return httpErr(400, 'PAYOUT_ACCOUNT_HOLD', `Your payout account was changed recently. For your safety, withdrawals open again on ${when} (Lagos time).`, { holdUntil: new Date(until).toISOString() });
}

// Loose check that the bank's account name shares a word with the creator's
// own name. Shown to the admin who approves the withdrawal; never blocks.
function nameLooksLike(accountName, ...names) {
  const words = (s) => String(s || '').toLowerCase().split(/[^a-zÀ-ɏ]+/).filter((w) => w.length >= 3);
  const acct = new Set(words(accountName));
  if (!acct.size) return null;
  const mine = names.flatMap(words);
  if (!mine.length) return null;
  return mine.some((w) => acct.has(w));
}

module.exports = {
  REAUTH_WINDOW_SECONDS, CHANGE_HOLD_HOURS,
  recentSignInError, sameAccount, holdUntilAfterSave, withdrawalHoldError, nameLooksLike,
};
