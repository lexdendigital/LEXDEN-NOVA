// mcp/oauth.js
//
// OAuth 2.1 authorization-code + PKCE for remote MCP clients including
// Claude and ChatGPT. See MCP-SETUP.md for setup and why "No sign-in" mode isn't used
// here). What follows is the smallest version of that which is still
// actually secure for a single-admin store:
//
//   - GET  /authorize    renders a sign-in page that uses the SAME
//                         Firebase Auth project/config as the storefront
//                         and admin portal. It never sees a password on
//                         this server — the browser talks to Firebase
//                         directly, exactly like index.html's own admin
//                         login already does, and hands this server only
//                         a short-lived Firebase ID token to verify.
//   - POST /authorize/complete   verifies that ID token server-side,
//                         checks it's really the admin email, and mints
//                         a one-time authorization code.
//   - POST /register     minimal Dynamic Client Registration (RFC 7591)
//                         so Claude's "Register automatically" option
//                         works. client_id is NOT a secret and isn't the
//                         security boundary here — the Firebase sign-in
//                         step is. See MCP-SETUP.md for the reasoning.
//   - POST /token         exchanges the code (or a refresh token) for a
//                         bearer access token, per mcp/lib/tokens.js.
//   - GET  /.well-known/oauth-protected-resource   (RFC 9728)
//   - GET  /.well-known/oauth-authorization-server (RFC 8414)
//
// The actual authorization check — "is this really Lexden" — happens
// once, at /authorize/complete, via Firebase verifyIdToken() + the same
// isAdminEmail() used everywhere else in this codebase. Every token this
// file ever issues is scoped to that one check having passed.
//
// FIX (MCP fix batch, per SONNET-5-LEXDEN-NOVA-MCP-FIX-README.md):
//  §4  discovery metadata + the authorize redirect now include `iss`
//      (RFC 9207), always equal to the one canonical MCP_BASE_URL.
//  §5  /register now PERSISTS the client registration (mcpClients
//      collection) instead of handing back an unpersisted client_id.
//      /authorize validates redirect_uri against that registration when
//      the client_id is one we actually registered, while still
//      accepting the two hardcoded Claude callback URLs unconditionally
//      (so a client that skips DCR / uses CIMD isn't newly broken).
//  §6  the OAuth `resource` parameter is now captured at /authorize and
//      carried through to the auth code and access token (see
//      mcp/lib/tokens.js), instead of being silently ignored.
//  §11 structured, secret-free logs at every step of the flow, each
//      tagged with a short request id so a single attempt can be
//      followed end-to-end in Render logs.
//  §12 the browser sign-in page already refuses to navigate to Claude on
//      any non-2xx from /authorize/complete (kept — see the page's own
//      try/catch below); this file now also always returns a proper
//      OAuth-shaped {error, error_description} on every failure path.

const crypto = require('crypto');
const { getAuthAdmin, getDb, FieldValue } = require('../api/affiliate/shared');
const tokens = require('./lib/tokens');
const chatgpt = require('./lib/chatgptClient');
const redirectPolicy = require('./lib/redirectPolicy');
const adminGuard = require('../api/admin/guard');
const adminIdentity = require('./lib/adminIdentity');

const DEFAULT_REDIRECT_URIS = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
];

function allowedRedirectUris() {
  const extra = (process.env.MCP_EXTRA_REDIRECT_URIS || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  return [...DEFAULT_REDIRECT_URIS, ...extra];
}

// FIX (§14): one canonical URL builder, used everywhere a base URL is
// needed — issuer, every discovery/endpoint URL, and the `iss` param.
// Never derived from the incoming Host header when MCP_BASE_URL is set,
// since that header is attacker-influenceable and, more mundanely, will
// silently disagree with the real public URL if this ever runs behind
// any proxy/rewrite.
function baseUrl(req) {
  if (process.env.MCP_BASE_URL) return process.env.MCP_BASE_URL.trim().replace(/\/+$/, '');
  // Fallback so this doesn't hard-crash before MCP_BASE_URL is set on
  // Render, but a mismatched base URL breaks OAuth redirect matching, so
  // MCP-SETUP.md tells you to set this explicitly rather than rely on it.
  return `${req.protocol}://${req.get('host')}`;
}

function reqId() {
  return crypto.randomBytes(4).toString('hex');
}
// FIX (§11): one place all OAuth-flow logging goes through, so every
// line is greppable as `[mcp/oauth]` and never accidentally carries a
// token/password/idToken — only the safe metadata the fix README listed.
function logStep(rid, msg, fields) {
  const safe = fields ? ' ' + Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(' ') : '';
  console.log(`[mcp/oauth] rid=${rid} ${msg}${safe}`);
}

// ---------------- Dynamic Client Registration persistence (§5) ----------------

async function persistClientRegistration({ clientId, redirectUris, clientName, tokenEndpointAuthMethod }) {
  const db = getDb();
  await db.collection('mcpClients').doc(clientId).set({
    clientId,
    redirectUris: Array.isArray(redirectUris) ? redirectUris : [],
    clientName: clientName || 'MCP Client',
    tokenEndpointAuthMethod: tokenEndpointAuthMethod || 'none',
    grantTypes: ['authorization_code', 'refresh_token'],
    responseTypes: ['code'],
    createdAt: FieldValue.serverTimestamp(),
  });
}

async function getRegisteredClient(clientId) {
  if (!clientId) return null;
  const db = getDb();
  const snap = await db.collection('mcpClients').doc(clientId).get();
  return snap.exists ? snap.data() : null;
}

function escHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function firebaseSignInHtml({ authError, clientName, redirectUri }) {
  const who = redirectPolicy.describe(redirectUri);
  // Same firebaseConfig as index.html / affiliate/index.html — the
  // apiKey is not a secret (it's already public in both of those
  // bundles); what actually gates access is the email check below.
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>LEXDEN NOVA — Connect AI assistant</title>
<style>
  body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#0b1220;color:#eef2ff;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;}
  .card{background:#111a2e;border:1px solid #22304d;border-radius:16px;padding:32px;max-width:380px;width:90%;}
  h1{font-size:18px;margin:0 0 4px;} p.sub{color:#93a3c4;font-size:13.5px;margin:0 0 22px;}
  input{width:100%;box-sizing:border-box;padding:11px 12px;margin-bottom:10px;border-radius:8px;border:1px solid #2a3a5c;background:#0d1526;color:#eef2ff;font-size:14px;}
  button{width:100%;padding:11px;border-radius:8px;border:none;background:#d4af37;color:#111;font-weight:700;cursor:pointer;font-size:14px;}
  button:disabled{opacity:.6;cursor:default;}
  .err{color:#ff8a8a;font-size:13px;margin-bottom:10px;min-height:16px;}

  .password-visibility-wrap{position:relative;display:block;width:100%;margin-bottom:10px;}
  .password-visibility-wrap input{width:100%;box-sizing:border-box;margin-bottom:0;padding-right:48px;}
  button.password-visibility-toggle{
    position:absolute;top:50%;right:7px;transform:translateY(-50%);
    display:flex;align-items:center;justify-content:center;
    width:36px;height:36px;padding:0;margin:0;border:0;border-radius:7px;
    background:transparent;color:#93a3c4;cursor:pointer;
  }
  button.password-visibility-toggle:focus-visible{outline:2px solid #d4af37;outline-offset:2px;}
  button.password-visibility-toggle svg{display:block;width:19px;height:19px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;}
</style></head>
<body>
  <div class="card">
    <h1>Connect your AI assistant to LEXDEN NOVA</h1>
    <p class="sub">Sign in with the admin account to authorize this assistant to access your admin tools.</p>
    <p class="sub" id="consent"><strong>${escHtml(clientName || 'An AI assistant')}</strong> (${escHtml(who.label)}) is asking for <strong>full access to the admin tools</strong>. Only continue if you started this yourself from that app.</p>
    <p class="sub">The approval will be sent to:<br><code style="word-break:break-all">${escHtml(redirectUri)}</code></p>
    <div class="err" id="err">${authError ? String(authError).replace(/</g, '&lt;') : ''}</div>
    <input id="email" type="email" placeholder="Admin email" autocomplete="username">
    <div class="password-visibility-wrap">
      <input id="pass" type="password" placeholder="Password" autocomplete="current-password">
      <button type="button" class="password-visibility-toggle" id="toggle-pass" aria-label="Show password" aria-controls="pass" aria-pressed="false" title="Show password"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"></path><circle cx="12" cy="12" r="3"></circle></svg></button>
    </div>
    <div id="mfaBox" style="display:none">
      <p class="sub">Enter the 6-digit code from your authenticator app.</p>
      <input id="mfaCode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="123456">
    </div>
    <button id="btn">Sign In &amp; Authorize</button>
  </div>
  <script type="module">
    import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
    import { getAuth, signInWithEmailAndPassword, getMultiFactorResolver, TotpMultiFactorGenerator } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
    const app = initializeApp({
      apiKey: "AIzaSyBk4WD0D5m6386sb62KC-5KKMpUuOLC9fs",
      authDomain: "lexden-nova.firebaseapp.com",
      projectId: "lexden-nova",
      appId: "1:421157476875:web:c42a605fdb056c8282450e"
    });
    const auth = getAuth(app);

    const passwordInput = document.getElementById('pass');
    const passwordToggle = document.getElementById('toggle-pass');
    const passwordEyeIcon = "<svg viewBox='0 0 24 24' aria-hidden='true' focusable='false'><path d='M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z'></path><circle cx='12' cy='12' r='3'></circle></svg>";
    const passwordEyeOffIcon = "<svg viewBox='0 0 24 24' aria-hidden='true' focusable='false'><path d='m3 3 18 18'></path><path d='M10.6 10.6a2 2 0 0 0 2.8 2.8'></path><path d='M9.9 5.2A10.5 10.5 0 0 1 12 5c6.4 0 10 7 10 7a16 16 0 0 1-3 4.1'></path><path d='M6.6 6.6C3.8 8.3 2 12 2 12s3.6 7 10 7c.9 0 1.8-.1 2.6-.4'></path></svg>";
    passwordToggle.addEventListener('click', () => {
      const reveal = passwordInput.type === 'password';
      passwordInput.type = reveal ? 'text' : 'password';
      passwordToggle.setAttribute('aria-pressed', String(reveal));
      passwordToggle.setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
      passwordToggle.title = reveal ? 'Hide password' : 'Show password';
      passwordToggle.innerHTML = reveal ? passwordEyeOffIcon : passwordEyeIcon;
    });
    const btn = document.getElementById('btn');
    const err = document.getElementById('err');
    const qs = new URLSearchParams(location.search);
    // Two-step sign-in: when the admin account has an authenticator app, the
    // password alone is not enough. The code box appears and the sign-in is
    // finished with the 6-digit code.
    let resolver = null;
    const mfaBox = document.getElementById('mfaBox');
    const mfaCode = document.getElementById('mfaCode');
    async function finishSecondStep() {
      const code = (mfaCode.value || '').replace(/\s+/g, '');
      if (!/^\d{6}$/.test(code)) throw new Error('Enter the 6-digit code from your authenticator app.');
      const hint = resolver.hints.find((h) => h.factorId === TotpMultiFactorGenerator.FACTOR_ID);
      if (!hint) throw new Error('This account uses a second step this page does not support.');
      const assertion = TotpMultiFactorGenerator.assertionForSignIn(hint.uid, code);
      return resolver.resolveSignIn(assertion);
    }
    btn.onclick = async () => {
      err.textContent = '';
      btn.disabled = true; btn.textContent = 'Signing in…';
      try {
        let result;
        if (resolver) {
          result = await finishSecondStep();
        } else {
          const email = document.getElementById('email').value.trim();
          const pass = document.getElementById('pass').value;
          try {
            result = await signInWithEmailAndPassword(auth, email, pass);
          } catch (e) {
            if (e && e.code === 'auth/multi-factor-auth-required') {
              resolver = getMultiFactorResolver(auth, e);
              mfaBox.style.display = 'block';
              mfaCode.focus();
              btn.disabled = false; btn.textContent = 'Verify code & Authorize';
              return;
            }
            throw new Error('Incorrect email or password.');
          }
        }
        const idToken = await result.user.getIdToken();
        const resp = await fetch('/authorize/complete', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idToken, params: Object.fromEntries(qs.entries()) })
        });
        const data = await resp.json();
        // FIX (§12): every non-2xx here is a distinct, explicit failure —
        // 401 (bad credentials upstream of Firebase itself would already
        // have thrown above), 403 (wrong/non-admin account), 400
        // (redirect_uri/client/PKCE problem), 500 (server-side fault) —
        // and NONE of them ever navigate to Claude. Only a genuine
        // {redirect} on a 2xx does.
        if (!resp.ok || !data.redirect) throw new Error(data.error_description || data.error || 'Sign-in failed.');
        location.href = data.redirect;
      } catch (e) {
        const wrongCode = resolver && e && /invalid-verification-code|invalid-code|code-expired/.test(String(e.code || ''));
        err.textContent = wrongCode ? 'That code did not work. Check the app and try again.' : (e.message || 'Sign-in failed.');
        btn.disabled = false; btn.textContent = resolver ? 'Verify code & Authorize' : 'Sign In & Authorize';
      }
    };
  </script>
</body></html>`;
}

function registerRoutes(app) {
  // ---- Discovery metadata ----
  app.get('/.well-known/oauth-protected-resource', (req, res) => {
    const b = baseUrl(req);
    res.json({ resource: `${b}/mcp`, authorization_servers: [b] });
  });
  // RFC 9728 path-suffixed form — MCP clients probe this for /mcp.
  app.get('/.well-known/oauth-protected-resource/mcp', (req, res) => {
    const b = baseUrl(req);
    res.json({ resource: `${b}/mcp`, authorization_servers: [b], scopes_supported: ['admin'], bearer_methods_supported: ['header'] });
  });
  app.get('/.well-known/oauth-authorization-server/mcp', (req, res) => res.redirect(302, '/.well-known/oauth-authorization-server'));
  app.get('/.well-known/openid-configuration', (req, res) => res.redirect(302, '/.well-known/oauth-authorization-server'));
  app.get('/.well-known/oauth-authorization-server', (req, res) => {
    const b = baseUrl(req);
    res.json({
      issuer: b, // FIX (§4/§14): canonical, matches `iss` below exactly
      authorization_endpoint: `${b}/authorize`,
      token_endpoint: `${b}/token`,
      registration_endpoint: `${b}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      service_documentation: `${b}/health`,
      // ChatGPT checks for an advertised refresh scope when it maintains
      // OAuth sessions. The server issues refresh tokens for this scope.
      scopes_supported: ['admin', 'offline_access'],
    });
  });

  // ---- Dynamic Client Registration (RFC 7591), minimal but now persisted ----
  app.post('/register', async (req, res) => {
    const rid = reqId();
    const body = req.body || {};
    const clientId = crypto.randomBytes(16).toString('hex');
    const requested = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    const redirectUris = requested.filter((u) => redirectPolicy.adminRedirectAllowed(u)).slice(0, 5);
    if (!redirectUris.length) {
      logStep(rid, 'register REJECTED no acceptable redirect_uris');
      return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'Each redirect URI must be a Claude or ChatGPT callback, an address listed in MCP_EXTRA_REDIRECT_URIS, or http://localhost.' });
    }
    try {
      // FIX (§5): actually persist the registration so later steps can
      // validate against it — previously this client_id was handed back
      // and then never stored anywhere.
      await persistClientRegistration({
        clientId, redirectUris, clientName: body.client_name,
        tokenEndpointAuthMethod: body.token_endpoint_auth_method,
      });
    } catch (e) {
      console.error('[mcp/oauth] register: failed to persist client', e.message);
      // Registration is still USABLE even if the Firestore write fails
      // (the flow degrades to the old "trust whatever client_id shows up
      // consistently" behavior) — a persistence hiccup here must never
      // be the thing that breaks a brand-new connection attempt.
    }
    logStep(rid, 'register', { client: clientId });
    res.status(201).json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      client_name: body.client_name || 'MCP Client',
    });
  });

  // ---- /authorize (GET: render sign-in; validate redirect_uri BEFORE
  // ever rendering anything, since an unvalidated redirect_uri is the
  // classic way this kind of endpoint gets abused for open-redirect /
  // code-theft attacks) ----
  app.get('/authorize', async (req, res) => {
    const rid = reqId();
    const { response_type, client_id, redirect_uri, code_challenge, code_challenge_method, resource } = req.query;
    const registered = await getRegisteredClient(client_id).catch(() => null);
    const redirectRegistered = !!(registered && Array.isArray(registered.redirectUris) && registered.redirectUris.includes(redirect_uri));
    if (!redirect_uri || !redirectPolicy.adminRedirectAllowed(String(redirect_uri)) || (!allowedRedirectUris().includes(redirect_uri) && !redirectRegistered && !chatgpt.staticRedirectOk(client_id, redirect_uri))) {
      logStep(rid, 'authorize REJECTED redirect_uri not allowlisted', { client: client_id, redirect: redirect_uri });
      return res.status(400).send('This connector is not configured to send you back to that address. Check MCP_EXTRA_REDIRECT_URIS if this is a legitimate client.');
    }
    // FIX (§5): if this client_id WAS registered via /register, its
    // redirect_uri must actually be one it registered. Clients that
    // never called /register (CIMD-style, or a hand-configured
    // connector) are still allowed through on the hardcoded-allowlist
    // check above — this is an extra check, not a replacement for it.
    if (registered && registered.redirectUris.length && !registered.redirectUris.includes(redirect_uri)) {
      logStep(rid, 'authorize REJECTED redirect_uri not in this client\'s registration', { client: client_id });
      return res.status(400).send('redirect_uri does not match what this client registered.');
    }
    const noPkceOk = chatgpt.isStaticClientId(client_id) && !code_challenge;
    if (response_type !== 'code' || !client_id || (!code_challenge && !noPkceOk) || (code_challenge_method && code_challenge_method !== 'S256')) {
      logStep(rid, 'authorize REJECTED invalid_request', { client: client_id });
      const url = new URL(redirect_uri);
      url.searchParams.set('error', 'invalid_request');
      if (req.query.state) url.searchParams.set('state', req.query.state);
      return res.redirect(url.toString());
    }
    logStep(rid, 'authorize', { client: client_id, redirect: redirect_uri, resource: resource || '(none)' });
    res.set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'",
    }).send(firebaseSignInHtml({ clientName: registered && registered.clientName, redirectUri: String(redirect_uri) }));
  });

  // ---- /authorize/complete (POST from the sign-in page's JS, body
  // already parsed as JSON by server.js's global express.json()) ----
  app.post('/authorize/complete', async (req, res) => {
    const rid = reqId();
    const { idToken, params } = req.body || {};
    const p = params || {};
    const registered = await getRegisteredClient(p.client_id).catch(() => null);
    const redirectRegistered = !!(registered && Array.isArray(registered.redirectUris) && registered.redirectUris.includes(p.redirect_uri));
    if (!p.redirect_uri || !redirectPolicy.adminRedirectAllowed(String(p.redirect_uri)) || (!allowedRedirectUris().includes(p.redirect_uri) && !redirectRegistered && !chatgpt.staticRedirectOk(p.client_id, p.redirect_uri))) {
      logStep(rid, 'authorize/complete REJECTED bad redirect_uri', { client: p.client_id });
      return res.status(400).json({ error: 'invalid_request', error_description: 'Unrecognized redirect_uri.' });
    }
    let decoded;
    try {
      // true = also refuse a sign-in that was ended (password changed,
      // signed out everywhere).
      decoded = await getAuthAdmin().verifyIdToken(String(idToken || ''), true);
    } catch (e) {
      if (!adminGuard.isTokenProblem(e)) {
        logStep(rid, 'authorize/complete 503 could not verify right now', { client: p.client_id });
        return res.status(503).json({ error: 'temporarily_unavailable', error_description: 'Could not check that sign-in right now. Try again in a minute.' });
      }
      logStep(rid, 'authorize/complete 401 firebase_ok=false', { client: p.client_id });
      return res.status(401).json({ error: 'access_denied', error_description: 'Could not verify that sign-in — try again.' });
    }
    // The same rule as the admin console (api/admin/guard.js): listed AND
    // verified admin email, signed in with the admin password, recently, the
    // pinned account if ADMIN_ALLOWED_UIDS is set, and the second step when
    // ADMIN_REQUIRE_MFA=1. The refusal never says which part failed.
    const verdict = adminGuard.assessConsoleToken(decoded);
    const provider = decoded && decoded.firebase && decoded.firebase.sign_in_provider;
    if (!verdict.ok || decoded.email_verified !== true || provider !== 'password') {
      logStep(rid, `authorize/complete 403 admin=false reason=${verdict.reason}`, { client: p.client_id });
      const mfa = verdict.reason === 'mfa_required';
      return res.status(403).json({ error: 'access_denied', error_description: mfa ? 'This connector needs the second verification step. Sign in again with your authenticator code.' : 'This account cannot authorise the admin connector.' });
    }
    const code = await tokens.createAuthCode({
      clientId: p.client_id,
      redirectUri: p.redirect_uri,
      codeChallenge: p.code_challenge || null,
      codeChallengeMethod: p.code_challenge_method || 'S256',
      resource: p.resource || null, // FIX (§6)
      email: decoded.email,
      uid: decoded.uid,
      scope: normalizeScope(p.scope),
      authTime: decoded.auth_time,
      mfa: !!(decoded.firebase && decoded.firebase.sign_in_second_factor),
    });
    logStep(rid, 'authorize/complete 200 firebase_ok=true admin=true auth_code_issued', { client: p.client_id });
    const url = new URL(p.redirect_uri);
    url.searchParams.set('code', code);
    if (p.state) url.searchParams.set('state', p.state);
    url.searchParams.set('iss', baseUrl(req)); // FIX (§4): RFC 9207 issuer identification
    // Note: this is intentionally JSON + a client-side location.href, not
    // a server-side 302, from THIS endpoint — the sign-in itself only
    // exists as a browser-side Firebase call (this server never sees a
    // password), so the browser must already be alive with JS running
    // when the redirect happens. A raw 302 from here would just be
    // followed silently by the fetch() call above and never move the
    // top-level window at all. `location.href = data.redirect` below
    // performs a real, standard top-level browser navigation to the
    // exact Claude callback URL — indistinguishable, from Claude's OAuth
    // client's point of view, from arriving via a server 302.
    res.json({ redirect: url.toString() });
  });

  // ---- /token ----
  app.post('/token', async (req, res) => {
    const rid = reqId();
    const body = req.body || {};
    try {
      const client = chatgpt.authenticateClient(body, req.headers);
      if (body.grant_type === 'authorization_code') {
        logStep(rid, 'token grant=authorization_code', { client: body.client_id });
        const { email, uid, scope, clientId, resource, authTime, mfa } = await tokens.consumeAuthCode({
          code: body.code, clientId: body.client_id || client.clientId, redirectUri: body.redirect_uri,
          codeVerifier: body.code_verifier, resource: body.resource || null,
          clientAuthenticated: client.authenticated,
        });
        assertAdminGrant(scope);
        assertAdminSignIn({ email, uid, authTime, mfa });
        const access = await tokens.issueAccessToken({ email, uid, scope, clientId, resource, authTime, mfa });
        const refresh_token = await tokens.issueRefreshToken({ email, uid, scope, clientId, resource, authTime, mfa });
        logStep(rid, 'token success', { client: clientId });
        return res.json({ access_token: access.token, token_type: 'Bearer', expires_in: access.expiresIn, refresh_token, scope });
      }
      if (body.grant_type === 'refresh_token') {
        logStep(rid, 'token grant=refresh_token', { client: body.client_id || '(unspecified)' });
        const { email, uid, scope, clientId, resource, authTime, mfa } = await tokens.consumeRefreshToken(body.refresh_token);
        if (chatgpt.isStaticClientId(clientId) && !client.authenticated) throw Object.assign(new Error('invalid_client'), { oauth: true, detail: 'Client secret required.' });
        assertAdminGrant(scope);
        // A refresh cannot outlive the admin sign-in behind it
        // (MCP_ADMIN_SIGNIN_DAYS, default 14 days): the connector then asks
        // the admin to sign in again.
        assertAdminSignIn({ email, uid, authTime, mfa });
        const access = await tokens.issueAccessToken({ email, uid, scope, clientId, resource, authTime, mfa });
        const refresh_token = await tokens.issueRefreshToken({ email, uid, scope, clientId, resource, authTime, mfa });
        logStep(rid, 'token success (refresh)', { client: clientId });
        return res.json({ access_token: access.token, token_type: 'Bearer', expires_in: access.expiresIn, refresh_token, scope });
      }
      logStep(rid, 'token REJECTED unsupported_grant_type', { grant: body.grant_type || '(none)' });
      return res.status(400).json({ error: 'unsupported_grant_type' });
    } catch (e) {
      if (e.oauth) {
        logStep(rid, `token REJECTED ${e.message}`, { client: body.client_id });
        return res.status(e.status || 400).json({ error: e.message, error_description: e.detail });
      }
      // FIX (§9): never leak the raw exception (which could include
      // Firestore/internal details) into the OAuth response body — log
      // it server-side, return only the standard opaque server_error.
      console.error(`[mcp/oauth] rid=${rid} /token failed:`, e.message);
      return res.status(500).json({ error: 'server_error' });
    }
  });
}

// Stage J: the admin /token endpoint only redeems grants minted for the
// ADMIN realm. (The admin MCP gate also refuses non-admin scopes and
// non-admin emails, so this is defence in depth, not the only barrier.)
function assertAdminGrant(scope) {
  if (!String(scope || '').split(/\s+/).includes('admin')) {
    throw Object.assign(new Error('invalid_grant'), { oauth: true, detail: 'This grant was not issued for the admin connector.' });
  }
}

function assertAdminSignIn(grant) {
  const verdict = adminIdentity.assessGrant(grant);
  if (!verdict.ok) {
    throw Object.assign(new Error('invalid_grant'), { oauth: true, detail: adminIdentity.MESSAGES[verdict.reason] || 'Please sign in again.' });
  }
}

function normalizeScope(value) {
  const requested = String(value || 'admin offline_access').split(/\s+/).filter(Boolean);
  const supported = requested.filter(scope => scope === 'admin' || scope === 'offline_access');
  if (!supported.includes('admin')) supported.unshift('admin');
  if (!supported.includes('offline_access')) supported.push('offline_access');
  return [...new Set(supported)].join(' ');
}

module.exports = {
  registerRoutes, baseUrl, allowedRedirectUris,
  // shared with mcp/creatorOauth.js (the creator realm reuses the same
  // client-registration store and logging, but issues its own scope)
  getRegisteredClient, persistClientRegistration, reqId, logStep, assertAdminGrant,
};
