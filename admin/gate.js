'use strict';

/* =========================================================
   LEXDEN NOVA admin sign-in gate (public file)

   This is the only admin code published with the website. It
   draws a sign-in box and nothing else: no admin screens, no
   admin tools, no admin email address.

   1. The person signs in with Firebase (email + password).
   2. The server checks the account (POST /api/admin-session).
      Anything but the verified admin gets the same "Incorrect
      email or password" as a wrong password, and is signed out.
   3. Only then is the admin console program downloaded from the
      server (GET /api/admin-console), straight into memory. It is
      never stored in the browser's cache or the offline cache.
   4. The console locks itself (sign-out + reload, which drops it
      from memory) after 30 minutes without activity, when the
      sign-in is older than the server allows, or when the account
      is signed out in any tab.
   ========================================================= */

const ADMIN_GATE_IDLE_MS = 30 * 60 * 1000;
const ADMIN_GATE_SESSION_MS = 12 * 60 * 60 * 1000; // fallback only; the server sends the real limit (ADMIN_SESSION_MAX_HOURS)
const ADMIN_GATE_SERVER_WAIT_MS = 90000;           // a sleeping Render server can take ~1 minute to wake
const ADMIN_GATE_LOCK_KEY = 'nova_admin_lock_reason';
// Same Firebase Auth module the site already uses (same URL = same instance),
// loaded only when a two-step sign-in is needed.
const ADMIN_GATE_AUTH_MODULE = 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';

// Never let this page be shown inside someone else's frame.
(function adminGateFrameGuard(){
  try{
    if(window.top !== window.self){
      document.documentElement.style.display = 'none';
      window.top.location.replace(window.self.location.href);
    }
  }catch(e){ document.documentElement.style.display = 'none'; }
})();

window.__adminGate = {
  signingIn: false,
  loading: null,
  error: '',
  onAuth(){
    if(window.__adminGate.signingIn) return;
    if(appState.route === '#admin' && !window.__adminConsoleLoaded) renderAdmin();
  },
  lock(reason){ adminGateLock(reason); },
};

(function adminGateReadLockReason(){
  try{
    const r = sessionStorage.getItem(ADMIN_GATE_LOCK_KEY);
    if(r){
      sessionStorage.removeItem(ADMIN_GATE_LOCK_KEY);
      window.__adminGate.error =
        r === 'idle' ? 'Locked after 30 minutes without activity. Sign in again to continue.'
        : r === 'expired' ? 'Your admin sign-in has expired. Please sign in again.'
        : '';
    }
  }catch(e){}
})();

function adminGateFrame(inner){
  return `<div class="admin-overlay"><div class="admin-login">${inner}</div></div>`;
}

// Until the console has been downloaded, this is the page's renderAdmin().
// The console replaces it with its own once it has loaded.
function renderAdmin(){
  const app = $('#app');
  if(!app) return;
  // While a sign-in is in progress the page's background refresh must not
  // redraw the box: that emptied the email/password fields and hid the
  // progress and any error message from the admin.
  if(window.__adminGate.signingIn && $('#adminUnlockBtn')) return;
  if(!window.__fbAuthResolved){
    app.innerHTML = adminGateFrame(`
      <div class="admin-lock-badge">${icon('lock')}</div>
      <p class="text-2 small">Checking your session…</p>`);
    return;
  }
  if(appState.adminAuthed){
    app.innerHTML = adminGateFrame(`
      <div class="admin-lock-badge">${icon('lock')}</div>
      <h2 class="font-display">Opening the admin console</h2>
      <p class="small text-2" id="adminGateNote">Checking your access with the server…</p>
      <div id="adminGateActions"></div>`);
    loadAdminConsole();
    return;
  }
  app.innerHTML = adminGateFrame(`
    <div class="admin-lock-badge">${icon('lock')}</div>
    <h2 class="font-display">Admin sign-in</h2>
    <p class="text-2 small">Restricted area. Every sign-in is recorded.</p>
    <input type="email" id="adminEmail" placeholder="Email" autocomplete="username" autocapitalize="off" spellcheck="false" style="letter-spacing:normal;">
    <input type="password" id="adminPass" placeholder="Password" autocomplete="current-password">
    <div class="flex gap-8">
      <button class="btn btn-primary" id="adminUnlockBtn" onclick="tryAdminLogin()">Sign in</button>
      <button class="btn btn-outline" onclick="navigate('#home')">Cancel</button>
    </div>
    <div id="adminMfaBox"></div>
    <p class="small text-2" id="adminErr" role="alert" style="color:var(--error);"></p>`);
  const errEl = $('#adminErr');
  if(errEl && window.__adminGate.error) errEl.textContent = window.__adminGate.error;
  const passInp = $('#adminPass');
  if(passInp) passInp.addEventListener('keydown', e=>{ if(e.key === 'Enter') tryAdminLogin(); });
}

function adminGateSetNote(text){
  const el = $('#adminGateNote');
  if(el) el.textContent = text;
}

async function adminGateSignOut(){
  try{
    if(window.__fb) await window.__fb.signOut(window.__fb.fbAuth);
  }catch(e){}
}

async function tryAdminLogin(){
  const gate = window.__adminGate;
  const email = ($('#adminEmail')?.value || '').trim();
  const pass = $('#adminPass')?.value || '';
  const errEl = $('#adminErr');
  const btn = $('#adminUnlockBtn');
  const showErr = (msg)=>{ gate.error = msg; if(errEl) errEl.textContent = msg; if(navigator.vibrate) navigator.vibrate([80,40,80]); };
  gate.error = '';
  if(errEl) errEl.textContent = '';
  if(!email || !pass){ showErr('Enter your email and password.'); return; }
  if(!window.__fb){ showErr('Still connecting. Try again in a moment.'); return; }
  if(gate.signingIn) return;

  gate.signingIn = true;
  if(btn){ btn.disabled = true; btn.textContent = 'Signing in…'; }
  const { fbAuth, signInWithEmailAndPassword } = window.__fb;
  try{
    let result;
    try{
      try{
        result = await withTimeout(signInWithEmailAndPassword(fbAuth, email, pass), 8000, 'timeout');
      }catch(firstErr){
        if(!(firstErr && firstErr.message === 'timeout')) throw firstErr;
        if(btn) btn.textContent = 'Still trying…';
        result = await withTimeout(signInWithEmailAndPassword(fbAuth, email, pass), 12000, 'Sign-in is taking too long. Check your connection and try again.');
      }
    }catch(signInErr){
      if(!(signInErr && signInErr.code === 'auth/multi-factor-auth-required')) throw signInErr;
      if(btn) btn.textContent = 'Waiting for your code…';
      result = await adminGateSecondStep(signInErr);
      if(btn) btn.textContent = 'Checking access…';
    }
    if(btn) btn.textContent = 'Checking access…';
    const slow = setTimeout(()=>{ if(btn) btn.textContent = 'Waking the secure server…'; }, 5000);
    let verdict;
    try{ verdict = await adminGateExchange(result.user); }
    finally{ clearTimeout(slow); }
    if(!verdict.ok){
      await adminGateSignOut();
      showErr(verdict.message);
      return;
    }
    if(verdict.refreshToken) await result.user.getIdToken(true);
    try{ localStorage.removeItem('ln_signed_in_uid'); }catch(e){}
    if(typeof window.__novaApplyAdminSession === 'function') window.__novaApplyAdminSession(result.user);
  }catch(e){
    const code = e && e.code;
    showErr(
      (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found' || code === 'auth/invalid-email' || code === 'auth/user-disabled')
        ? 'Incorrect email or password.'
      : code === 'auth/too-many-requests' ? 'Too many attempts. Wait a few minutes before trying again.'
      : code === 'auth/network-request-failed' ? 'Network problem. Check your connection and try again.'
      : (e && e.message && !code) ? e.message
      : 'Could not sign in. Please try again.'
    );
  }finally{
    gate.signingIn = false;
    if(btn){ btn.disabled = false; btn.textContent = 'Sign in'; }
  }
}

// Two-step sign-in: asks for the 6-digit code from the authenticator app.
async function adminGateSecondStep(err){
  const m = await import(ADMIN_GATE_AUTH_MODULE);
  const resolver = m.getMultiFactorResolver(window.__fb.fbAuth, err);
  const hint = (resolver.hints || []).find(h => h.factorId === 'totp');
  if(!hint) throw new Error('This account uses a second step this page cannot show. Use an authenticator app for the admin account.');
  try{
    for(let attempt = 0; attempt < 5; attempt++){
      const code = await adminGateAskCode(attempt ? 'That code did not work. Type the newest code from the app.' : '');
      try{
        return await resolver.resolveSignIn(m.TotpMultiFactorGenerator.assertionForSignIn(hint.uid, code));
      }catch(e){
        if(e && (e.code === 'auth/invalid-verification-code' || e.code === 'auth/missing-code')) continue;
        throw e;
      }
    }
    throw Object.assign(new Error('Too many wrong codes.'), { code: 'auth/too-many-requests' });
  }finally{
    const box = $('#adminMfaBox');
    if(box) box.innerHTML = '';
  }
}

function adminGateAskCode(message){
  return new Promise(resolve=>{
    const box = $('#adminMfaBox');
    if(!box){ resolve(''); return; }
    box.innerHTML = `
      <p class="small text-2">Enter the 6-digit code from your authenticator app.</p>
      <input id="adminMfaCode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="123456">
      <div><button class="btn btn-primary" id="adminMfaBtn" type="button">Verify</button></div>
      <p class="small" style="color:var(--error);">${escapeHtml(message || '')}</p>`;
    const inp = $('#adminMfaCode');
    const submit = ()=>{
      const v = String(inp.value || '').replace(/\D/g, '');
      if(v.length === 6) resolve(v);
    };
    $('#adminMfaBtn').onclick = submit;
    inp.addEventListener('keydown', e=>{ if(e.key === 'Enter') submit(); });
    try{ inp.focus(); }catch(e){}
  });
}

// Explains a failed call to the secure server in words the admin can act on.
function adminGateNetworkMessage(e){
  return (e && e.message === 'timeout')
    ? 'The secure server did not answer in time. Wait a minute and try again.'
    : 'This browser could not connect to the secure server (lexden-nova.onrender.com). Try again; if it keeps happening, turn off data saver, VPN or ad blocking, or use Chrome.';
}

// Asks the server whether this account is the admin. A dropped connection
// (common on mobile data) is retried once before giving up.
async function adminGateExchange(user){
  let r;
  try{
    const token = await user.getIdToken();
    const call = ()=>withTimeout(fetch(API_BASE + '/api/admin-session', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
    }), ADMIN_GATE_SERVER_WAIT_MS, 'timeout');
    try{ r = await call(); }
    catch(first){
      if(first && first.message === 'timeout') throw first;
      await new Promise(res=>setTimeout(res, 2000));
      r = await call();
    }
  }catch(e){
    return { ok:false, message: adminGateNetworkMessage(e) };
  }
  let data = {};
  try{ data = await r.json(); }catch(e){}
  if(r.ok && data && data.ok) return { ok:true, refreshToken: !!data.refreshToken };
  if(r.status === 429) return { ok:false, message:'Too many attempts. Wait 15 minutes and try again.' };
  if(r.status === 503) return { ok:false, message:(data && data.error) || 'The secure server could not check your access right now. Try again in a minute.' };
  if(data && data.code === 'MFA_REQUIRED') return { ok:false, message:'This sign-in needs your second verification step.' };
  if(r.status === 401 || r.status === 403) return { ok:false, message:'Incorrect email or password.' };
  return { ok:false, message:'The secure server could not check your access right now. Try again in a minute.' };
}

function adminGateRetry(message){
  adminGateSetNote(message);
  const box = $('#adminGateActions');
  if(box){
    box.innerHTML = `<div class="flex gap-8">
      <button class="btn btn-primary" onclick="loadAdminConsole()">Try again</button>
      <button class="btn btn-outline" onclick="adminGateLock('')">Sign out</button>
    </div>`;
  }
}

// Downloads the console from the server and starts it. Only ever runs for a
// session the server has just accepted; the server checks again on this call.
function loadAdminConsole(){
  const gate = window.__adminGate;
  if(window.__adminConsoleLoaded) return Promise.resolve();
  if(gate.loading) return gate.loading;
  gate.loading = (async ()=>{
    const user = window.fbAuth && window.fbAuth.currentUser;
    if(!user){ appState.adminAuthed = false; renderAdmin(); return; }
    const box = $('#adminGateActions');
    if(box) box.innerHTML = '';
    adminGateSetNote('Checking your access with the server…');
    const slow = setTimeout(()=>adminGateSetNote('Waking the secure server. This can take up to a minute…'), 5000);
    let r;
    try{
      const token = await user.getIdToken();
      r = await withTimeout(fetch(API_BASE + '/api/admin-console', {
        headers: { Authorization: 'Bearer ' + token },
        cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
      }), ADMIN_GATE_SERVER_WAIT_MS, 'timeout');
    }catch(e){
      clearTimeout(slow);
      adminGateRetry(adminGateNetworkMessage(e));
      return;
    }
    clearTimeout(slow);
    if(r.status === 401 || r.status === 403){
      let data = {};
      try{ data = await r.json(); }catch(e){}
      await adminGateSignOut();
      appState.adminAuthed = false;
      window.__adminGate.error = data.code === 'SIGN_IN_AGAIN'
        ? 'Your admin sign-in has expired. Please sign in again.'
        : 'Please sign in again.';
      renderAdmin();
      return;
    }
    if(r.status === 429){ adminGateRetry('Too many attempts. Wait 15 minutes and try again.'); return; }
    const until = Number(r.headers.get('x-nova-session-expires'));
    if(Number.isFinite(until) && until > 0) gate.expiresAt = until;
    const type = (r.headers.get('content-type') || '').toLowerCase();
    if(!r.ok || !type.includes('javascript')){
      adminGateRetry('The secure server could not open the console right now. Try again in a minute.');
      return;
    }
    const source = await r.text();
    const url = URL.createObjectURL(new Blob([source, '\n//# sourceURL=nova-admin-console.js\n'], { type: 'text/javascript' }));
    try{
      await new Promise((resolve, reject)=>{
        const s = document.createElement('script');
        s.src = url;
        s.onload = resolve;
        s.onerror = ()=>reject(new Error('console failed to start'));
        document.body.appendChild(s);
      });
    }catch(e){
      adminGateRetry('The console could not start. Reload the page and try again.');
      return;
    }finally{
      URL.revokeObjectURL(url);
    }
    window.__adminConsoleLoaded = true;
    adminGateStartLocks(user);
    try{ logActivity('Admin', 'Opened the admin console'); }catch(e){}
    renderAdmin(); // the console's own renderAdmin from here on
    if(window.__leadsError && typeof refreshLeads === 'function'){ window.__leadsCache = null; refreshLeads(); }
  })().finally(()=>{ gate.loading = null; });
  return gate.loading;
}

// Sign out (unless already signed out) and reload, which drops the console
// from memory. The sign-in box explains why on the next load.
async function adminGateLock(reason){
  try{ if(reason) sessionStorage.setItem(ADMIN_GATE_LOCK_KEY, reason); }catch(e){}
  window.__explicitSignOut = true;
  await adminGateSignOut();
  location.replace(location.pathname + '#admin');
  location.reload();
}

function adminGateStartLocks(user){
  let last = Date.now();
  const touch = ()=>{ last = Date.now(); };
  ['pointerdown','keydown','wheel','touchstart','input'].forEach(ev=>window.addEventListener(ev, touch, { passive:true, capture:true }));
  const check = ()=>{ if(Date.now() - last > ADMIN_GATE_IDLE_MS) adminGateLock('idle'); };
  setInterval(check, 30000);
  document.addEventListener('visibilitychange', ()=>{ if(!document.hidden) check(); });
  // Also end the console when the sign-in itself becomes too old for the server.
  // The server's limit wins; the sign-in time plus 12 hours is only a fallback.
  const lockAt = (until)=>{
    const left = until - Date.now();
    setTimeout(()=>adminGateLock('expired'), Math.max(1000, Math.min(left, 2147483000)));
  };
  const fromServer = Number(window.__adminGate && window.__adminGate.expiresAt);
  if(Number.isFinite(fromServer) && fromServer > 0){ lockAt(fromServer); return; }
  user.getIdTokenResult().then(res=>{
    const authMs = Date.parse(res.authTime);
    if(Number.isFinite(authMs)) lockAt(authMs + ADMIN_GATE_SESSION_MS);
  }).catch(()=>{});
}
