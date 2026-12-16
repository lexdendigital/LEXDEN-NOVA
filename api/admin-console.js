'use strict';

// The admin console is no longer a public file.
//
// The public page at /admin/ is only a sign-in box (admin/index.html and
// admin/gate.js). After a Firebase sign-in the browser calls:
//
//   POST /api/admin-session   with  Authorization: Bearer <Firebase ID token>
//        The server checks the account (api/admin/guard.js). If it is the admin,
//        the account gets the `nova_admin` marker so the storefront can tell the
//        admin apart from shoppers without any admin email in public code. Each
//        new admin sign-in is written to adminAccessLog and an alert email goes
//        to the admin address.
//
//   GET  /api/admin-console   with the same header
//        Returns the admin console program (admin-console/admin.js) only to the
//        verified admin, never cached by the browser or any proxy.
//
// Anyone else gets a short, identical refusal and nothing of the console.
// Repeated failures from one address are slowed down (429).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const guard = require('./admin/guard');

const CONSOLE_FILE = path.join(__dirname, '..', 'admin-console', 'admin.js');
const GENERIC_DENIAL = 'This account cannot open the admin console.';
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const FAIL_LIMIT = 8;

function sha(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function maskIp(ip) {
  const s = String(ip || '').replace(/^::ffff:/, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) return s.split('.').slice(0, 2).join('.') + '.x.x';
  if (s.includes(':')) return s.split(':').slice(0, 3).join(':') + ':…';
  return 'unknown';
}

function describeAgent(ua) {
  const s = String(ua || '');
  const device = /Android/i.test(s) ? 'Android' : /iPhone|iPad|iOS/i.test(s) ? 'iPhone/iPad'
    : /Windows/i.test(s) ? 'Windows' : /Mac OS X|Macintosh/i.test(s) ? 'Mac' : /Linux/i.test(s) ? 'Linux' : 'Unknown device';
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\/|Opera/.test(s) ? 'Opera' : /SamsungBrowser/.test(s) ? 'Samsung Internet'
    : /Chrome\//.test(s) ? 'Chrome' : /Firefox\//.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : 'Unknown browser';
  return { device, browser };
}

function defaultDeps() {
  const shared = require('./affiliate/shared');
  return {
    getAuth: () => shared.getAuthAdmin(),
    getDb: () => shared.getDb(),
    serverTimestamp: () => shared.FieldValue.serverTimestamp(),
    readBundle: () => fs.readFileSync(CONSOLE_FILE, 'utf8'),
    sendAlert: (payload) => require('./email-shared').queueEmailBackground(payload),
    now: () => Date.now(),
    env: process.env,
    log: (msg) => console.log(msg),
    stepTimeoutMs: 20000,
  };
}

function createAdminConsole(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  const failures = new Map(); // ip -> { count, resetAt }
  let bundle = null;

  const MAX_TRACKED = 5000;
  const openedSessions = new Set(); // uid_authTime already logged as "console opened"

  // Every call to Google (Firebase Auth / Firestore) gets a time limit. A
  // stalled call used to leave the admin's browser waiting 90 seconds and then
  // say "Could not reach the secure server" with nothing in the server log.
  function step(name, promise) {
    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`${name} took longer than ${Math.round(deps.stepTimeoutMs / 1000)}s`), { code: 'STEP_TIMEOUT' })), deps.stepTimeoutMs);
    });
    return Promise.race([Promise.resolve(promise), limit]).finally(() => clearTimeout(timer));
  }

  function blocked(ip) {
    const entry = failures.get(ip);
    if (!entry) return false;
    if (entry.resetAt <= deps.now()) { failures.delete(ip); return false; }
    return entry.count >= FAIL_LIMIT;
  }
  // Returns the failure count for this address in the current window.
  function noteFailure(ip) {
    const t = deps.now();
    if (failures.size >= MAX_TRACKED) {
      for (const [key, e] of failures) if (e.resetAt <= t) failures.delete(key);
      // Still full: forget the oldest entries (Map keeps insertion order).
      while (failures.size >= MAX_TRACKED) failures.delete(failures.keys().next().value);
    }
    let entry = failures.get(ip);
    if (!entry || entry.resetAt <= t) entry = { count: 0, resetAt: t + FAIL_WINDOW_MS };
    entry.count += 1;
    failures.set(ip, entry);
    return entry.count;
  }
  // Only the first few refusals per address per window, and the one that
  // triggers the slow-down, are written to the log, so it cannot be flooded.
  function worthLogging(count) {
    return count <= 3 || count === FAIL_LIMIT;
  }
  function slowDown(res) {
    res.setHeader('Retry-After', String(Math.ceil(FAIL_WINDOW_MS / 1000)));
    res.status(429).json({ ok: false, error: 'Too many attempts. Please wait 15 minutes and try again.', code: 'SLOW_DOWN' });
    return null;
  }

  function noStore(res) {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Vary', 'Authorization, Origin');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  }

  function refuse(res, status, code) {
    return res.status(status).json({ ok: false, error: code === 'SIGN_IN_AGAIN' ? 'Your admin sign-in has expired. Please sign in again.' : GENERIC_DENIAL, code });
  }

  async function record(entry) {
    try {
      await step('access log write', deps.getDb().collection('adminAccessLog').add({ ...entry, at: deps.serverTimestamp() }));
    } catch (e) {
      deps.log(`[admin-console] access log write failed: ${e && e.message}`);
    }
  }

  // Verifies the caller. Returns { decoded, meta } or sends the refusal and
  // returns null.
  //
  // Order matters. The token is checked first, so the real admin always gets
  // in, even from an address that someone else (on the same mobile network,
  // say) has pushed into the slow-down. Requests with no token at all are
  // refused but not counted, and a passing fault on our side (Google's keys
  // could not be fetched) is a 503 that is not counted either.
  async function checkCaller(req, res, route) {
    const ip = req.ip || 'unknown';
    const meta = { route, ipHash: sha(ip).slice(0, 24), ua: String(req.headers['user-agent'] || '').slice(0, 160) };
    const token = guard.bearerToken(req);
    if (!token) {
      if (blocked(ip)) return slowDown(res);
      refuse(res, 401, 'DENIED');
      return null;
    }
    let decoded;
    try {
      decoded = await step('sign-in check', deps.getAuth().verifyIdToken(token, true));
    } catch (e) {
      const why = (e && e.code === 'STEP_TIMEOUT') ? e.message : ((e && (e.code || e.message)) || 'unknown');
      if (!guard.isTokenProblem(e)) {
        deps.log(`[admin-console] ${route} could not verify token right now: ${String(why).slice(0, 160)}`);
        res.status(503).json({ ok: false, error: 'The secure server could not check your sign-in right now. Try again in a minute.', code: 'TRY_AGAIN' });
        return null;
      }
      if (blocked(ip)) return slowDown(res);
      const count = noteFailure(ip);
      deps.log(`[admin-console] ${route} token rejected: ${String(why).slice(0, 160)}`);
      if (worthLogging(count)) await record({ ...meta, outcome: 'refused', reason: 'bad_token' });
      refuse(res, 401, 'DENIED');
      return null;
    }
    const verdict = guard.assessConsoleToken(decoded, { env: deps.env, nowSeconds: Math.floor(deps.now() / 1000) });
    if (!verdict.ok) {
      // A non-admin account should never keep the admin marker.
      if (decoded[guard.ADMIN_CLAIM] === true && !guard.isVerifiedAdminToken(decoded, deps.env)) {
        try {
          const user = await deps.getAuth().getUser(decoded.uid);
          const claims = { ...(user.customClaims || {}) };
          delete claims[guard.ADMIN_CLAIM];
          await deps.getAuth().setCustomUserClaims(decoded.uid, claims);
        } catch (e) { deps.log(`[admin-console] could not clear admin marker: ${e && e.message}`); }
      }
      if (blocked(ip)) return slowDown(res);
      const count = noteFailure(ip);
      deps.log(`[admin-console] ${route} refused: ${verdict.reason}`);
      if (worthLogging(count)) await record({ ...meta, outcome: 'refused', reason: verdict.reason, uid: String(decoded.uid || '') });
      const code = verdict.reason === 'session_too_old' ? 'SIGN_IN_AGAIN' : verdict.reason === 'mfa_required' ? 'MFA_REQUIRED' : 'DENIED';
      refuse(res, code === 'DENIED' ? 403 : 401, code);
      return null;
    }
    failures.delete(ip);
    return { decoded, meta };
  }

  function expiresAtMs(decoded) {
    return (Number(decoded.auth_time) + guard.maxSessionSeconds(deps.env)) * 1000;
  }

  async function session(req, res) {
    noStore(res);
    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed.' });
    const caller = await checkCaller(req, res, 'session');
    if (!caller) return;
    const { decoded, meta } = caller;

    let markerAdded = false;
    if (decoded[guard.ADMIN_CLAIM] !== true) {
      try {
        const user = await step('account lookup', deps.getAuth().getUser(decoded.uid));
        await step('admin marker', deps.getAuth().setCustomUserClaims(decoded.uid, { ...(user.customClaims || {}), [guard.ADMIN_CLAIM]: true }));
      } catch (e) {
        deps.log(`[admin-console] session could not mark the admin account: ${String((e && (e.code === 'STEP_TIMEOUT' ? e.message : (e.code || e.message))) || e).slice(0, 160)}`);
        return res.status(503).json({ ok: false, error: 'The secure server could not finish your sign-in. Try again in a minute.', code: 'TRY_AGAIN' });
      }
      markerAdded = true;
    }

    // One alert per sign-in (not per page load): the doc id is the sign-in time.
    let firstForThisSignIn = false;
    try {
      await step('session record', deps.getDb().collection('adminSessions').doc(`${decoded.uid}_${decoded.auth_time}`).create({
        uid: decoded.uid, authTime: decoded.auth_time, ipHash: meta.ipHash, ua: meta.ua, at: deps.serverTimestamp(),
      }));
      firstForThisSignIn = true;
    } catch (e) {
      firstForThisSignIn = !(e && (e.code === 6 || /already exists/i.test(String(e.message))));
    }
    await record({ ...meta, outcome: 'granted', uid: decoded.uid, newSignIn: firstForThisSignIn });
    // Only the verified admin reaches this line, so it cannot flood the log.
    deps.log(`[admin-console] session granted${firstForThisSignIn ? ' (new sign-in)' : ''}`);
    if (firstForThisSignIn) {
      const { device, browser } = describeAgent(req.headers['user-agent']);
      try {
        deps.sendAlert({
          templateKey: 'security',
          to: { email: decoded.email },
          params: {
            event_type: 'Admin console sign-in',
            device, browser,
            location: 'Network ' + maskIp(req.ip),
            event_time: new Date(deps.now()).toLocaleString('en-GB', { timeZone: 'Africa/Lagos' }) + ' WAT',
          },
        });
      } catch (e) { deps.log(`[admin-console] alert email failed: ${e && e.message}`); }
    }
    return res.status(200).json({ ok: true, refreshToken: markerAdded, expiresAt: expiresAtMs(decoded) });
  }

  async function consoleBundle(req, res) {
    noStore(res);
    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'Method not allowed.' });
    const caller = await checkCaller(req, res, 'console');
    if (!caller) return;
    if (bundle === null) bundle = deps.readBundle();
    const { decoded, meta } = caller;
    // Every opening of the console is logged once per sign-in, so a returning
    // admin's visits (not only fresh sign-ins) leave a trace.
    const sessionKey = `${decoded.uid}_${decoded.auth_time}`;
    if (!openedSessions.has(sessionKey)) {
      if (openedSessions.size >= MAX_TRACKED) openedSessions.clear();
      openedSessions.add(sessionKey);
      await record({ ...meta, outcome: 'console_opened', uid: decoded.uid });
      deps.log('[admin-console] console sent to the admin');
    }
    // The browser closes the console when this time is reached.
    res.setHeader('X-Nova-Session-Expires', String(expiresAtMs(decoded)));
    res.setHeader('Access-Control-Expose-Headers', 'X-Nova-Session-Expires');
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.status(200).send(bundle);
  }

  // Switches on authenticator-app (TOTP) two-step sign-in for the Firebase
  // project, so the admin can then add it to their own account from the
  // console. Only the verified admin can call this; it allows (never forces)
  // two-step sign-in, so shoppers are unaffected.
  async function mfaSetup(req, res) {
    noStore(res);
    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed.' });
    const caller = await checkCaller(req, res, 'mfa-setup');
    if (!caller) return;
    try {
      await deps.getAuth().projectConfigManager().updateProjectConfig({
        multiFactorConfig: { providerConfigs: [{ state: 'ENABLED', totpProviderConfig: { adjacentIntervals: 5 } }] },
      });
      await record({ ...caller.meta, outcome: 'mfa_enabled', uid: caller.decoded.uid });
      return res.status(200).json({ ok: true });
    } catch (e) {
      const msg = String((e && (e.code || '') + ' ' + (e.message || '')) || '');
      deps.log(`[admin-console] mfa-setup failed: ${msg.slice(0, 200)}`);
      const needsUpgrade = /identity platform|CONFIGURATION_NOT_FOUND|billing|not enabled|PERMISSION_DENIED|operation-not-allowed/i.test(msg);
      return res.status(409).json({
        ok: false,
        code: needsUpgrade ? 'NEEDS_IDENTITY_PLATFORM' : 'FAILED',
        error: needsUpgrade
          ? 'Firebase must be upgraded to "Firebase Authentication with Identity Platform" first (Firebase console -> Authentication -> Settings). Then try again.'
          : 'Firebase did not accept the change. Try again in a minute.',
      });
    }
  }

  return { session, consoleBundle, mfaSetup, _failures: failures };
}

let defaultInstance = null;
function instance() {
  if (!defaultInstance) defaultInstance = createAdminConsole();
  return defaultInstance;
}

module.exports = {
  createAdminConsole,
  sessionHandler: (req, res) => instance().session(req, res),
  consoleHandler: (req, res) => instance().consoleBundle(req, res),
  mfaSetupHandler: (req, res) => instance().mfaSetup(req, res),
  GENERIC_DENIAL,
  CONSOLE_FILE,
};
