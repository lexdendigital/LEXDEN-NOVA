'use strict';

/* ---------------- CONTINUE WITH COURSEMATES ----------------
   The third way to sign in, beside Google and email/password. Coursemates
   sends the student back to #coursemates/<one-time code>/<state>/<where to go>.
   This file must load before boot.js: it takes the code out of the address
   before anything else reads or saves it. The server does the checking
   (api/coursemates-signin.js). */
const COURSEMATES_URL = 'https://coursemates.lexdendigital.workers.dev/app/connect';
const COURSEMATES_STATE_KEY = 'ln_coursemates_state';

function parseCoursematesHash(hash){
  const m = /^#coursemates\/([0-9a-f]{64})\/([A-Za-z0-9]{16,64}|-)\/(product\/[A-Za-z0-9_-]{1,80}|orders|profile)$/.exec(hash || '');
  return m ? { code:m[1], state:m[2], to:'#'+m[3] } : null;
}
let __coursematesReturn = parseCoursematesHash(location.hash);
if(/^#coursemates\//.test(location.hash)){
  // replaceState: the code never stays in the address bar or in the history.
  history.replaceState(history.state, '', location.pathname + location.search + (__coursematesReturn ? __coursematesReturn.to : '#home'));
}

function startCoursematesSignIn(){
  const state = Array.from(crypto.getRandomValues(new Uint8Array(16)), b=>b.toString(16).padStart(2,'0')).join('');
  try{ localStorage.setItem(COURSEMATES_STATE_KEY, JSON.stringify({ state, at:Date.now() })); }catch(e){}
  location.href = COURSEMATES_URL + '?to=profile&s=' + state;
}
// True only when this same browser asked for the sign-in in the last 30 minutes.
function takeCoursematesState(state){
  let saved = null;
  try{ saved = JSON.parse(localStorage.getItem(COURSEMATES_STATE_KEY) || 'null'); localStorage.removeItem(COURSEMATES_STATE_KEY); }catch(e){}
  return !!(saved && saved.state === state && Date.now() - saved.at < 30*60*1000);
}
function coursematesOverlay(html){
  $('#coursematesOverlay')?.remove();
  if(!html) return;
  const el = document.createElement('div');
  el.id = 'coursematesOverlay';
  el.className = 'modal-overlay';
  el.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.65);z-index:960;display:flex;align-items:center;justify-content:center;padding:20px;';
  el.innerHTML = `<div class="card" role="alertdialog" aria-label="Sign in with Coursemates" style="max-width:360px;width:100%;padding:22px;text-align:center;">${html}</div>`;
  document.body.appendChild(el);
}
async function waitForNovaAuth(){
  for(let i=0; i<150; i++){
    if(window.__signInWithCoursemates && window.__fbAuthResolved) return true;
    await new Promise(r=>setTimeout(r,100));
  }
  return false;
}
async function finishCoursematesSignIn(){
  const back = __coursematesReturn;
  __coursematesReturn = null;
  if(!back) return;
  const asked = back.state !== '-' && takeCoursematesState(back.state);
  coursematesOverlay('<div class="gsi-spinner" style="margin:0 auto 14px;"></div><p class="text-2 small" role="status">Signing you in with Coursemates…</p>');
  try{
    // The code lives five minutes, so it is used first, while Firebase is still loading.
    const [res, ready] = await Promise.all([
      withTimeout(fetch(API_BASE+'/api/coursemates-signin', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ code:back.code }) }), 60000, 'Coursemates sign-in timed out.'),
      waitForNovaAuth(),
    ]);
    const data = await res.json().catch(()=>({}));
    if(!res.ok || !data.ok){
      coursematesOverlay('');
      toast(data.error || 'Sign-in did not finish. Please try again.', 'error');
      if(data.code === 'USE_NOVA_SIGN_IN') navigate('#login');
      return;
    }
    if(!ready) throw new Error('Sign-in is not ready');
    const now = window.fbAuth && window.fbAuth.currentUser;
    if(now && now.uid === data.uid){ coursematesOverlay(''); return; }
    const go = async ()=>{
      coursematesOverlay('<div class="gsi-spinner" style="margin:0 auto 14px;"></div><p class="text-2 small" role="status">Signing you in…</p>');
      try{
        await window.__signInWithCoursemates(data.token, data.isNew, data.uid);
        coursematesOverlay('');
        toast('Signed in!', 'success');
        applyPendingFeedLikeIfAny();
        render();
      }catch(e){ console.warn('Coursemates sign-in failed', e); coursematesOverlay(''); toast('Sign-in did not finish. Please try again.', 'error'); }
    };
    // Straight in only when this browser asked for it and nobody else is signed in here.
    // Otherwise the person sees whose account it is first, so a link from someone
    // else can never quietly sign them in to the wrong account.
    if(asked && !now) return go();
    coursematesOverlay(`
      <h2 class="font-display" style="margin-bottom:6px;">Continue as ${escapeHtml(data.name || data.email)}?</h2>
      <p class="text-2 small" style="margin-bottom:18px;">Your Coursemates account, ${escapeHtml(data.email)}.${now ? ' This signs out the account that is open here now.' : ''}</p>
      <div class="flex gap-8"><button class="btn btn-outline" style="flex:1;" id="cmNo">Not me</button><button class="btn btn-primary" style="flex:1;" id="cmYes">Continue</button></div>`);
    $('#cmNo').onclick = ()=>coursematesOverlay('');
    $('#cmYes').onclick = go;
    $('#cmYes').focus();
  }catch(e){
    console.warn('Coursemates sign-in failed', e);
    coursematesOverlay('');
    toast('Coursemates sign-in did not finish. Check your connection and try again.', 'error');
  }
}
