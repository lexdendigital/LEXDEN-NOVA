'use strict';

// The admin AI connector (Claude / ChatGPT) gets the strongest tools on the
// site, so it must be at least as hard to use as the admin console.
//
// This check runs on EVERY connector request, not only at sign-in. A request
// is refused unless:
//   * the token was issued to the admin email, and that account is still the
//     admin (listed, verified email, not disabled) in Firebase right now;
//   * the token belongs to the same Firebase account (uid) it was issued to,
//     and that uid is pinned if ADMIN_ALLOWED_UIDS is set;
//   * the sign-in behind it happened after the account's last "sign out
//     everywhere" / password change (Firebase's tokensValidAfterTime), so
//     changing the admin password ends every connector session at once;
//   * that sign-in is not older than MCP_ADMIN_SIGNIN_DAYS (default 14 days,
//     1 to 90). After that the connector asks the admin to sign in again;
//   * when ADMIN_REQUIRE_MFA=1, the sign-in used the second step.
//
// Tokens issued before this check existed carry no sign-in time and are
// refused, so every connector is reconnected once after this update.

const guard = require('../../api/admin/guard');

const DEFAULT_DAYS = 14;
const USER_CACHE_MS = 60 * 1000;

function maxConnectorSeconds(env = process.env) {
  const d = Number(env.MCP_ADMIN_SIGNIN_DAYS);
  const days = Number.isFinite(d) && d >= 1 && d <= 90 ? d : DEFAULT_DAYS;
  return Math.round(days * 86400);
}

function pinnedUids(env) {
  return String(env.ADMIN_ALLOWED_UIDS || '').split(',').map((s) => s.trim()).filter(Boolean);
}

// The parts of the check that need no Firebase lookup. Used when the
// connector's sign-in is completed and when a refresh token is redeemed.
function assessGrant({ email, uid, authTime, mfa }, { env = process.env, nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  if (!guard.isAdminEmail(email, env)) return { ok: false, reason: 'not_admin_email' };
  if (!uid) return { ok: false, reason: 'no_uid' };
  const pins = pinnedUids(env);
  if (pins.length && !pins.includes(String(uid))) return { ok: false, reason: 'uid_not_pinned' };
  const t = Number(authTime);
  if (!Number.isFinite(t) || t <= 0) return { ok: false, reason: 'reconnect' };
  if (nowSeconds - t > maxConnectorSeconds(env)) return { ok: false, reason: 'sign_in_too_old' };
  if (t - nowSeconds > 300) return { ok: false, reason: 'auth_time_in_future' };
  if (env.ADMIN_REQUIRE_MFA === '1' && mfa !== true) return { ok: false, reason: 'mfa_required' };
  return { ok: true, reason: 'ok' };
}

const MESSAGES = {
  reconnect: 'Please reconnect the LEXDEN NOVA admin connector (sign in again).',
  sign_in_too_old: 'The admin sign-in for this connector has expired. Please reconnect it.',
  revoked: 'This connector session was ended (password changed or signed out everywhere). Please reconnect it.',
  mfa_required: 'This connector needs a sign-in with the second verification step. Please reconnect it.',
  unavailable: 'Could not check the admin account right now. Try again in a minute.',
};

function makeAdminIdentityCheck({ getUser, env = process.env, now = () => Date.now(), log = (m) => console.warn(m) } = {}) {
  const cache = new Map(); // uid -> { at, user }

  async function lookUp(uid) {
    const hit = cache.get(uid);
    if (hit && now() - hit.at < USER_CACHE_MS) return hit.user;
    const user = await getUser(uid);
    if (cache.size > 100) cache.clear();
    cache.set(uid, { at: now(), user });
    return user;
  }

  return async function adminIdentityCheck(authInfo) {
    const extra = (authInfo && authInfo.extra) || {};
    const nowSeconds = Math.floor(now() / 1000);
    const verdict = assessGrant(extra, { env, nowSeconds });
    if (!verdict.ok) {
      log(`[mcp] admin connector refused: ${verdict.reason}`);
      return { ok: false, message: MESSAGES[verdict.reason] || 'This account is not an admin.' };
    }
    let user;
    try {
      user = await lookUp(String(extra.uid));
    } catch (e) {
      const code = String((e && (e.code || (e.errorInfo && e.errorInfo.code))) || '');
      if (/user-not-found/.test(code)) return { ok: false, message: 'This account is not an admin.' };
      log(`[mcp] admin connector could not load the account: ${code || (e && e.message)}`);
      return { ok: false, message: MESSAGES.unavailable };
    }
    if (!user || user.disabled) return { ok: false, message: 'This account is not an admin.' };
    const sameEmail = String(user.email || '').toLowerCase() === String(extra.email || '').toLowerCase();
    if (!sameEmail || user.emailVerified !== true || !guard.isAdminEmail(user.email, env)) {
      log('[mcp] admin connector refused: account no longer matches the admin');
      return { ok: false, message: 'This account is not an admin.' };
    }
    const validAfter = Date.parse((user.tokensValidAfterTime) || '');
    if (Number.isFinite(validAfter) && Number(extra.authTime) * 1000 < Math.floor(validAfter / 1000) * 1000) {
      log('[mcp] admin connector refused: session revoked');
      return { ok: false, message: MESSAGES.revoked };
    }
    return { ok: true };
  };
}

module.exports = { makeAdminIdentityCheck, assessGrant, maxConnectorSeconds, MESSAGES };
