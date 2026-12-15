'use strict';

// Who may open the admin console, decided on the server only.
//
// The browser never holds the admin's email or any other admin detail. A
// signed-in Firebase account is checked here against the server's own
// configuration (ADMIN_EMAILS on Render, defaulting to the one admin address
// that firestore.rules also names). The checks:
//
//   1. the ID token is genuine, unexpired and not revoked (verifyIdToken with
//      checkRevoked, done by the caller);
//   2. the email is on the admin list AND verified (firestore.rules already
//      requires a verified email for every admin read and write);
//   3. the sign-in was with the admin password, not Google or a custom token;
//   4. the sign-in itself is recent (ADMIN_SESSION_MAX_HOURS, default 12), so a
//      stolen long-lived browser session stops working on its own;
//   5. optional extra locks the owner can switch on in Render:
//        ADMIN_ALLOWED_UIDS  pins the admin to specific Firebase account IDs, so
//                            a new account created with the same email later
//                            would still be refused;
//        ADMIN_REQUIRE_MFA=1 also requires a second factor on the sign-in.
//
// Every refusal returns the same public message; the precise reason is only
// written to the server log and the admin access log.

const DEFAULT_ADMIN_EMAIL = 'ruthanselem2@gmail.com';
const DEFAULT_MAX_HOURS = 12;
const ADMIN_CLAIM = 'nova_admin';

function listFromEnv(value) {
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function adminEmails(env = process.env) {
  const list = listFromEnv(env.ADMIN_EMAILS || DEFAULT_ADMIN_EMAIL).map((s) => s.toLowerCase());
  return list;
}

function isAdminEmail(email, env = process.env) {
  return !!email && adminEmails(env).includes(String(email).toLowerCase());
}

// Basic admin test used by every admin API: listed AND verified email.
function isVerifiedAdminToken(decoded, env = process.env) {
  return !!decoded && isAdminEmail(decoded.email, env) && decoded.email_verified === true;
}

// Between 1 and 72 hours. A value outside that range (or a typo) falls back to
// the default, so a bad setting can never lock the admin out completely.
function maxSessionSeconds(env = process.env) {
  const h = Number(env.ADMIN_SESSION_MAX_HOURS);
  const hours = Number.isFinite(h) && h >= 1 && h <= 72 ? h : DEFAULT_MAX_HOURS;
  return Math.round(hours * 3600);
}

// True when Firebase rejected the token itself (expired, revoked, forged...).
// False for a passing problem on our side (Google's keys could not be
// fetched, network trouble), which must not count as a failed attempt.
function isTokenProblem(e) {
  const code = String((e && (e.code || (e.errorInfo && e.errorInfo.code))) || '');
  const msg = String((e && e.message) || '');
  if (/ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|socket|network/i.test(msg)) return false;
  if (/^auth\/(internal-error|network-request-failed)/.test(code)) return false;
  if (/^auth\//.test(code)) return true;
  return /decoding Firebase ID token|expired|invalid|revoked|signature/i.test(msg);
}

// The stricter test for opening the admin console. Returns { ok, reason }.
function assessConsoleToken(decoded, { env = process.env, nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  if (!decoded || typeof decoded !== 'object') return { ok: false, reason: 'no_token' };
  if (!isAdminEmail(decoded.email, env)) return { ok: false, reason: 'not_admin_email' };
  if (decoded.email_verified !== true) return { ok: false, reason: 'email_unverified' };
  const fb = decoded.firebase || {};
  if (fb.sign_in_provider !== 'password') return { ok: false, reason: 'not_password_sign_in' };
  const pinned = listFromEnv(env.ADMIN_ALLOWED_UIDS);
  if (pinned.length && !pinned.includes(String(decoded.uid || ''))) return { ok: false, reason: 'uid_not_pinned' };
  if (env.ADMIN_REQUIRE_MFA === '1' && !fb.sign_in_second_factor) return { ok: false, reason: 'mfa_required' };
  const authTime = Number(decoded.auth_time);
  if (!Number.isFinite(authTime) || authTime <= 0) return { ok: false, reason: 'no_auth_time' };
  if (nowSeconds - authTime > maxSessionSeconds(env)) return { ok: false, reason: 'session_too_old' };
  if (authTime - nowSeconds > 300) return { ok: false, reason: 'auth_time_in_future' };
  return { ok: true, reason: 'ok' };
}

function bearerToken(req) {
  const header = (req && req.headers && (req.headers.authorization || req.headers.Authorization)) || '';
  const m = /^Bearer\s+([A-Za-z0-9._-]{20,4096})$/.exec(String(header).trim());
  return m ? m[1] : null;
}

module.exports = {
  ADMIN_CLAIM,
  DEFAULT_ADMIN_EMAIL,
  adminEmails,
  isAdminEmail,
  isVerifiedAdminToken,
  assessConsoleToken,
  maxSessionSeconds,
  isTokenProblem,
  bearerToken,
};
