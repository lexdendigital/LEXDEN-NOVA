// /api/creator-product-download.js
//
// LEXDEN NOVA CREATOR — Stage D.
//
// GET /api/creator-product-download?productId=X
// Any signed-in buyer (NOT requireActiveCreator — a buyer need not be a
// creator). Checks for an active entitlement, then mints short-lived
// signed URLs for every asset that entitlement covers.
//
// Response: { ok:true, data: { links: [{ assetId, fileName, mimeType, url, expiresAt }] } }
const fileStorage = require('./file-storage');
const { requireAuth, getDb, writeProductAuditLog, ok, fail, setCors } = require('./creator/shared');
const { findActiveEntitlement, canDownloadAsset } = require('./creator/entitlements');

// Long enough for an 8MB download on a slow connection (Stage C's
// MAX_BYTES), short enough that a pasted link dies the same day.
const SIGNED_URL_TTL_MS = 10 * 60 * 1000;

module.exports = async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') {
    return res.status(405).json({ ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET.' } });
  }

  let decoded;
  try {
    decoded = await requireAuth(req);
  } catch (e) {
    return fail(res, e);
  }

  const productId = req.query && req.query.productId;
  if (typeof productId !== 'string' || !productId) {
    return fail(res, { status: 422, code: 'MISSING_PRODUCT_ID', message: 'productId is required.' });
  }

  try {
    const db = getDb();
    // A purchase made by email (guest checkout) only counts for an account whose
    // email is VERIFIED; otherwise anyone could register an unverified account
    // with a buyer's address and download what they paid for (NOVA 2.0 #8).
    const entitlement = await findActiveEntitlement(db, { uid: decoded.uid, email: decoded.email_verified === true ? decoded.email : null, productId });
    const decision = canDownloadAsset(entitlement);
    if (!decision.allowed) {
      // Same generic 403 for NO_ENTITLEMENT and REVOKED so this can't be
      // used to probe whether a product was ever purchased.
      return fail(res, { status: 403, code: 'NOT_ENTITLED', message: 'You do not have access to download this product. If you believe this is wrong, contact support with your order reference.' });
    }

    const assetIds = Array.isArray(entitlement.assetIds) ? entitlement.assetIds : [];

    // External-access products (course platform, community, software licence
    // page…): the buyer gets the seller's access URL here, only after the
    // entitlement check above. Read from the exact version that was bought.
    let externalUrl = null;
    try {
      let fields = null;
      if (entitlement.versionId) {
        const v = await db.collection('productVersions').doc(entitlement.versionId).get();
        fields = v.exists ? (v.data().fields || null) : null;
      }
      if (!fields) {
        const p = await db.collection('products').doc(productId).get();
        fields = p.exists ? (p.data().publishedSnapshot || null) : null;
      }
      if (fields && typeof fields.externalUrl === 'string' && /^https?:\/\//i.test(fields.externalUrl)) externalUrl = fields.externalUrl;
    } catch (e) { console.error('external access lookup failed:', e && e.message); }

    const links = [];
    if (assetIds.length) {
      const expiresAtMs = Date.now() + SIGNED_URL_TTL_MS;
      for (const assetId of assetIds) {
        const assetSnap = await db.collection('productAssets').doc(assetId).get();
        if (!assetSnap.exists) continue;
        const asset = assetSnap.data();
        const url = await fileStorage.signedDownloadUrl(asset, expiresAtMs);
        links.push({ assetId, fileName: asset.fileName || null, mimeType: asset.mimeType || null, url, expiresAt: new Date(expiresAtMs).toISOString() });
      }
    }

    if (!links.length && !externalUrl) {
      return fail(res, { status: 404, code: 'NO_ASSETS', message: 'This product has no downloadable file on record. Contact support with your order reference.' });
    }

    await writeProductAuditLog({
      actorUid: decoded.uid, actorRole: 'buyer', action: 'download.issued',
      productId, metadata: { assetIds: links.map(l => l.assetId), external: !!externalUrl, entitlementId: entitlement.id },
    });

    return ok(res, { links, externalUrl });
  } catch (e) {
    return fail(res, e);
  }
};
