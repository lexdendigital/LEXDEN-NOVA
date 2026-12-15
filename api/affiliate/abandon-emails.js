// /api/affiliate/abandon-emails.js
//
// Lifecycle recovery processor for product views, started checkouts and
// started sign-ups. Cron-callable. It never trusts "email sent" alone:
// before each send it checks whether the shopper has already completed
// the purchase/account so completed actions suppress stale reminders.

const { getDb } = require('./shared');
const { readCatalogList } = require('../core/catalog-store');
const { queueEmailBackground } = require('../email-shared');
const { getAuth } = require('firebase-admin/auth');

const HOUR = 60 * 60 * 1000;
const BATCH_LIMIT = 150;
// Security fix (NOVA 2.0, audit finding #7): productViewEvents can be written by
// anyone, so nothing in an event is trusted except the productId (looked up in
// the catalogue) and the recipient. Names and links are rebuilt here from the
// catalogue and a fixed site address, and each address gets at most one
// lifecycle email per day.
const SITE = (process.env.PUBLIC_SITE_URL || 'https://lexdendigital.github.io/LEXDEN-NOVA/').replace(/\/?$/, '/');
const ONE_PER_ADDRESS_MS = 24 * HOUR;
const crypto = require('crypto');

function firstName(v){
  const w = String(v || '').trim().split(/\s+/)[0] || '';
  return /^[\p{L}' -]{1,30}$/u.test(w) ? w : undefined;
}
function productLink(id){ return SITE + 'index.html#product/' + encodeURIComponent(String(id)); }
async function loadCatalog(db){
  for (const id of ['publicProducts', 'products']) {
    try {
      const list = await readCatalogList(db, id);
      if (list.length) {
        const map = new Map();
        for (const p of list) if (p && p.id != null && String(p.status || '').toLowerCase() !== 'draft') map.set(String(p.id), p);
        return map;
      }
    } catch (_) { /* try the next document */ }
  }
  return new Map();
}
function addressKey(email){ return crypto.createHash('sha256').update(String(email).toLowerCase()).digest('hex').slice(0, 40); }
async function recentlyEmailed(db, email, now){
  try {
    const snap = await db.collection('lifecycleEmailLog').doc(addressKey(email)).get();
    return snap.exists && now - toMs((snap.data() || {}).lastSentAt) < ONE_PER_ADDRESS_MS;
  } catch (_) { return false; }
}
async function noteEmailed(db, email, now){
  try { await db.collection('lifecycleEmailLog').doc(addressKey(email)).set({ lastSentAt: new Date(now) }, { merge: true }); } catch (_) {}
}

function toMs(v){
  if(!v) return 0;
  if(typeof v.toMillis === 'function') return v.toMillis();
  if(v instanceof Date) return v.getTime();
  const n = new Date(v).getTime();
  return Number.isFinite(n) ? n : 0;
}
function due(v, waitMs, now){ return toMs(v.ts) > 0 && now - toMs(v.ts) >= waitMs; }

async function hasBought(db, v){
  if(!v.email || !v.productId) return false;
  const snap = await db.collection('orders')
    .where('email','==',v.email)
    .where('productId','==',v.productId)
    .limit(1).get();
  return !snap.empty;
}
async function accountExists(email){
  if(!email) return false;
  try{ await getAuth().getUserByEmail(email); return true; }
  catch(e){
    if(e && e.code === 'auth/user-not-found') return false;
    throw e;
  }
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type','application/json; charset=utf-8');
  res.setHeader('Cache-Control','no-store');

  let db;
  try{ db = getDb(); }
  catch(e){ return res.status(500).json({ok:false,error:e.message}); }

  let snap;
  try{
    // Single-field query avoids requiring a new composite Firestore index.
    // Per-event timing is checked in JS below.
    snap = await db.collection('productViewEvents')
      .where('emailed','==',false)
      .limit(BATCH_LIMIT).get();
  }catch(e){
    return res.status(500).json({ok:false,error:'Query failed: '+e.message});
  }

  const now = Date.now();
  let sent=0, skipped=0, waiting=0, errors=0;
  const catalog = await loadCatalog(db);

  for(const doc of snap.docs){
    const v=doc.data()||{};
    const type=v.eventType || 'product_view';
    try{
      if(!v.email || !/^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}\.[a-z]{2,}$/i.test(String(v.email))){ await doc.ref.update({emailed:true,skipReason:'missing_email'}); skipped++; continue; }
      const product = v.productId != null ? catalog.get(String(v.productId)) : null;
      if(type !== 'signup_started' && !product){ await doc.ref.update({emailed:true,skipReason:'unknown_product'}); skipped++; continue; }
      if(await recentlyEmailed(db, v.email, now)){ waiting++; continue; }

      if(type === 'checkout_started'){
        const stage=Number(v.stage||0);
        const waitMs=stage===0 ? 2*HOUR : 22*HOUR; // ~2h, then ~24h total
        if(!due(v,waitMs,now)){ waiting++; continue; }
        if(await hasBought(db,v)){
          await doc.ref.update({emailed:true,completed:true,skipReason:'order_completed'});
          skipped++; continue;
        }
        queueEmailBackground({
          templateKey: stage===0 ? 'checkout_recovery_1' : 'checkout_recovery_2',
          to:{email:v.email,name:firstName(v.name)},
          params:{
            FIRSTNAME:firstName(v.name),
            product_name:String(product.name||'your selected item').slice(0,120),
            product_url:productLink(product.id),
            checkout_url:productLink(product.id),
          }
        });
        await noteEmailed(db, v.email, now);
        if(stage===0) await doc.ref.update({stage:1,ts:new Date(),emailed:false,lastEmail:'checkout_recovery_1'});
        else await doc.ref.update({stage:2,emailed:true,lastEmail:'checkout_recovery_2'});
        sent++; continue;
      }

      if(type === 'signup_started'){
        if(!due(v,6*HOUR,now)){ waiting++; continue; }
        if(await accountExists(v.email)){
          await doc.ref.update({emailed:true,completed:true,skipReason:'account_created'});
          skipped++; continue;
        }
        queueEmailBackground({
          templateKey:'signup_recovery',
          to:{email:v.email,name:firstName(v.name)},
          params:{
            FIRSTNAME:firstName(v.name),
            signup_url:SITE + 'index.html#signup'
          }
        });
        await noteEmailed(db, v.email, now);
        await doc.ref.update({emailed:true,lastEmail:'signup_recovery'});
        sent++; continue;
      }

      // Legacy/normal product-view abandonment remains exactly one reminder.
      if(!due(v,1*HOUR,now)){ waiting++; continue; }
      if(!v.productId){ await doc.ref.update({emailed:true,skipReason:'missing_product'}); skipped++; continue; }
      if(await hasBought(db,v)){
        await doc.ref.update({emailed:true,completed:true,skipReason:'order_completed'});
        skipped++; continue;
      }
      queueEmailBackground({
        templateKey:'abandoned_product',
        to:{email:v.email,name:firstName(v.name)},
        params:{
          product_name:String(product.name||'that product').slice(0,120),
          product_url:productLink(product.id)
        }
      });
      await noteEmailed(db, v.email, now);
      await doc.ref.update({emailed:true,lastEmail:'abandoned_product'});
      sent++;
    }catch(e){
      errors++;
      console.error('lifecycle email failed for '+doc.id+':',e.message);
    }
  }

  return res.status(200).json({ok:true,sent,skipped,waiting,errors,checked:snap.size});
};
