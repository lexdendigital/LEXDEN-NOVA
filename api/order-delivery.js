// /api/order-delivery.js
//
// POST { reference }   (signed-in buyer)
//   -> { ok:true, data:{ url } }  the download/access link of a paid digital order.
//
// Paid delivery links live only in the private catalogue (catalog/products),
// which shoppers cannot read. The public copy (catalog/publicProducts, built by
// js/public-view.js) only says `hasDownload: true`. Order History calls this to
// get the real link, and only for the buyer's own paid order. Right after
// payment the link also comes back from /api/verify-paystack, which covers
// guest checkout.
//
// Physical items, one-time secure links (/api/secure-access) and creator
// products (/api/creator-product-download) have their own delivery paths.
const { requireAuth, getDb, setCors } = require('./creator/shared');
const { readCatalogList } = require('./core/catalog-store');

const REFERENCE = /^[A-Za-z0-9._-]{6,80}$/;

function deliveryUrlFor(product, variantId) {
  if (!product || String(product.productType || '').toUpperCase() === 'PHYSICAL' || product.secureDelivery) return null;
  const v = variantId && Array.isArray(product.variants)
    ? product.variants.find((x) => x && String(x.id) === String(variantId))
    : null;
  const url = (v && (v.deliveryLink || v.fileUrl)) || product.deliveryLink || product.fileUrl || '';
  return /^https?:\/\//i.test(String(url)) ? String(url) : null;
}

module.exports = async (req, res) => {
  setCors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST.' } });
  try {
    const decoded = await requireAuth(req);
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const reference = typeof body.reference === 'string' ? body.reference : '';
    if (!REFERENCE.test(reference)) {
      return res.status(422).json({ ok: false, error: { code: 'MISSING_REFERENCE', message: 'Order reference is required.' } });
    }
    const db = getDb();
    // One generic answer for every refusal so this cannot probe other people's orders.
    const denied = () => res.status(403).json({ ok: false, error: { code: 'NOT_ENTITLED', message: 'We could not confirm a download for this order. Contact support with your order reference.' } });

    const orderSnap = await db.collection('orders').doc(reference).get();
    const order = orderSnap.exists ? orderSnap.data() : null;
    if (!order || order.status !== 'paid' || order.uid !== decoded.uid || order.creatorProductId) return denied();

    const list = await readCatalogList(db, 'products');
    const product = Array.isArray(list) ? list.find((p) => p && String(p.id) === String(order.productId)) : null;
    const url = deliveryUrlFor(product, order.variantId);
    if (!url) return denied();
    return res.json({ ok: true, data: { url } });
  } catch (e) {
    if (e && e.status) return res.status(e.status).json({ ok: false, error: { code: e.code || 'ERROR', message: e.message || 'Something went wrong.' } });
    console.error('order-delivery error:', e);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Please try again.' } });
  }
};

module.exports.deliveryUrlFor = deliveryUrlFor;
