// Server-side reads and writes of the product lists (catalog/products and
// catalog/publicProducts), which may be split across several storage pages.
// The page format lives in js/catalog-shards.js (shared with the browser).
//
// Every server path that reads or writes a product list goes through here,
// so no code path can read only the first page and save it back (which would
// delete every product on the other pages).
const shards = require('../../js/catalog-shards');

function ref(db, name) {
  return typeof db.doc === 'function' ? db.doc('catalog/' + name) : db.collection('catalog').doc(name);
}

function dataOf(snap) { return snap && snap.exists ? (snap.data() || {}) : null; }

// { head, list, shardCount } or null when the list has never been saved.
async function readCatalog(db, base = 'products') {
  return shards.readList(async (name) => dataOf(await ref(db, name).get()), base);
}

// The list alone ([] when never saved).
async function readCatalogList(db, base = 'products') {
  const out = await readCatalog(db, base);
  return out ? out.list : [];
}

// Same as reading the old single document: the head page's fields with
// `list` holding the whole list. null when it does not exist.
async function readCatalogDoc(db, base = 'products') {
  const out = await readCatalog(db, base);
  return out ? { ...out.head, list: out.list } : null;
}

function applyWrites(target, db, writes) {
  for (const w of writes) target.set(ref(db, w.name), w.data);
}

// Saves a whole list atomically (one batch). extra: other head fields.
async function writeCatalogList(db, base, list, extra) {
  const current = await ref(db, base).get();
  const prev = shards.countOf(dataOf(current));
  const plan = shards.planWrite(base, list, extra, prev);
  const batch = db.batch();
  applyWrites(batch, db, plan.writes);
  await batch.commit();
  return plan;
}

// Read-modify-write inside one transaction. fn(list) returns
// { list: newList, result } (or a new list). Throwing inside fn aborts.
async function mutateCatalogList(db, base, fn, extra) {
  return db.runTransaction(async (tx) => {
    const read = await shards.readList(async (name) => dataOf(await tx.get(ref(db, name))), base, 1);
    const before = read ? read.list : [];
    const prevCount = read ? read.shardCount : 0;
    const out = await fn(before.slice());
    const next = Array.isArray(out) ? out : out && out.list;
    if (!Array.isArray(next)) throw new Error('Catalogue update returned no list.');
    const headExtra = { ...(read ? stripPaging(read.head) : {}), ...(extra || {}) };
    const plan = shards.planWrite(base, next, headExtra, prevCount);
    applyWrites(tx, db, plan.writes);
    return Array.isArray(out) ? next : out.result;
  });
}

// Head fields other than the list and paging bookkeeping.
function stripPaging(head) {
  const x = { ...(head || {}) };
  delete x.list; delete x.shardCount; delete x.shardGen;
  return x;
}

// Parses a Firestore REST document into plain values (used by the public
// REST fallback readers).
function restValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(restValue);
  if ('mapValue' in v) return restFields(v.mapValue.fields || {});
  return null;
}
function restFields(fields) {
  const out = {};
  for (const k in fields) out[k] = restValue(fields[k]);
  return out;
}

// Reads a list over the public REST API (only works for publicly readable
// pages). fetchImpl defaults to global fetch. Returns the same shape as
// readCatalogDoc, or null.
async function readCatalogDocRest(projectId, base, fetchImpl, timeoutMs = 8000) {
  const f = fetchImpl || fetch;
  const getDoc = async (name) => {
    const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/catalog/${encodeURIComponent(name)}`;
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
    try {
      const r = await f(url, ctl ? { signal: ctl.signal } : undefined);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('Catalogue read failed (' + r.status + ').');
      const data = await r.json();
      return data && data.fields ? restFields(data.fields) : null;
    } finally { if (timer) clearTimeout(timer); }
  };
  const out = await shards.readList(getDoc, base);
  return out ? { ...out.head, list: out.list } : null;
}

module.exports = {
  readCatalog, readCatalogList, readCatalogDoc,
  writeCatalogList, mutateCatalogList,
  readCatalogDocRest, restFields,
  isShardOf: shards.isShardOf,
};
