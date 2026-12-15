// /api/verify-paystack.js
//
// LEXDEN NOVA — server-side Paystack payment verification.
//
// WHY THIS EXISTS
// The frontend (index.html) can only hold Paystack's PUBLIC key — that's
// safe to expose in a browser. But "was this payment actually paid?" must
// be checked with the SECRET key, which must never reach client code.
// This function is that check: it takes a payment reference from the
// browser, asks Paystack's server directly (using the secret key from an
// environment variable) whether that reference was really paid, and only
// if Paystack confirms it does it write an "orders" document to Firestore
// and hand back a signed delivery link. The browser is never trusted on
// its own say-so.
//
// CONTRACT WITH index.html (do not change without updating both sides)
// Request:  POST { reference, uid, email, productId, productName, delivery? }
//           delivery is OPTIONAL — only sent for PHYSICAL products (see
//           openDeliveryDetailsModal/startPaystackCheckout in index.html):
//           { name, phone, address, city?, state?, country }
// Response: 200 { ok:true }                     — verified, order written
//           200 { ok:false, error:'...' }        — not verified yet / failed
//           (any other status is treated by the client as "pending" too)
//
// ENVIRONMENT VARIABLES REQUIRED (Render → Service → Environment)
//   PAYSTACK_SECRET_KEY     sk_live_xxxx or sk_test_xxxx, from Paystack
//                            Dashboard → Settings → API Keys & Webhooks
//   FIREBASE_PROJECT_ID      "lexden-nova" (from firebaseConfig.projectId
//                            in index.html)
//   FIREBASE_CLIENT_EMAIL    from a Firebase service account JSON
//                            (Firebase Console → Project settings →
//                            Service accounts → Generate new private key)
//   FIREBASE_PRIVATE_KEY     from the same service account JSON. Render's
//                            UI stores newlines as literal "\n" — this file
//                            converts them back automatically, so paste the
//                            key exactly as it appears in the JSON,
//                            including "-----BEGIN PRIVATE KEY-----".
//
// This file uses firebase-admin, which is NOT the same package as the
// firebase/* SDK the browser uses. It must be installed as a dependency
// (see package.json).
//
// CONVERTED FOR RENDER (from the original Vercel version):
//   - ESM `import` → CommonJS `require` (Render runs this file directly
//     with plain `node server.js`, no build step to transpile ESM).
//   - Vercel's `waitUntil()` (from `@vercel/functions`, which kept a
//     serverless function alive briefly after the response to finish
//     background work) is gone — Render's free Web Service is a normal
//     always-on Node process, so a "fire and forget" async call (just
//     invoking the function without awaiting it) keeps running just fine
//     on its own; nothing freezes the process after the response is sent.
//   - The CJ-order background trigger used to build its own URL from
//     Vercel's auto-injected `VERCEL_URL`. Render has no equivalent for a
//     same-process call, so this now calls cj-order.js's handler directly
//     in-process (a plain function call with a fake req/res) instead of
//     making a real HTTP round trip to itself — simpler and one less
//     thing that can fail (no self-networking, no URL to configure).

const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { queueEmailBackground } = require('./email-shared');
const cjOrderHandler = require('./cj-order');
const { resolveProductSelection } = require('./product-variants');
const catalogStore = require('./core/catalog-store');
const { validateProviderNeutralQuote } = require('./fulfillment/quote-validation');
const { createFulfillmentDispatcher } = require('./fulfillment/order-dispatcher');
const { getShippingPolicy } = require('./fulfillment/policy');
const { paystackKeyCandidates, getPaymentMode, transactionModeAllowed } = require('./_paystackMode');
const orderAccess = require('./payments/order-access');
// LEXDEN NOVA CREATOR (Stages D/E/F): creator-product purchases are a
// second catalog (products/{id}), checked ONLY after the legacy lookup
// misses, so the proven legacy checkout path is untouched.
const { grantEntitlement, resolveCreatorProductPrice } = require('./creator/entitlements');
const { createFulfillment } = require('./creator/fulfillment');
const checkout = require('./creator/checkout');
const { attributeCreatorEarning } = require('./creator/ledger');
// Stage G: per-creator CJ dropshipping. A paid CJ_DROPSHIP order is placed in
// the CREATOR'S own CJ account (never NOVA's), idempotently, in the background.
const { createCjOrderForFulfillment } = require('./supplier/orders');

// Mirrors PAYSTACK_CHARGEABLE_CURRENCIES in index.html. Keep these two
// lists identical — see the comment above that array in index.html.
const PAYSTACK_CHARGEABLE_CURRENCIES = ['NGN', 'USD'];

// FIX: previously this function only asked "was this reference really
// paid?" — it never checked "...for the right amount." Paystack confirms
// a reference was paid, but the amount charged is chosen client-side
// (index.html's startPaystackCheckout). A tampered client could still
// open a genuine, verifiable Paystack payment for far less than the
// product's real price. This reads the product's real price straight
// from Firestore's public REST API (same trusted pattern used by
// api/_shared.js) and rejects underpayment before writing the order.
const FIRESTORE_PROJECT = 'lexden-nova';

function countryCodeForShipping(value) {
  const text = String(value || '').trim();
  if (/^[A-Z]{2}$/.test(text)) return text;
  return ({ nigeria: 'NG', 'united states': 'US', 'united kingdom': 'GB', ghana: 'GH', kenya: 'KE', 'south africa': 'ZA' })[text.toLowerCase()] || null;
}
function timestampMillis(value) {
  if (value && typeof value.toMillis === 'function') return value.toMillis();
  if (value && typeof value.toDate === 'function') return value.toDate().getTime();
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : null;
}
function fsValue(v) {
  if (v == null) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fsValue);
  if ('mapValue' in v) return fsFields(v.mapValue.fields || {});
  return null;
}
function fsFields(fields) {
  const out = {};
  for (const k in fields) out[k] = fsValue(fields[k]);
  return out;
}

// Fetches `catalog/{docId}` via Firestore's public REST API. Returns null
// (never throws) on any failure — callers must decide what "couldn't
// verify" means for their own logic.
// 20s cache: the whole products catalog doc was re-downloaded on every
// payment (often hundreds of KB). A stale price can only matter if the admin
// changed it in the last 20s, and the underpayment check below re-reads fresh
// before it ever rejects, so a cached price can never wrongly fail a payment.
const CATALOG_TTL_MS = 20 * 1000;
const catalogCache = new Map(); // docId -> { at, data }
async function getCatalogDoc(docId, opts = {}) {
  const hit = catalogCache.get(docId);
  if (!opts.fresh && hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.data;
  // Trusted read first: catalog/products is admin-only (it holds supplier
  // costs and paid delivery links), so the public REST read below is only a
  // fallback for installs whose rules still allow it.
  const isList = docId === 'products' || docId === 'publicProducts';
  try {
    if (isList) {
      // Product lists may span several storage pages (api/core/catalog-store.js).
      const out = await catalogStore.readCatalogDoc(getDb(), docId);
      if (out) {
        catalogCache.set(docId, { at: Date.now(), data: out });
        return out;
      }
    } else {
      const snap = await getDb().collection('catalog').doc(docId).get();
      if (snap.exists) {
        const out = snap.data() || {};
        catalogCache.set(docId, { at: Date.now(), data: out });
        return out;
      }
    }
  } catch (e) {
    console.warn('catalog admin read failed, trying public read:', e.message);
  }
  if (isList) {
    try {
      const out = await catalogStore.readCatalogDocRest(FIRESTORE_PROJECT, docId, fetch, 5000);
      if (!out) return hit ? hit.data : null;
      catalogCache.set(docId, { at: Date.now(), data: out });
      return out;
    } catch {
      return hit ? hit.data : null;
    }
  }
  const url = `https://firestore.googleapis.com/v1/projects/${FIRESTORE_PROJECT}/databases/(default)/documents/catalog/${docId}`;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5000);
    const r = await fetch(url, { signal: ctl.signal });
    clearTimeout(timer);
    if (!r.ok) return hit ? hit.data : null;
    const data = await r.json();
    if (!data || !data.fields) return hit ? hit.data : null;
    const out = fsFields(data.fields);
    catalogCache.set(docId, { at: Date.now(), data: out });
    return out;
  } catch {
    return hit ? hit.data : null; // stale beats nothing
  }
}

// Returns the amount (in `currency`'s major unit) this product should
// have cost at checkout time, using the same formula as index.html's
// startPaystackCheckout: (salePrice || price) * exchangeRates[currency].
// Returns null if the real price genuinely can't be determined server-
// side (missing catalog/settings, unknown product, etc.) — callers treat
// null as "can't validate" rather than "free", so a lookup failure never
// accidentally lets a payment through.
async function getExpectedAmount(productId, currency, variantId, opts = {}) {
  const [productsDoc, settingsDoc] = await Promise.all([
    getCatalogDoc('products', opts),
    getCatalogDoc('settings', opts),
  ]);
  const list = productsDoc && Array.isArray(productsDoc.list) ? productsDoc.list : null;
  const product = list && list.find(p => p && String(p.id) === String(productId));
  if (!product) return null;
  if (product.free && !Array.isArray(product.variants)) return { price: 0, variant: null, variantId: null, variantName: null, product };
  const selection = resolveProductSelection(product, variantId, currency, settingsDoc);
  return selection ? { ...selection, product } : null;
}

// ---- Paid digital delivery ----
// The download/access link of a paid digital product lives only in the
// private catalogue (shopper pages get js/public-view.js's copy, which never
// carries it). It is handed out here, only after Paystack has confirmed the
// payment for this reference. Physical, secure-access (one-time link) and
// creator products have their own delivery paths and get nothing here.
async function digitalDeliveryUrl(productId, variantId) {
  if (!productId) return null;
  try {
    const doc = await getCatalogDoc('products');
    const list = doc && Array.isArray(doc.list) ? doc.list : [];
    const p = list.find((x) => x && String(x.id) === String(productId));
    if (!p || String(p.productType || '').toUpperCase() === 'PHYSICAL' || p.secureDelivery) return null;
    const v = variantId && Array.isArray(p.variants) ? p.variants.find((x) => x && String(x.id) === String(variantId)) : null;
    const url = (v && (v.deliveryLink || v.fileUrl)) || p.deliveryLink || p.fileUrl || '';
    return /^https?:\/\//i.test(String(url)) ? String(url) : null;
  } catch (e) {
    console.error('digital delivery lookup failed:', e.message);
    return null;
  }
}
async function withDelivery(body, productId, variantId) {
  const url = await digitalDeliveryUrl(productId, variantId);
  if (url) body.deliveryUrl = url;
  return body;
}

// ---- CREATOR PRODUCTS (Stages D/E/F) ----
// Uses the Admin SDK (not the public REST API) because products/{id} is
// readable publicly only when PUBLISHED, and the Admin SDK is the trusted
// source regardless. Returns null (never guesses) for anything that can't
// be confidently priced: not PUBLISHED, no snapshot, bad price, currency
// mismatch, or an unusable id.
async function getCreatorProductSelection(db, productId, currency, fallbackName) {
  try {
    if (typeof productId !== 'string' || !productId || productId.includes('/')) return null;
    const snap = await db.collection('products').doc(productId).get();
    if (!snap.exists) return null;
    const product = { id: snap.id, ...snap.data() };
    const priced = resolveCreatorProductPrice(product, currency);
    if (!priced) return null;
    const snapshot = product.publishedSnapshot || {};
    return {
      price: priced.price,
      variant: null,
      variantId: null,
      variantName: null,
      product: { name: priced.title || fallbackName || null },
      // `selection.creator` is how the rest of this file tells a creator
      // purchase from a legacy one; offeringType picks Stage D (digital
      // entitlement) vs Stage E (physical fulfillment).
      creator: {
        productId: product.id,
        versionId: product.currentVersionId || null,
        creatorId: product.creatorId || null,
        offeringType: snapshot.offeringType || null,
        fulfillmentMode: snapshot.fulfillmentMode || 'SELLER_STOCK',
        processingDays: Number.isInteger(snapshot.processingDays) ? snapshot.processingDays : null,
        assetIds: snapshot.fileAssetId ? [snapshot.fileAssetId] : [],
      },
    };
  } catch (e) {
    console.error('getCreatorProductSelection failed:', e.message);
    return null;
  }
}

// ---- AFFILIATE PROGRAM — commission attribution (added for the affiliate
// program mega-update; see nova-affiliate/ARCHITECTURE.md) ----
//
// index.html must send two extra fields when calling this endpoint,
// resolved client-side from localStorage right before checkout:
//   affiliateRef        the affiliate's uid, or null if no attribution
//   affiliateRefSource  'product' | 'general' | null
// See PATCH-index-html-attribution.js for the exact client-side snippet.
//
// Products live in catalog/products' `list` array (reuses getCatalogDoc,
// already defined above) — affiliateEnabled + affiliateCommissionPct are
// two new optional fields on each product object there.
async function getAffiliateProductInfo(productId, variantId) {
  const productsDoc = await getCatalogDoc('products');
  const list = productsDoc && Array.isArray(productsDoc.list) ? productsDoc.list : null;
  const product = list && list.find(p => p && String(p.id) === String(productId));
  if (!product) return null;
  const variant = variantId && Array.isArray(product.variants) ? product.variants.find(v => String(v.id) === String(variantId)) : null;
  const enabled = variant && typeof variant.affiliateEnabled === 'boolean' ? variant.affiliateEnabled : product.affiliateEnabled === true;
  if (!enabled) return null;
  const pct = variant && typeof variant.affiliateCommissionPct === 'number' ? variant.affiliateCommissionPct : product.affiliateCommissionPct;
  return { commissionPct: typeof pct === 'number' ? pct : null, variantName: variant && (variant.title || variant.name) || null };
}

// Fire-and-forget, called only after the order is already written — an
// affiliate-attribution failure must never affect the payment response,
// exactly like the email/CJ background calls below it.
// buyerUid must be the buyer's VERIFIED sign-in (never a uid from the request
// body), otherwise an affiliate could invent a "buyer" for every purchase of
// their own and collect commission on it.
async function attributeAffiliateCommission(db, { reference, buyerUid, buyerEmail = null, productId, variantId, productName, amountMajor, currency, affiliateRef, affiliateRefSource }) {
  if (typeof affiliateRef !== 'string' || !/^[A-Za-z0-9_-]{6,128}$/.test(affiliateRef)) return;
  if (!buyerUid || affiliateRef === buyerUid) return; // no verified buyer, or self-referral blocked
  if (affiliateRefSource !== 'product' && affiliateRefSource !== 'general') return;
  if (!amountMajor || amountMajor <= 0) return; // free products earn nothing

  const affSnap = await db.collection('affiliates').doc(affiliateRef).get();
  if (!affSnap.exists || affSnap.data().status !== 'active') return;
  // Self-referral through a second account with the same email is blocked too.
  const affEmail = String(affSnap.data().email || '').trim().toLowerCase();
  if (buyerEmail && affEmail && affEmail === String(buyerEmail).trim().toLowerCase()) return;

  // General-link commissions only ever pay out ONCE per buyer (first
  // product bought after tapping the general store link) — authoritative
  // check lives server-side (users/{uid}.generalAffiliateConsumed) so a
  // cleared localStorage can't be used to farm repeat general-link payouts.
  if (affiliateRefSource === 'general') {
    const userSnap = await db.collection('users').doc(buyerUid).get();
    if (userSnap.exists && userSnap.data().generalAffiliateConsumed === true) return;
  }

  const productInfo = await getAffiliateProductInfo(productId, variantId);
  if (!productInfo) return; // product isn't affiliate-enabled

  // Settings live in catalog/settings' `content` field — the SAME
  // doc/field every other admin-editable setting in index.html uses.
  // No separate "affiliateSettings" doc.
  const settingsDoc = await getCatalogDoc('settings');
  const content = (settingsDoc && settingsDoc.content) || {};
  const defaultPct = typeof content.affiliateCommissionDefaultPct === 'number' ? content.affiliateCommissionDefaultPct : 10;
  const pct = productInfo.commissionPct != null ? productInfo.commissionPct : defaultPct;
  const commissionAmount = Math.round(amountMajor * pct) / 100;
  if (commissionAmount <= 0) return;

  try {
    // Doc ID = reference, same idempotency guarantee as the orders/{reference}
    // pattern above — safe if this ever runs twice for the same payment.
    // Commissions go straight to 'available' — the admin's manual
    // approve-before-payout step (Affiliate Program tab) is the fraud/
    // refund checkpoint, not a separate hold timer.
    await db.collection('affiliateCommissions').doc(reference).set({
      affiliateId: affiliateRef,
      buyerId: buyerUid,
      productId,
      productName: productName || null,
      variantId: variantId || null,
      variantName: productInfo.variantName,
      orderId: reference,
      saleAmount: amountMajor,
      currency,
      commissionPct: pct,
      commissionAmount,
      status: 'available',
      createdAt: FieldValue.serverTimestamp(),
    });
    const displayName = affSnap.data().displayName || 'Affiliate';
    const maskedName = displayName.split(' ')[0] + (displayName.split(' ')[1] ? ' ' + displayName.split(' ')[1][0] + '.' : '');
    const linkKey = `${affiliateRef}_${affiliateRefSource === 'general' ? 'general' : productId}`;
    const dailyKey = `${affiliateRef}_${new Date().toISOString().slice(0, 10)}`;
    await Promise.all([
      db.collection('affiliates').doc(affiliateRef).update({
        balanceAvailable: FieldValue.increment(commissionAmount),
        totalEarned: FieldValue.increment(commissionAmount),
      }),
      // Per-link sales counter (My Store tab — "X clicks, Y sales" per link).
      db.collection('affiliateLinkStats').doc(linkKey).set({
        ref: affiliateRef, pid: affiliateRefSource === 'general' ? null : productId,
        sales: FieldValue.increment(1),
      }, { merge: true }),
      // Daily rollup (dashboard graph).
      db.collection('affiliateDailyStats').doc(dailyKey).set({
        ref: affiliateRef, date: new Date().toISOString().slice(0, 10),
        sales: FieldValue.increment(1), earnings: FieldValue.increment(commissionAmount),
      }, { merge: true }),
      // Minimal leaderboard mirror — name + totals ONLY, never payout
      // details (see firestore.rules — any signed-in affiliate can read
      // this collection for the Leaderboard tab).
      db.collection('affiliateLeaderboard').doc(affiliateRef).set({
        displayName: maskedName, totalEarned: FieldValue.increment(commissionAmount), salesCount: FieldValue.increment(1),
      }, { merge: true }),
      affiliateRefSource === 'general'
        ? db.collection('users').doc(buyerUid).set({ generalAffiliateConsumed: true }, { merge: true })
        : Promise.resolve(),
    ]);
    if (affSnap.data().email) {
      queueEmailBackground({
        templateKey: 'affiliate_commission',
        to: { email: affSnap.data().email, name: displayName },
        params: {
          FIRSTNAME: displayName.split(' ')[0] || undefined,
          product_name: productName || 'a LEXDEN NOVA product',
          commission: String(currency || '') + ' ' + commissionAmount.toLocaleString('en-NG'),
          affiliate_url: 'https://lexdendigital.github.io/LEXDEN-NOVA/affiliate/'
        }
      });
    }
  } catch (e) {
    console.error('attributeAffiliateCommission failed (non-fatal):', e.message);
  }
}

// ---- Firebase Admin init (once per process) ----
function getDb() {
  if (!getApps().length) {
    const projectId = process.env.FIREBASE_PROJECT_ID;
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    // Render's env var UI flattens real newlines to the two characters
    // "\" + "n". Firebase Admin needs actual newline bytes in the PEM key,
    // so this restores them before use.
    // Env vars are sometimes pasted with a wrapping pair of quotes left
    // in from copying the JSON field verbatim (e.g. "-----BEGIN...") —
    // strip those before the \n restore, or cert() throws "Invalid PEM
    // formatted message" even though the key content itself is correct.
    let rawKey = (process.env.FIREBASE_PRIVATE_KEY || '').trim();
    if ((rawKey.startsWith('"') && rawKey.endsWith('"')) || (rawKey.startsWith("'") && rawKey.endsWith("'"))) {
      rawKey = rawKey.slice(1, -1);
    }
    const privateKey = rawKey.replace(/\\n/g, '\n');

    if (!projectId || !clientEmail || !privateKey) {
      throw new Error(
        'Missing Firebase Admin env vars. Set FIREBASE_PROJECT_ID, ' +
        'FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY in Render → ' +
        'Service → Environment.'
      );
    }
    initializeApp({ credential: cert({ projectId, clientEmail, privateKey }) });
  }
  return getFirestore();
}

// ---- Order/admin emails ----
// UPDATE (email-reliability system): this used to be an inline, unbounded
// Brevo fetch AWAITED before responding to the shopper — meaning a slow
// Brevo call directly delayed the "your payment is verified" response for
// a customer who has already paid. That's backwards: the payment is the
// thing that must be fast and certain; the email is important but
// secondary. This calls email-shared.js's queueEmailBackground(), which
// fires the send in the background (see email-shared.js's own comments —
// it already tries @vercel/functions' waitUntil() and falls back to a
// plain un-awaited call, which is exactly what a normal Node process
// needs) — capped at 4s per attempt with one fast retry, and auto-queued
// to Firestore for background retry (via /api/process-email-queue.js) if
// both attempts fail. Nothing here can delay or fail the payment-
// verification response, and no email is ever silently dropped.
function sendBrevoTemplate(templateEnvKeySuffix, to, params) {
  // templateEnvKeySuffix here is the same "ORDER"/"ADMIN" style suffix the
  // old BREVO_TPL_* env-var name used — email-shared expects the lowercase
  // templateKey (it builds BREVO_TPL_<KEY> itself), so map it down once.
  const templateKey = String(templateEnvKeySuffix).replace(/^BREVO_TPL_/, '').toLowerCase();
  queueEmailBackground({ templateKey, to, params });
}

// Verifies a reference with Paystack, trying each candidate secret key (a
// reference exists in exactly one mode). 8s cap per attempt, one quick retry
// on a network/5xx failure. Never throws.
async function verifyWithPaystack(reference, keys) {
  let lastMessage = null;
  for (const key of keys) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 8000);
        const r = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, { headers: { Authorization: `Bearer ${key}` }, signal: ctl.signal });
        clearTimeout(timer);
        if (r.status >= 500) { lastMessage = 'Paystack is having trouble right now.'; continue; }
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.status && j.data) return { ok: true, data: j.data };
        lastMessage = j.message || 'Paystack could not find or verify this transaction.';
        break; // definitive answer for this key — try the next key
      } catch (e) {
        lastMessage = 'Could not reach Paystack right now — this will retry automatically.';
      }
    }
  }
  return { ok: false, error: lastMessage || 'Paystack could not find or verify this transaction.' };
}

module.exports = async function handler(req, res) {
  // CORS: index.html is hosted on GitHub Pages and may change host again
  // later, so this allows any origin to POST — the security boundary here
  // is the secret key + Paystack verification, never the origin header,
  // so this is safe to leave open.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed — use POST.' });
  }

  const { reference, uid, email, productId, productName, variantId, delivery, shippingQuoteId: requestShippingQuoteId, affiliateRef, affiliateRefSource, reservationId } = req.body || {};
  const safeReservationId = typeof reservationId === 'string' && /^[A-Za-z0-9_\-]{8,200}$/.test(reservationId) ? reservationId : null;

  if (!reference || typeof reference !== 'string') {
    return res.status(400).json({ ok: false, error: 'Missing payment reference.' });
  }
  if (!productId) {
    return res.status(400).json({ ok: false, error: 'Missing productId.' });
  }
  // PHYSICAL-COMMERCE ADDITION: `delivery` is optional and only ever sent
  // by index.html for productType === 'PHYSICAL' items (see
  // openDeliveryDetailsModal / startPaystackCheckout). Digital purchases
  // never send it, so this validation only ever runs for physical orders
  // — nothing here can affect the existing digital checkout path.
  let deliveryDetails = null;
  if (delivery && typeof delivery === 'object') {
    const { name, phone, address, city, state, country, postalCode, digitalPostcode } = delivery;
    if (name && phone && address && city && state && country) {
      deliveryDetails = {
        name: String(name).trim().slice(0, 200),
        phone: String(phone).trim().slice(0, 40),
        address: String(address).trim().slice(0, 500),
        city: String(city).trim().slice(0, 120),
        state: String(state).trim().slice(0, 120),
        country: String(country).trim().slice(0, 120),
        ...(postalCode ? { postalCode: String(postalCode).trim().slice(0, 32) } : {}),
        ...(digitalPostcode ? { digitalPostcode: String(digitalPostcode).trim().slice(0, 40) } : {}),
      };
    } else {
      console.warn('verify-paystack: delivery object present but missing a required address field.');
    }
  }

  // Live/Test mode toggle: catalog/settings.content.paymentMode ('live' |
  // 'test'), set from the admin portal (see api/admin-payment-mode.js).
  // Deliberately a Firestore flag, not a second Render env-var flip — no
  // extra redeploy per toggle, and the app itself never needs a
  // RENDER_API_KEY. Falls back to the single legacy PAYSTACK_SECRET_KEY
  // when no mode has been set yet, so nothing breaks for an install that
  // hasn't adopted the live/test split.
  // SPEED: everything below that does NOT depend on Paystack's answer starts
  // now, in parallel — key lookup (cached), the catalog price docs (cached),
  // and the "already confirmed?" order read. Previously these ran one after
  // another, each a separate network round trip, before AND after Paystack.
  const keysP = paystackKeyCandidates();
  getCatalogDoc('products').catch(() => null);
  getCatalogDoc('settings').catch(() => null);

  let db;
  try {
    db = getDb();
  } catch (e) {
    console.error('Firebase Admin init failed:', e.message);
    return res.status(500).json({ ok: false, error: 'Server could not connect to the database.' });
  }
  const existingP = db.collection('orders').doc(reference).get().catch((e) => { console.error('Firestore existing-order check failed:', e.message); return null; });
  // The buyer's own Firebase sign-in, when the shop sent one. Only a VERIFIED
  // account counts for affiliate credit and for repeating a download link;
  // a uid typed into the request body proves nothing.
  const callerP = orderAccess.optionalCaller(req, () => require('firebase-admin/auth').getAuth());

  const keys = await keysP;
  if (!keys.length) {
    console.error('No Paystack secret key resolved — check PAYSTACK_SECRET_KEY_LIVE / PAYSTACK_SECRET_KEY_TEST / PAYSTACK_SECRET_KEY in Render, and catalog/settings.content.paymentMode.');
    return res.status(500).json({ ok: false, error: 'Payment verification is not configured on the server yet.' });
  }

  // Ask Paystack right away (in parallel with the order read). A reference
  // belongs to exactly one mode, so if the first key says "not found" the
  // next configured key is tried — a settings hiccup can never block a payment.
  const paystackP = verifyWithPaystack(reference, keys);

  // ---- Idempotency: if this reference was already verified and an order
  // already exists for it, don't re-charge logic or write a duplicate order
  // — just confirm success again. This makes the endpoint safe to call
  // repeatedly, which matters because the client auto-retries pending
  // payments and the Paystack webhook may confirm the same reference.
  try {
    const existing = await existingP;
    if (existing && existing.exists) {
      paystackP.catch(() => {}); // not needed
      // Creator-product safety net: the entitlement grant / fulfillment
      // creation below are awaited but deliberately non-fatal to the
      // payment response. Without this, an order whose grant failed once
      // would short-circuit here forever. Both calls are idempotent.
      const o = existing.data() || {};
      if (o.creatorProductId) {
        try {
          if (o.creatorOfferingType === 'PHYSICAL_PRODUCT') {
            // Idempotent on the order: a retry can never consume a second unit.
            // A held order (exception open) never consumes stock again; settleStock is idempotent for the rest.
            if (o.exceptionOpen !== true) {
              const st = await checkout.settleStock(db, { orderId: reference, selection: { creator: { productId: o.creatorProductId, creatorId: o.creatorSellerId, offeringType: o.creatorOfferingType, fulfillmentMode: o.creatorFulfillmentMode || 'SELLER_STOCK' } }, reservationId: o.reservationId || null });
              if (!st.ok) o.exceptionOpen = true;
            }
            await createFulfillment(db, {
              orderId: reference, productId: o.creatorProductId, versionId: o.creatorVersionId || null,
              creatorId: o.creatorSellerId || null, buyerUid: o.uid || null, buyerEmail: o.email || null,
              delivery: o.delivery || null, productTitle: o.productName,
              fulfillmentMode: o.creatorFulfillmentMode || 'SELLER_STOCK', processingDays: o.creatorProcessingDays || null,
              exceptionOpen: o.exceptionOpen === true,
            });
            // Stage G: idempotent — a retried verify never places a 2nd CJ order.
            if (o.creatorFulfillmentMode === 'CJ_DROPSHIP' && o.exceptionOpen !== true) {
              createCjOrderForFulfillment(db, reference).catch(e => console.error('creator CJ order retry failed:', e.message));
            }
          } else if (o.exceptionOpen !== true) {
            await grantEntitlement(db, {
              orderId: reference, productId: o.creatorProductId, versionId: o.creatorVersionId || null,
              buyerUid: o.uid || null, buyerEmail: o.email || null, assetIds: o.creatorAssetIds || [],
              price: o.amount, currency: o.currency, productTitle: o.productName,
            });
          }
        } catch (e) {
          console.error('creator fulfilment retry failed:', e.message);
        }
        // Earning credit is transactional + idempotent, so retrying is safe.
        if (o.creatorSellerId) {
          attributeCreatorEarning(db, {
            reference, creatorId: o.creatorSellerId, productId: o.creatorProductId,
            productTitle: o.productName, offeringType: o.creatorOfferingType,
            amountMajor: o.amount, currency: o.currency, exceptionOpen: o.exceptionOpen === true,
          }).catch(e => console.error('creator earning retry failed:', e.message));
        }
      }
      if (o.fulfillment && o.fulfillment.mode === 'API_SUPPLIER') {
        createFulfillmentDispatcher().enqueueAndDispatch(db, reference)
          .catch(e => console.error('provider-neutral supplier dispatch retry failed:', e.message));
      }
      // The payment is confirmed either way, but the paid download link is
      // only repeated to the buyer (see api/payments/order-access.js).
      if (o.status === 'paid' && !o.creatorProductId) {
        const caller = await callerP;
        if (orderAccess.canReceiveDelivery({ order: o, decoded: caller, bodyEmail: email })) {
          return res.status(200).json(await withDelivery({ ok: true }, o.productId, o.variantId));
        }
        return res.status(200).json({ ok: true, deliveryInOrderHistory: true });
      }
      return res.status(200).json({ ok: true });
    }
  } catch (e) {
    console.error('existing-order handling failed:', e.message);
    // Not fatal — fall through; Paystack verification + the write below are the source of truth.
  }

  // ---- Paystack's answer (already in flight). This is the one call in the
  // whole flow that can be trusted — it uses the secret key, which only this
  // server (never the browser) has.
  const verdict = await paystackP;
  if (!verdict.ok) return res.status(200).json({ ok: false, error: verdict.error });
  const paystackData = verdict.data;

  // ---- Check the transaction actually succeeded and matches what the
  // client claims it paid for. Never trust amount/currency/reference from
  // the request body alone — everything decisive comes from paystackData.
  if (paystackData.status !== 'success') {
    return res.status(200).json({
      ok: false,
      error: `Payment status is "${paystackData.status}" — not yet successful.`,
    });
  }

  // A test-mode payment (Paystack's public test cards) is never turned into a
  // real order while the shop is live. See transactionModeAllowed().
  const shopMode = await getPaymentMode().catch(() => null);
  if (!transactionModeAllowed(paystackData.domain, shopMode)) {
    console.warn(`verify-paystack: refused a ${paystackData.domain || 'unknown'}-mode transaction while the shop is in ${shopMode || 'unset'} mode (ref ${String(reference).slice(0, 40)}).`);
    return res.status(200).json({ ok: false, code: 'TEST_PAYMENT_REFUSED', error: 'This payment was made in test mode and cannot complete a real order.' });
  }

  // Only the currencies the shop charges in. A payment in anything else is
  // not priced here; it is refused (and logged) instead of guessed.
  const paidCurrency = paystackData.currency;
  if (!PAYSTACK_CHARGEABLE_CURRENCIES.includes(paidCurrency)) {
    console.error(`verify-paystack: payment in an unsupported currency (${String(paidCurrency).slice(0, 8)}) for ref ${String(reference).slice(0, 40)} — needs a manual check in Paystack.`);
    return res.status(200).json({ ok: false, code: 'UNSUPPORTED_CURRENCY', error: 'This payment was made in a currency the shop does not accept. Please contact support with your payment reference.' });
  }

  const amountMajor = paystackData.amount / 100;
  const requestedAmountMinor = Number.isSafeInteger(Number(paystackData.requested_amount))
    ? Number(paystackData.requested_amount)
    : null;

  // ---- Reject underpayment. A verified-paid reference alone isn't proof
  // the shopper paid the RIGHT amount — only that some amount was paid.
  let selection = await getExpectedAmount(productId, paidCurrency, variantId);
  if (!selection) {
    selection = await getCreatorProductSelection(db, productId, paidCurrency, productName);
  }
  if (!selection) {
    // Maybe the product was added/changed within the cache window.
    selection = await getExpectedAmount(productId, paidCurrency, variantId, { fresh: true });
  }
  let shippingQuote = null;
  let shippingQuoteValidated = false;
  let providerFulfillment = null;
  const resolvedProduct = selection && selection.product;
  const physicalMappings = resolvedProduct && resolvedProduct.physical && Array.isArray(resolvedProduct.physical.supplierMappings) ? resolvedProduct.physical.supplierMappings : [];
  const isAutomatedPhysical = !!(!selection?.creator && resolvedProduct && resolvedProduct.productType === 'PHYSICAL' && resolvedProduct.physical && (physicalMappings.some(m => m && m.status === 'MAPPED' && m.approvedForFulfillment === true) || (resolvedProduct.physical.cj && (resolvedProduct.physical.cj.variantId || resolvedProduct.physical.cj.productId))));
  const quoteId = String(requestShippingQuoteId || (delivery && delivery.shippingQuoteId) || '').trim();
  if (isAutomatedPhysical) {
    if (!quoteId || !deliveryDetails) {
      console.warn(`CJ physical checkout has no validated shipping quote: ref=${reference} product=${productId}`);
      return res.status(200).json({ ok: false, error: 'This physical order has no valid shipping quote. It has not been fulfilled. Please contact support with your payment reference.' });
    }
    if (!/^[0-9a-f-]{36}$/i.test(quoteId)) {
      return res.status(200).json({ ok: false, error: 'The shipping quote is invalid. This order was not fulfilled; contact support with your payment reference.' });
    }
    const quoteRef = db.collection('shippingQuotes').doc(quoteId);
    const quoteSnap = await quoteRef.get();
    shippingQuote = quoteSnap.exists ? quoteSnap.data() : null;
    const quoteProviderKey = String(shippingQuote && shippingQuote.providerKey || '').trim().toLowerCase();
    const isCjShippingQuote = quoteProviderKey === 'cj'
      || (!quoteProviderKey && resolvedProduct && resolvedProduct.physical
        && resolvedProduct.physical.cj
        && (resolvedProduct.physical.cj.variantId || resolvedProduct.physical.cj.productId));
    if (isCjShippingQuote) {
      const courierPostalCode = deliveryDetails && String(deliveryDetails.postalCode || '').trim();
      if (!courierPostalCode || !/^[0-9\s\-+()./]+$/.test(courierPostalCode)) {
        return res.status(200).json({ ok: false, error: 'A valid courier postal code is required for this CJ shipment. No supplier order was created. Contact support with your payment reference.' });
      }
    }

    const settingsSnap = await db.doc('catalog/settings').get();
    const settingsData = settingsSnap.exists ? settingsSnap.data() || {} : {};
    const suppliers = Array.isArray(settingsData.suppliers) ? settingsData.suppliers : [];
    let trustedFulfillment = null;

    if (shippingQuote && shippingQuote.supplierId && shippingQuote.providerKey) {
      const amountForQuoteValidation = paystackData.requested_amount != null && Number.isSafeInteger(Number(paystackData.requested_amount))
        ? Number(paystackData.requested_amount)
        : Number(paystackData.amount);
      const validated = validateProviderNeutralQuote({
        quote: shippingQuote,
        product: resolvedProduct,
        selection,
        delivery: deliveryDetails,
        payment: {
          currency: paidCurrency,
          amountMinor: amountForQuoteValidation,
          paidAt: paystackData.paid_at,
          createdAt: paystackData.created_at,
        },
        reference,
        quantity: 1,
        suppliers,
        policy: getShippingPolicy(settingsData),
      });
      if (!validated.ok) {
        console.warn(`Provider-neutral shipping quote validation failed: ref=${reference} quote=${quoteId} code=${validated.code}`);
        return res.status(200).json({
          ok: false,
          error: 'The saved delivery route is no longer valid for this item, address or payment. The payment was not sent to a supplier; contact support with your reference.',
        });
      }
      trustedFulfillment = validated.fulfillment;
      providerFulfillment = trustedFulfillment;
      deliveryDetails = { ...deliveryDetails, ...validated.delivery };
      shippingQuoteValidated = true;
    } else {
      // Compatibility path for a short-lived legacy CJ quote created before
      // provider-neutral quoting was deployed. New quotes always include supplier/provider IDs.
      const payTime = timestampMillis(paystackData.paid_at) || timestampMillis(paystackData.created_at) || Date.now();
      const quoteCreatedAt = timestampMillis(shippingQuote && shippingQuote.createdAt);
      const quoteExpiresAt = timestampMillis(shippingQuote && shippingQuote.expiresAt);
      const countryCode = countryCodeForShipping(deliveryDetails.country);
      const currentPrice = Number(selection.price);
      const quotePrice = Number(shippingQuote && shippingQuote.productAmountMajor);
      if (!shippingQuote || !['open', 'reserved'].includes(shippingQuote.status) || (shippingQuote.status === 'reserved' && shippingQuote.usedBy !== reference)
        || String(shippingQuote.productId) !== String(productId)
        || String(shippingQuote.variantId || '') !== String(selection.variantId || '')
        || String(shippingQuote.currency) !== String(paidCurrency)
        || String(shippingQuote.endCountryCode) !== String(countryCode || '')
        || !shippingQuote.logisticName
        || !Number.isFinite(quoteCreatedAt) || !Number.isFinite(quoteExpiresAt)
        || payTime < quoteCreatedAt - 60_000 || payTime > quoteExpiresAt
        || !Number.isFinite(quotePrice) || Math.round(quotePrice * 100) !== Math.round(currentPrice * 100)) {
        return res.status(200).json({ ok: false, error: 'The shipping quote expired or no longer matches this item, option, country or price. No supplier order was created.' });
      }
      const quoteTotal = Number(shippingQuote.totalAmountMajor);
      const quoteShipping = Number(shippingQuote.shippingAmountMajor);
      if (!Number.isFinite(quoteTotal) || !Number.isFinite(quoteShipping) || quoteShipping < 0
        || Math.round((quotePrice + quoteShipping) * 100) !== Math.round(quoteTotal * 100)) {
        return res.status(200).json({ ok: false, error: 'The saved shipping total failed validation. No supplier order was created.' });
      }
      shippingQuoteValidated = true;
      deliveryDetails.shippingQuoteId = quoteId;
      deliveryDetails.shippingMethod = String(shippingQuote.logisticName);
      deliveryDetails.shippingOriginCountry = countryCodeForShipping(shippingQuote.startCountryCode) || 'CN';
      deliveryDetails.shippingAmountMajor = quoteShipping;
      deliveryDetails.shippingCurrency = String(shippingQuote.currency);
      deliveryDetails.shippingAmountUSD = Number(shippingQuote.shippingAmountUSD);
      deliveryDetails.shippingETA = shippingQuote.logisticAging || null;
      deliveryDetails.shippingServiceLevel = shippingQuote.serviceLevel || null;
      deliveryDetails.shippingServiceLabel = shippingQuote.serviceLabel || 'NOVA Delivery';
      deliveryDetails.shippingDeliveryEstimate = shippingQuote.deliveryEstimate || null;
      deliveryDetails.shippingEstimatedMaxDays = Number.isFinite(Number(shippingQuote.estimatedOrderToDoorMaxDays))
        ? Number(shippingQuote.estimatedOrderToDoorMaxDays) : null;
      deliveryDetails.shippingProcessingAllowanceDays = Number.isFinite(Number(shippingQuote.processingAllowanceDays))
        ? Number(shippingQuote.processingAllowanceDays) : null;
      deliveryDetails.shippingQuoteExpiresAt = new Date(quoteExpiresAt).toISOString();
    }
  }
  const expectedAmount = shippingQuoteValidated ? Number(shippingQuote.totalAmountMajor) : selection && selection.price;
  // Creator products: the amount must match OUR price EXACTLY (integer minor units). A mismatch is
  // never fulfilled and never silently accepted; it is recorded so an admin can refund it.
  if (selection && selection.creator && expectedAmount !== null && expectedAmount !== undefined) {
    const chk = checkout.checkAmount({ paidMinor: paystackData.amount, requestedMinor: requestedAmountMinor, expectedMajor: expectedAmount });
    if (!chk.ok) {
      console.warn(`Creator amount mismatch: ref=${reference} product=${productId} paid=${paystackData.amount} expected=${chk.expectedMinor}`);
      await checkout.openException(db, { orderId: reference, code: checkout.EXCEPTION_CODES.AMOUNT_MISMATCH, creatorId: selection.creator.creatorId, productId: selection.creator.productId, buyerUid: uid || null, amountMinor: paystackData.amount, details: { expectedMinor: chk.expectedMinor, direction: chk.direction || null } }).catch(e => console.error('exception write failed:', e.message));
      return res.status(200).json({
        ok: false,
        error: 'The amount paid does not match this product\'s price. The order was not fulfilled and has been flagged for review — contact support with your reference.',
      });
    }
  }
  if (expectedAmount !== null && expectedAmount !== undefined) {
    const tolerance = shippingQuoteValidated ? 0 : Math.max(1, Math.ceil(expectedAmount * 0.02)); // existing legacy tolerance; exact for live shipping quotes
    // CJ shipping quotes bind item + freight into one exact amount. Ordinary legacy/digital prices retain their prior tolerance.
    let blocked = shippingQuoteValidated
      ? !checkout.checkAmount({ paidMinor: paystackData.amount, requestedMinor: requestedAmountMinor, expectedMajor: expectedAmount }).ok
      : selection.creator ? false : amountMajor < expectedAmount - tolerance;
    if (blocked && !selection.creator && !shippingQuoteValidated) {
      // Re-read the catalog FRESH before rejecting: the cached price may be
      // up to 20s old (e.g. the admin just lowered it). Never reject on a stale read.
      const fresh = await getExpectedAmount(productId, paidCurrency, variantId, { fresh: true });
      if (fresh && fresh.price !== null && fresh.price !== undefined) {
        selection = fresh;
        const t2 = Math.max(1, Math.ceil(fresh.price * 0.02));
        blocked = amountMajor < fresh.price - t2;
      }
    }
    if (blocked) {
      console.warn(
        `Underpayment blocked: ref=${reference} product=${productId} variant=${variantId || 'legacy'} ` +
        `paid=${amountMajor} ${paidCurrency} expected~=${expectedAmount} ${paidCurrency}`
      );
      return res.status(200).json({
        ok: false,
        error: 'Paid amount does not match this product\'s price. This payment was not fulfilled — contact support with your reference.',
      });
    }
  } else {
    console.warn(`Could not validate price for product ${productId} — NOT fulfilling (catalog lookup failed), will retry.`);
    return res.status(200).json({
      ok: false,
      error: 'Could not confirm this product\'s price yet — this will retry automatically. Contact support if it doesn\'t resolve shortly.',
    });
  }

  if (shippingQuoteValidated && shippingQuote) {
    const quoteRef = db.collection('shippingQuotes').doc(quoteId);
    try {
      await db.runTransaction(async tx => {
        const snap = await tx.get(quoteRef);
        if (!snap.exists) throw new Error('shipping_quote_missing');
        const current = snap.data();
        if (current.status === 'reserved' && current.usedBy === reference) return;
        if (current.status !== 'open') throw new Error('shipping_quote_already_used');
        const expiresAt = timestampMillis(current.expiresAt);
        const paidAt = timestampMillis(paystackData.paid_at) || timestampMillis(paystackData.created_at) || Date.now();
        if (!Number.isFinite(expiresAt) || paidAt > expiresAt) throw new Error('shipping_quote_expired');
        tx.update(quoteRef, {
          status: 'reserved',
          usedBy: reference,
          reservedAt: FieldValue.serverTimestamp(),
        });
      });
    } catch (e) {
      console.warn(`CJ shipping quote could not be reserved: ref=${reference} quote=${quoteId} reason=${e.message}`);
      return res.status(200).json({ ok: false, error: 'This shipping quote was already used or expired. No shipment was created. Contact support with your payment reference.' });
    }
  }

  // For fees/commissions, use NOVA's merchandise price rather than Paystack's
  // gross customer charge. With fee pass-through enabled, paystackData.amount
  // includes Paystack's fee; that extra money is not seller/affiliate revenue.
  const merchandiseAmountMajor = shippingQuoteValidated
    ? Number(shippingQuote.productAmountMajor)
    : Number(selection.price);
  const expectedMinorForAudit = Number.isFinite(Number(expectedAmount)) ? Math.round(Number(expectedAmount) * 100) : null;
  const paystackFeePassThrough = requestedAmountMinor !== null
    && expectedMinorForAudit !== null
    && requestedAmountMinor === expectedMinorForAudit
    && Number(paystackData.amount) > expectedMinorForAudit;

  const orderProductName = selection.variantName
    ? `${selection.product.name || productName || 'Product'} — ${selection.variantName}`
    : selection.product.name || productName || null;

  const buyerEmail = email || paystackData.customer?.email;

  // Seller/product must be live at the moment of payment. The money is already taken, so the
  // order is RECORDED but held with an exception (earnings frozen, no shipment) for admin action.
  let exceptionOpen = false;
  if (selection.creator) {
    const sellable = await checkout.checkSellable(db, selection.creator.productId).catch(() => ({ ok: true }));
    if (!sellable.ok) {
      exceptionOpen = true;
      await checkout.openException(db, { orderId: reference, code: sellable.code, creatorId: selection.creator.creatorId, productId: selection.creator.productId, buyerUid: uid || null, amountMinor: paystackData.amount }).catch(e => console.error('exception write failed:', e.message));
    }
  }

  try {
    // create() (not set()): if the browser's verify call and the Paystack
    // webhook race, exactly ONE wins the write and runs the side effects
    // (emails, affiliate, creator credit); the other just confirms.
    await db.collection('orders').doc(reference).create({
      uid: uid || null,
      email: buyerEmail || null,
      productId,
      productName: orderProductName,
      variantId: selection.variantId || null,
      variantName: selection.variantName || null,
      paystackReference: reference,
      amount: amountMajor,
      productAmount: merchandiseAmountMajor,
      paystackRequestedAmount: requestedAmountMinor !== null ? requestedAmountMinor / 100 : null,
      paystackFeePassedToCustomer: paystackFeePassThrough,
      paystackFeePassedToCustomerAmount: paystackFeePassThrough ? (Number(paystackData.amount) - requestedAmountMinor) / 100 : 0,
      shippingAmount: shippingQuoteValidated ? Number(shippingQuote.shippingAmountMajor) : 0,
      shippingMethod: shippingQuoteValidated ? String(shippingQuote.logisticName) : null,
      priceBreakdown: shippingQuoteValidated ? {
        productAmount: Number(shippingQuote.productAmountMajor),
        shippingAmount: Number(shippingQuote.shippingAmountMajor),
        currency: paidCurrency,
        shippingMethod: String(shippingQuote.logisticName),
        shippingQuoteId: quoteId,
        shippingETA: shippingQuote.logisticAging || null,
      } : null,
      currency: paidCurrency,
      status: 'paid',
      timestamp: FieldValue.serverTimestamp(),
      paystackChannel: paystackData.channel || null,
      paystackDomain: paystackData.domain === 'live' || paystackData.domain === 'test' ? paystackData.domain : null,
      paidAt: paystackData.paid_at || null,
      delivery: deliveryDetails,
      affiliateRef: affiliateRef || null,
      ...(providerFulfillment ? { fulfillment: providerFulfillment } : {}),
      // Only present for a creator-product purchase; read back by the
      // idempotency-retry block above.
      ...(exceptionOpen ? { exceptionOpen: true } : {}),
      reservationId: safeReservationId,
      ...(selection.creator ? {
        creatorProductId: selection.creator.productId,
        creatorVersionId: selection.creator.versionId,
        creatorAssetIds: selection.creator.assetIds,
        creatorSellerId: selection.creator.creatorId,
        creatorOfferingType: selection.creator.offeringType,
        creatorFulfillmentMode: selection.creator.fulfillmentMode,
        creatorProcessingDays: selection.creator.processingDays || null,
      } : {}),
    });
  } catch (e) {
    if (e && (e.code === 6 || /ALREADY_EXISTS/i.test(String(e.message)))) {
      // the other request is finishing this order; Paystack confirmed this payment above
      return res.status(200).json(selection && selection.creator ? { ok: true } : await withDelivery({ ok: true }, productId, selection && selection.variantId));
    }
    console.error('Firestore order write failed:', e.message);
    return res.status(500).json({ ok: false, error: 'Payment verified but the order could not be saved — contact support with this reference.' });
  }

  // ---- Creator products: fulfil the buyer's side the moment the order
  // exists. Awaited (it is part of what "fulfilled" means) but its failure
  // can never flip this response to ok:false — the payment succeeded, and
  // reporting failure could make the shopper pay twice. The idempotency
  // block above recovers from a failure here on the next verify call.
  if (selection.creator) {
    try {
      if (selection.creator.offeringType === 'PHYSICAL_PRODUCT') {
        if (!exceptionOpen) {
          const st = await checkout.settleStock(db, { orderId: reference, selection, reservationId: safeReservationId });
          if (!st.ok) { exceptionOpen = true; await db.collection('orders').doc(reference).set({ exceptionOpen: true }, { merge: true }).catch(() => {}); }
        }
        await createFulfillment(db, {
          exceptionOpen,
          orderId: reference, productId: selection.creator.productId, versionId: selection.creator.versionId,
          creatorId: selection.creator.creatorId, buyerUid: uid || null, buyerEmail: buyerEmail || null,
          delivery: deliveryDetails, productTitle: orderProductName,
          fulfillmentMode: selection.creator.fulfillmentMode, processingDays: selection.creator.processingDays,
        });
        // Stage G: fire-and-forget like the CJ/email calls below — a supplier
        // problem is recorded for the creator/admin and never affects the
        // already-successful payment response.
        if (selection.creator.fulfillmentMode === 'CJ_DROPSHIP' && !exceptionOpen) {
          createCjOrderForFulfillment(db, reference).catch(e => console.error('creator CJ order failed:', e.message));
        }
      } else if (!exceptionOpen) {
        // (a held order gets its entitlement only after an admin resolves the exception)
        await grantEntitlement(db, {
          orderId: reference, productId: selection.creator.productId, versionId: selection.creator.versionId,
          buyerUid: uid || null, buyerEmail: buyerEmail || null, assetIds: selection.creator.assetIds,
          price: merchandiseAmountMajor, currency: paidCurrency, productTitle: orderProductName,
        });
      }
    } catch (e) {
      console.error('creator fulfilment failed — will retry on next verify call for this reference:', e.message);
    }
  }

  // ---- Order confirmation (to shopper) + admin notification — fired in
  // the background (not awaited) so a slow/down Brevo can never delay or
  // affect this already-successful payment response.
  const orderDate = new Date().toLocaleString('en-GB', { timeZone: 'Africa/Lagos' }) + ' WAT';
  if (buyerEmail) {
    sendBrevoTemplate('BREVO_TPL_ORDER', { email: buyerEmail }, {
      order_id: reference,
      product_name: orderProductName || 'Digital product',
      quantity: '1',
      amount: `${paidCurrency} ${amountMajor.toLocaleString()}`,
      payment_status: 'Paid',
      order_date: orderDate,
      // Marketplace (creator) orders: lets the v2 template say what happens
      // next. Harmless extras for the legacy template (unused params).
      ...(selection.creator ? {
        delivery_type: selection.creator.offeringType === 'PHYSICAL_PRODUCT' ? 'PHYSICAL' : 'DIGITAL',
        ...(selection.creator.processingDays ? { processing_days: String(selection.creator.processingDays) } : {}),
      } : {}),
    });
  }
  sendBrevoTemplate('BREVO_TPL_ADMIN', { email: process.env.ADMIN_NOTIFY_EMAIL || 'lexdendigital@gmail.com' }, {
    event_type: 'New order',
    reference_id: reference,
    user_email: buyerEmail || 'Unknown',
    event_time: orderDate,
    priority: 'Normal',
    details: `${orderProductName || productId} — ${paidCurrency} ${amountMajor.toLocaleString()}`,
  });

  // ---- PHYSICAL-COMMERCE: hand off to CJ order creation. Deliberately
  // fired the same way as the emails above (not awaited) — the shopper's
  // "payment verified" response must not wait on a CJ API round trip.
  // cj-order.js is idempotent on `reference`, so it is always safe to
  // call here even if the shopper's own browser also calls it directly
  // right after this response comes back.
  // Gated off for creator products: cj-order.js resolves suppliers from the
  // legacy admin-curated catalog only. A creator's PHYSICAL_PRODUCT already
  // got its own fulfillment record above; a CJ_DROPSHIP one is placed in the
  // creator's OWN CJ account by api/supplier/orders.js (Stage G).
  if (providerFulfillment && !selection.creator) {
    createFulfillmentDispatcher().enqueueAndDispatch(db, reference)
      .catch(e => console.error('provider-neutral supplier dispatch failed:', e.message));
  } else if (deliveryDetails && !selection.creator && resolvedProduct && resolvedProduct.physical && resolvedProduct.physical.cj) {
    // Compatibility only for an already-paid legacy CJ quote that predates
    // provider-neutral route snapshots.
    createCjOrderInBackground(reference).catch(e => console.error('legacy cj-order background trigger failed:', e.message));
  }

  // ---- AFFILIATE PROGRAM: attribute commission, same fire-and-forget
  // pattern as the CJ order + emails above — never delays or risks the
  // already-successful payment response.
  const caller = await callerP;
  const verifiedBuyerUid = caller && caller.uid ? caller.uid : null;
  if (uid && uid !== verifiedBuyerUid) console.warn('verify-paystack: request uid is not the signed-in account; no affiliate credit for this order.');
  attributeAffiliateCommission(db, {
    reference, buyerUid: verifiedBuyerUid,
    buyerEmail: caller && caller.email_verified === true ? caller.email : null,
    productId, variantId: selection.variantId, productName: orderProductName,
    amountMajor: merchandiseAmountMajor,
    currency: paidCurrency, affiliateRef, affiliateRefSource,
  }).catch(e => console.error('affiliate commission attribution failed:', e.message));

  // Stage F: credit the creator's ledger. Fire-and-forget like the
  // affiliate call above (nothing the buyer sees depends on it); the credit
  // itself is transactional and idempotent on `reference`.
  if (selection.creator) {
    attributeCreatorEarning(db, {
      reference, creatorId: selection.creator.creatorId, productId: selection.creator.productId,
      productTitle: orderProductName, offeringType: selection.creator.offeringType,
      amountMajor: merchandiseAmountMajor, currency: paidCurrency, exceptionOpen,
    }).catch(e => console.error('creator earning attribution failed:', e.message));
  }

  return res.status(200).json(selection && selection.creator ? { ok: true } : await withDelivery({ ok: true }, productId, selection && selection.variantId));
};

// Calls cj-order.js's own handler directly, in-process, with a minimal
// fake req/res — the exact same code path the browser's own direct POST
// to /api/cj-order would run, just invoked as a plain function call
// instead of a real HTTP round trip. (The original Vercel version made a
// real HTTP call to itself via `https://${VERCEL_URL}/api/cj-order`;
// Render has no equivalent auto-injected URL for a same-process call, and
// an in-process call is simpler and one less thing that can fail.)
async function createCjOrderInBackground(reference) {
  const fakeReq = { method: 'POST', headers: {}, body: { reference } };
  const fakeRes = {
    _status: 200,
    status(code) { this._status = code; return this; },
    setHeader() { return this; },
    json(payload) {
      if (this._status >= 400) {
        console.error('cj-order background call failed:', this._status, JSON.stringify(payload));
      }
      return this;
    },
    end() { return this; },
  };
  await cjOrderHandler(fakeReq, fakeRes);
}

// For tests only.
module.exports._internals = { attributeAffiliateCommission };
