'use strict';

// POST /api/coursemates-signin  { code }
//
// "Continue with Coursemates": the third way to sign in to LEXDEN NOVA, beside
// Google and email/password. Coursemates (LEXDEN DIGITAL's app for students)
// gives the student's browser a one-time code. This server, not the browser,
// asks Coursemates whose code it is, then hands back a Firebase custom token.
//
// Rules this file keeps:
//   - the email is taken only from Coursemates' answer, never from the browser;
//   - admin accounts can never be opened this way (admins use their password);
//   - an existing NOVA account is opened only if its own email was proven, so
//     nobody can register someone else's address first and share the account;
//   - disabled accounts stay closed.
//
// SETUP: none beyond the FIREBASE_* values the other endpoints already use.
// COURSEMATES_SIGNIN_URL can point at another address for testing.

const shared = require('./affiliate/shared');
const adminGuard = require('./admin/guard');

const DEFAULT_URL = 'https://rcjwwztmviasgdvumrug.supabase.co/functions/v1/shop';

async function askCoursemates(code) {
  const r = await fetch(process.env.COURSEMATES_SIGNIN_URL || DEFAULT_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
    signal: AbortSignal.timeout(12000), redirect: 'error',
  });
  if (r.status === 400) return null; // used, too old or made up
  if (!r.ok) throw new Error('Coursemates answered ' + r.status);
  return r.json();
}

// a***@example.com: enough to recognise your own address.
function maskEmail(email) {
  const at = email.lastIndexOf('@');
  return email.slice(0, Math.min(2, at)) + '***' + email.slice(at);
}

function createHandler(deps) {
  const ask = (deps && deps.ask) || askCoursemates;
  const getAuth = (deps && deps.getAuth) || shared.getAuthAdmin;
  const getDb = (deps && deps.getDb) || shared.getDb;

  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });
    const code = req.body && req.body.code;
    if (typeof code !== 'string' || !/^[0-9a-f]{64}$/.test(code)) return res.status(400).json({ ok: false, code: 'BAD_CODE', error: 'That sign-in link is not valid.' });

    let who;
    try { who = await ask(code); } catch (e) {
      console.error('coursemates-signin: could not ask Coursemates -', e.message);
      return res.status(502).json({ ok: false, code: 'UNAVAILABLE', error: 'Coursemates did not answer. Please try again.' });
    }
    const email = who && typeof who.email === 'string' ? who.email.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ ok: false, code: 'BAD_CODE', error: 'That sign-in link was used already or is too old.' });
    const name = String(who.name || '').replace(/[<>]/g, '').trim().slice(0, 60);

    if (adminGuard.isAdminEmail(email)) return res.status(403).json({ ok: false, code: 'USE_NOVA_SIGN_IN', error: 'This account signs in on LEXDEN NOVA directly.' });

    try {
      const auth = getAuth();
      const find = () => auth.getUserByEmail(email).catch((e) => { if (e && e.code === 'auth/user-not-found') return null; throw e; });
      let user = await find(), isNew = false;
      if (!user) {
        try { user = await auth.createUser({ email, emailVerified: true, displayName: name || undefined }); isNew = true; } catch (e) {
          // Two taps at the same moment: use the account the first one made.
          if (!e || e.code !== 'auth/email-already-exists') throw e;
          user = await find();
          if (!user) throw e;
        }
      }
      if (user.disabled) return res.status(403).json({ ok: false, code: 'CLOSED', error: 'This LEXDEN NOVA account is closed. Please contact support.' });
      if (user.customClaims && user.customClaims[adminGuard.ADMIN_CLAIM]) return res.status(403).json({ ok: false, code: 'USE_NOVA_SIGN_IN', error: 'This account signs in on LEXDEN NOVA directly.' });
      if (!user.emailVerified) return res.status(409).json({ ok: false, code: 'USE_NOVA_SIGN_IN', error: 'You already have a LEXDEN NOVA account with this email. Sign in with your NOVA password, or tap Forgot password.' });

      if (isNew) {
        const now = new Date().toISOString();
        await getDb().collection('users').doc(user.uid).set({ uid: user.uid, name, email, provider: 'coursemates', profileSetupDone: false, createdAt: now, updatedAt: now }, { merge: true })
          .catch((e) => console.error('coursemates-signin: profile not written -', e.message));
      }
      const token = await auth.createCustomToken(user.uid);
      return res.status(200).json({ ok: true, token, uid: user.uid, name: user.displayName || name, email: maskEmail(email), isNew });
    } catch (e) {
      console.error('coursemates-signin failed:', e && (e.code || e.message));
      return res.status(500).json({ ok: false, code: 'UNAVAILABLE', error: 'Sign-in did not finish. Please try again.' });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
module.exports.maskEmail = maskEmail;
