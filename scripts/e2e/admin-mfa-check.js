// Browser check (Playwright). Not part of npm test: run with
//   node scripts/e2e/<this file> .
// Firebase and the API are stubbed; nothing real is contacted.
// End-to-end check of the admin sign-in gate with Firebase and the API stubbed.
// usage: node scripts/e2e/<file> [repoRoot]
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const root = path.resolve(process.argv[2] || '.');

const ADMIN_EMAIL = 'owner@example.com', ADMIN_PASS = 'correct-horse';
const SHOP_EMAIL = 'shopper@example.com', SHOP_PASS = 'shopper-pass';

// Static server for the PUBLIC site only (as Pages would serve it after the switch).
const site = require(path.join(root, 'scripts/build-public-site.js'));
const outDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nova-site-'));
site.buildPublicSite(root, outDir);
const types = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.json':'application/json', '.png':'image/png' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(outDir, p);
  if (!f.startsWith(outDir) || !fs.existsSync(f)) { res.writeHead(404); return res.end('nf'); }
  res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
}).listen(0);

const authStub = `
const listeners = [];
let current = null;
function makeUser(email){
  const admin = email === ${JSON.stringify(ADMIN_EMAIL)};
  const u = { uid: admin ? 'admin-uid' : 'shop-uid', email, displayName:'', isAnonymous:false,
    providerData:[{providerId:'password'}], _claim:false,
    async getIdToken(force){ if(force && admin && window.__serverMarked) u._claim = true; return 'tok-' + u.uid + '-' + 'x'.repeat(30); },
    async getIdTokenResult(){ return { claims: u._claim ? { nova_admin:true } : {}, authTime: new Date().toUTCString() }; } };
  return u;
}
export function getAuth(){ return window.__stubAuth || (window.__stubAuth = { get currentUser(){ return current; } }); }
export function onAuthStateChanged(auth, cb){ listeners.push(cb); setTimeout(()=>cb(current), 50); return ()=>{}; }
export function getMultiFactorResolver(auth, err){ return { hints:[{factorId:'totp', uid:'f1'}], async resolveSignIn(a){ if(a.code!=='123456') throw Object.assign(new Error('bad'),{code:'auth/invalid-verification-code'}); current = makeUser(${JSON.stringify(ADMIN_EMAIL)}); listeners.forEach(cb=>cb(current)); return { user: current }; } }; }
export class TotpMultiFactorGenerator { static assertionForSignIn(uid, code){ return { uid, code }; } static async generateSecret(){ return { secretKey:'JBSWY3DPEHPK3PXP', generateQrCodeUrl:(a,i)=>'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP' }; } static assertionForEnrollment(s, code){ return { code }; } }
export function multiFactor(user){ return { enrolledFactors: window.__enrolled||[], async getSession(){ return {}; }, async enroll(a){ if(a.code!=='654321') throw Object.assign(new Error('bad'),{code:'auth/invalid-verification-code'}); window.__enrolled=[{factorId:'totp', displayName:'Authenticator app'}]; } }; }
export async function signInWithEmailAndPassword(auth, email, pass){
  window.__signInCalls = (window.__signInCalls||0)+1;
  if(window.__mfaRequired && email === ${JSON.stringify(ADMIN_EMAIL)} && pass === ${JSON.stringify(ADMIN_PASS)}) throw Object.assign(new Error('mfa'), { code:'auth/multi-factor-auth-required' });
  const ok = (email === ${JSON.stringify(ADMIN_EMAIL)} && pass === ${JSON.stringify(ADMIN_PASS)}) || (email === ${JSON.stringify(SHOP_EMAIL)} && pass === ${JSON.stringify(SHOP_PASS)});
  if(!ok) throw Object.assign(new Error('bad'), { code:'auth/invalid-credential' });
  current = makeUser(email); listeners.forEach(cb=>cb(current)); return { user: current };
}
export async function signOut(){ current = null; listeners.forEach(cb=>cb(null)); }
export async function setPersistence(){ }
export const browserLocalPersistence = {};
export async function getRedirectResult(){ return null; }
export class GoogleAuthProvider { setCustomParameters(){} }
export class EmailAuthProvider { static credential(){ return {}; } }
export async function createUserWithEmailAndPassword(){ throw new Error('n/a'); }
export async function updateProfile(){}
export async function signInWithPopup(){ throw new Error('n/a'); }
export async function signInWithRedirect(){ throw new Error('n/a'); }
export async function fetchSignInMethodsForEmail(){ return []; }
export async function sendPasswordResetEmail(){}
export async function reauthenticateWithCredential(){}
export function getAdditionalUserInfo(){ return null; }
`;
const fsStub = `
const snap = (id)=>({ id, exists:()=>false, data:()=>({}) });
export function getFirestore(){ return {}; }
export function doc(...a){ return { id: a[a.length-1] }; }
export async function getDoc(ref){ return snap(ref.id); }
export async function setDoc(){} export function collection(){ return {}; }
export async function getDocs(){ return { docs:[], forEach(){}, size:0, empty:true }; }
export async function deleteDoc(){} export function query(){ return {}; } export function where(){ return {}; }
export function orderBy(){ return {}; } export async function updateDoc(){} export function increment(n){ return n; } export function limit(){ return {}; } export function writeBatch(){ return { set(){}, async commit(){} }; }
`;
const appStub = `export function initializeApp(){ return {}; }`;
const msgStub = `export function getMessaging(){ return {}; } export async function getToken(){ return ''; } export function onMessage(){} export async function isSupported(){ return false; }`;

(async () => {
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const requests = [];
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('request', r => requests.push(r.url()));
  let consoleCalls = 0, sessionCalls = 0;
  const consoleSrc = fs.readFileSync(path.join(root, 'admin-console/admin.js'), 'utf8');
  await ctx.route('https://www.gstatic.com/**', route => {
    const u = route.request().url();
    const body = u.includes('firebase-auth') ? authStub : u.includes('firebase-firestore') ? fsStub : u.includes('firebase-messaging') ? msgStub : appStub;
    route.fulfill({ status: 200, contentType: 'text/javascript', body, headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  await ctx.route('https://fonts.googleapis.com/**', r => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  await ctx.route('https://lexden-nova.onrender.com/**', async route => {
    const rq = route.request(); const u = new URL(rq.url());
    const authz = rq.headers()['authorization'] || '';
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type' };
    if (rq.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (u.pathname === '/api/admin-session') {
      sessionCalls++;
      if (authz.includes('admin-uid')) { await page.evaluate(()=>{ window.__serverMarked = true; }); return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ ok: true, refreshToken: true }) }); }
      return route.fulfill({ status: 403, contentType: 'application/json', headers: cors, body: JSON.stringify({ ok: false, code: 'DENIED', error: 'x' }) });
    }
    if (u.pathname === '/api/admin-console') {
      consoleCalls++;
      if (authz.includes('admin-uid')) return route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', headers: cors, body: consoleSrc });
      return route.fulfill({ status: 403, contentType: 'application/json', headers: cors, body: JSON.stringify({ ok: false, code: 'DENIED' }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ ok: true }) });
  });

  const out = {};
  await page.goto(base + '/admin/', { waitUntil: 'load' });
  await page.waitForSelector('#adminEmail', { timeout: 15000 });
  // enrollment first (no MFA yet)
  await page.fill('#adminEmail', ADMIN_EMAIL); await page.fill('#adminPass', ADMIN_PASS);
  await page.click('#adminUnlockBtn');
  await page.waitForSelector('.admin-shell', { timeout: 20000 });
  await page.waitForFunction(() => /Set up an authenticator app/.test(document.querySelector('#adminMfaCard')?.textContent||''));
  out.cardOff = (await page.textContent('#adminMfaCard')).replace(/\s+/g,' ').trim();
  await page.click('text=Set up an authenticator app');
  await page.waitForSelector('#adminMfaEnrollCode');
  out.cardKey = (await page.textContent('#adminMfaCard')).includes('JBSW Y3DP EHPK 3PXP');
  await page.fill('#adminMfaEnrollCode', '000000'); await page.click('#adminMfaCard >> text=Turn on');
  await page.waitForFunction(() => /did not match/.test(document.querySelector('#adminMfaCard')?.textContent||''));
  out.enrollWrongCode = true;
  await page.fill('#adminMfaEnrollCode', '654321'); await page.click('#adminMfaCard >> text=Turn on');
  await page.waitForFunction(() => /On\. Every admin sign-in/.test(document.querySelector('#adminMfaCard')?.textContent||''));
  out.enrolled = true;
  await page.screenshot({ path: require('path').join(require('os').tmpdir(), 'mfa-card.png') });
  // sign out and sign in again with MFA required
  const nav = page.waitForNavigation({ timeout: 10000 }).catch(()=>null);
  await page.evaluate(() => window.__fb.signOut(window.__fb.fbAuth)); await nav;
  await page.waitForSelector('#adminEmail', { timeout: 15000 });
  await page.evaluate(() => { window.__mfaRequired = true; });
  await page.fill('#adminEmail', ADMIN_EMAIL); await page.fill('#adminPass', ADMIN_PASS);
  await page.click('#adminUnlockBtn');
  await page.waitForSelector('#adminMfaCode', { timeout: 10000 });
  out.codePromptShown = true;
  out.consoleBeforeCode = await page.evaluate(() => typeof adminDashboard === 'function');
  await page.fill('#adminMfaCode', '111111'); await page.click('#adminMfaBtn');
  await page.waitForFunction(() => /did not work/.test(document.querySelector('#adminMfaBox')?.textContent||''));
  out.wrongCodeRetry = true;
  await page.fill('#adminMfaCode', '123456'); await page.click('#adminMfaBtn');
  await page.waitForSelector('.admin-shell', { timeout: 20000 });
  out.consoleAfterCode = true;
  out.pageErrors = errors;
  console.log(JSON.stringify(out, null, 2));
  await browser.close(); server.close();
})().catch(e => { console.error(e); process.exit(1); });
