// Keeps catalog/publicProducts (the shopper-safe copy) in step with
// catalog/products (the full, admin-only record).
//
// catalog/products is written from several places: the admin portal, the
// Claude connector (mcp/), CJ stock/sync jobs and media uploads. Rather than
// patch each writer, the server watches the document and republishes the
// public copy whenever it changes. The admin portal also writes the public
// copy itself on save, so a change shows up even while Render is asleep.
//
// The projection lives in js/public-view.js and is shared with the browser.
const { toPublicCatalog, toPublicSettings } = require('../../js/public-view');
const catalogStore = require('./catalog-store');

const PUBLIC_DOC = 'catalog/publicProducts';
const SOURCE_DOC = 'catalog/products';
const RETRY_MS = 60 * 1000;

function buildPublicDoc(list, source) {
  return { list: toPublicCatalog(list), updatedAt: new Date().toISOString(), source: source || 'server' };
}

// Writes the public copy only when its contents actually changed. Both
// lists may span several storage pages (api/core/catalog-store.js).
async function publishPublicCatalog(db, list, source) {
  const next = buildPublicDoc(list, source);
  const current = await catalogStore.readCatalogList(db, 'publicProducts').catch(() => null);
  if (current && JSON.stringify(current) === JSON.stringify(next.list)) return false;
  await catalogStore.writeCatalogList(db, 'publicProducts', next.list, { updatedAt: next.updatedAt, source: next.source });
  return true;
}

const PUBLIC_SETTINGS_DOC = 'catalog/publicSettings';
const SETTINGS_DOC = 'catalog/settings';

// Same idea for catalog/settings: drop suppliers, supplier config and the
// pricing policy, keep the storefront copy.
async function publishPublicSettings(db, data, source) {
  const pub = toPublicSettings(data);
  delete pub._public;
  const ref = db.doc(PUBLIC_SETTINGS_DOC);
  const current = await ref.get().catch(() => null);
  const strip = (d) => { const x = { ...(d || {}) }; delete x.updatedAt; delete x.source; return JSON.stringify(x); };
  if (current && current.exists && strip(current.data()) === JSON.stringify(pub)) return false;
  await ref.set({ ...pub, updatedAt: new Date().toISOString(), source: source || 'server' });
  return true;
}

function watchDoc(getDb, path, onData, label, log) {
  let unsubscribe = null;
  let stopped = false;
  const listen = () => {
    if (stopped) return;
    let db;
    try { db = getDb(); } catch (e) {
      log.warn(label + ' sync not started (no database):', e.message);
      return;
    }
    unsubscribe = db.doc(path).onSnapshot((snap) => {
      if (!snap.exists) return;
      onData(db, snap.data() || {});
    }, (err) => {
      log.error(label + ' watcher stopped, retrying in 60s:', err && err.message);
      try { unsubscribe && unsubscribe(); } catch (_) {}
      setTimeout(listen, RETRY_MS).unref();
    });
  };
  listen();
  return () => { stopped = true; try { unsubscribe && unsubscribe(); } catch (_) {} };
}

function startPublicCatalogSync(getDb, log = console) {
  // Every save rewrites the head page, so watching it is enough; the whole
  // list (all storage pages) is then read before publishing.
  const stopProducts = watchDoc(getDb, SOURCE_DOC, (db) => {
    catalogStore.readCatalogList(db, 'products')
      .then((list) => {
        if (!Array.isArray(list) || !list.length) return false; // never publish an empty store by accident
        return publishPublicCatalog(db, list, 'server').then((changed) => ({ changed, n: list.length }));
      })
      .then((r) => { if (r && r.changed) log.log(`Public catalogue republished (${r.n} products).`); })
      .catch((e) => log.error('Public catalogue publish failed:', e.message));
  }, 'Public catalogue', log);
  const stopSettings = watchDoc(getDb, SETTINGS_DOC, (db, data) => {
    if (!data.content) return;
    publishPublicSettings(db, data, 'server')
      .then((changed) => { if (changed) log.log('Public settings republished.'); })
      .catch((e) => log.error('Public settings publish failed:', e.message));
  }, 'Public settings', log);
  return () => { stopProducts(); stopSettings(); };
}

module.exports = { buildPublicDoc, publishPublicCatalog, publishPublicSettings, startPublicCatalogSync, PUBLIC_DOC, PUBLIC_SETTINGS_DOC };
