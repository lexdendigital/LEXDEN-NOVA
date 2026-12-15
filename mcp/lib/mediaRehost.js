// mcp/lib/mediaRehost.js
//
// Re-hosts a remote supplier image URL on Cloudinary (same cloud/unsigned
// preset index.html's own client-side uploads already use — see E01 in
// mcp/tools/misc.js and _shared.js's buildOgImage()) so an imported
// product's gallery survives even if the supplier later deletes or moves
// the original file, and so shoppers never load a picture from the
// supplier's own servers.
//
// Deliberately does NOT generate images — nova_upload_product_image
// already covers "no usable supplier image" by having the calling AI
// agent generate one and upload it with clear alt text (see that tool's
// description in mcp/tools/catalog.js). This file only makes real,
// supplier-given images durable; it never invents one.
//
// Asynchronous accounts: the LEXDEN NOVA Cloudinary account processes
// remote-URL uploads in the background. Its answer is then
// {status:"pending", public_id, resource_type} with no secure_url, and the
// file appears at https://res.cloudinary.com/<cloud>/<type>/upload/<public_id>
// a few seconds later. The old code treated that answer as a failure and
// silently kept the supplier URL. We now send a stable public_id (a hash of
// the source URL, so a re-import reuses the same file instead of storing a
// duplicate), build the delivery URL from it, and confirm it loads before
// using it. Only when it never loads do we keep the original URL.

const crypto = require('crypto');

const CLOUDINARY_CLOUD_NAME = 'z4nut80g';
const CLOUDINARY_UPLOAD_PRESET = 'lexden-nova';
const DELIVERY_BASE = `https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}`;
const PUBLIC_ID_RE = /^[A-Za-z0-9_\-/]{1,200}$/;

/** Stable, URL-safe public_id for a source URL. */
function publicIdFor(sourceUrl) {
  const h = crypto.createHash('sha256').update(String(sourceUrl)).digest('hex').slice(0, 24);
  return `nova-products-${h}`;
}

/** Delivery URL for an uploaded asset, or '' if the id looks unsafe. */
function deliveryUrl(publicId, resourceType = 'image') {
  const type = resourceType === 'video' ? 'video' : 'image';
  if (!PUBLIC_ID_RE.test(String(publicId || ''))) return '';
  return `${DELIVERY_BASE}/${type}/upload/${publicId}`;
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Waits until a freshly queued asset is served. Returns true once it answers 200. */
async function waitUntilServed(url, { fetchImpl = fetch, sleep = defaultSleep, tries = 8, delayMs = 1500 } = {}) {
  for (let n = 0; n < tries; n++) {
    try {
      const res = await fetchImpl(url, { method: 'HEAD' });
      if (res && res.ok) return true;
    } catch (_) { /* try again */ }
    if (n < tries - 1) await sleep(delayMs);
  }
  return false;
}

/** Hands Cloudinary a remote URL directly (Cloudinary fetches it
 * server-side — we never download the bytes ourselves) and returns a
 * permanent https://res.cloudinary.com/... URL. On any failure, returns
 * { ok: false } so the caller can fall back to the original URL rather
 * than lose the image entirely. */
async function uploadRemoteUrlToCloudinary(sourceUrl, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  if (!sourceUrl) return { ok: false, error: 'no_url' };
  if (!/^https:\/\//i.test(String(sourceUrl))) return { ok: false, error: 'not_https' };
  try {
    const form = new URLSearchParams();
    form.set('file', sourceUrl);
    form.set('upload_preset', CLOUDINARY_UPLOAD_PRESET);
    form.set('public_id', publicIdFor(sourceUrl));
    const res = await fetchImpl(`https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/image/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data && data.secure_url) return { ok: true, url: data.secure_url };

    // Asynchronous processing: build the URL and confirm it is served.
    if (res.ok && data && data.status === 'pending' && data.public_id) {
      const url = deliveryUrl(data.public_id, data.resource_type);
      if (!url) return { ok: false, error: 'bad_public_id' };
      const served = await waitUntilServed(url, { fetchImpl, sleep: opts.sleep, tries: opts.tries, delayMs: opts.delayMs });
      return served ? { ok: true, url, pending: true } : { ok: false, error: 'pending_not_served' };
    }

    // A re-import of a file we already stored: the stable id already exists.
    const msg = (data && data.error && data.error.message) || '';
    if (/already exists/i.test(msg)) {
      const url = deliveryUrl(publicIdFor(sourceUrl));
      const served = url && await waitUntilServed(url, { fetchImpl, sleep: opts.sleep, tries: 1 });
      if (served) return { ok: true, url, reused: true };
    }
    return { ok: false, error: msg || (data ? JSON.stringify(data).slice(0, 200) : `HTTP ${res.status}`) };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

/** Re-hosts a batch of supplier URLs, keeping the original URL for any
 * individual rehost that fails rather than dropping the image. Runs with
 * limited concurrency so an import with many images doesn't open dozens
 * of simultaneous Cloudinary requests. */
async function rehostAll(urls, concurrency = 4, opts = {}) {
  const out = new Array(urls.length);
  let i = 0;
  async function worker() {
    while (i < urls.length) {
      const idx = i++;
      const up = await uploadRemoteUrlToCloudinary(urls[idx], opts);
      out[idx] = up.ok ? up.url : urls[idx];
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
  return out;
}

module.exports = { uploadRemoteUrlToCloudinary, rehostAll, publicIdFor, deliveryUrl, waitUntilServed };
