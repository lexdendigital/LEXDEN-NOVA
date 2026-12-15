// Catalogue storage pages (js/catalog-shards.js, api/core/catalog-store.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const shards = require('../js/catalog-shards');
const store = require('../api/core/catalog-store');

// Minimal in-memory Firestore: doc(path).get/set, batch(), runTransaction().
function fakeDb(initial = {}) {
  const docs = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.parse(JSON.stringify(v))]));
  const snap = (path) => ({ exists: docs.has(path), data: () => JSON.parse(JSON.stringify(docs.get(path))) });
  const ref = (path) => ({ path, get: async () => snap(path), set: async (d) => { docs.set(path, JSON.parse(JSON.stringify(d))); } });
  const db = {
    docs,
    writes: 0,
    doc: ref,
    batch() {
      const ops = [];
      return { set: (r, d) => ops.push([r.path, d]), commit: async () => { for (const [p, d] of ops) { docs.set(p, JSON.parse(JSON.stringify(d))); db.writes++; } } };
    },
    async runTransaction(fn) {
      const ops = [];
      const tx = { get: async (r) => snap(r.path), set: (r, d) => { ops.push([r.path, d]); } };
      const out = await fn(tx);
      for (const [p, d] of ops) { docs.set(p, JSON.parse(JSON.stringify(d))); db.writes++; }
      return out;
    },
  };
  return db;
}

function bigProduct(i, kb = 50) {
  return { id: 'p' + i, name: 'Product ' + i, status: 'published', description: 'x'.repeat(kb * 1024) };
}

test('small lists stay in one page, the old single-document shape', () => {
  const plan = shards.planWrite('products', [{ id: 'a' }, { id: 'b' }], { source: 'test' }, 0);
  assert.equal(plan.shardCount, 1);
  assert.equal(plan.writes.length, 1);
  assert.equal(plan.writes[0].name, 'products');
  assert.deepEqual(plan.writes[0].data.list, [{ id: 'a' }, { id: 'b' }]);
  assert.equal(plan.writes[0].data.source, 'test');
});

test('a large list is split into pages under the size limit, head written last', () => {
  const list = Array.from({ length: 40 }, (_, i) => bigProduct(i, 50)); // ~2 MB
  const plan = shards.planWrite('products', list, {}, 0);
  assert.ok(plan.shardCount >= 4, 'expected several pages, got ' + plan.shardCount);
  assert.equal(plan.writes[plan.writes.length - 1].name, 'products');
  for (const w of plan.writes) {
    assert.ok(shards.utf8Bytes(JSON.stringify(w.data)) < 1000000, w.name + ' is too big');
  }
  const back = shards.joinPages(plan.writes[plan.writes.length - 1].data, plan.writes.slice(0, -1).map((w) => w.data));
  assert.deepEqual(back.map((p) => p.id), list.map((p) => p.id));
});

test('one product too large to save is refused with its id', () => {
  assert.throws(() => shards.splitList([bigProduct(1, 700)]), /Product "p1" is too large/);
});

test('pages from two different saves are never joined', () => {
  const head = { list: [{ id: 'a' }], shardCount: 2, shardGen: 'new' };
  assert.throws(() => shards.joinPages(head, [{ list: [{ id: 'b' }], shardGen: 'old' }]), /different saves/);
  assert.throws(() => shards.joinPages(head, [null]), /missing/);
});

test('a read that keeps seeing a missing page fails instead of returning a partial list', async () => {
  const docs = { products: { list: [{ id: 'a' }], shardCount: 2, shardGen: 'g' } };
  await assert.rejects(shards.readList(async (n) => docs[n] || null, 'products', 2), /missing/);
});

test('isShardOf matches only numbered pages of the same list', () => {
  assert.equal(shards.isShardOf('products', 'products__1'), true);
  assert.equal(shards.isShardOf('products', 'products__12'), true);
  assert.equal(shards.isShardOf('products', 'publicProducts__1'), false);
  assert.equal(shards.isShardOf('products', 'products__x'), false);
  assert.equal(shards.isShardOf('products', 'products'), false);
});

test('store: an old single-document catalogue reads unchanged', async () => {
  const db = fakeDb({ 'catalog/products': { list: [{ id: 'a' }, { id: 'b' }] } });
  assert.deepEqual((await store.readCatalogList(db, 'products')).map((p) => p.id), ['a', 'b']);
  assert.equal(await store.readCatalogDoc(db, 'missing'), null);
  assert.deepEqual(await store.readCatalogList(db, 'missing'), []);
});

test('store: write then read round-trips a list larger than one Firestore document', async () => {
  const db = fakeDb();
  const list = Array.from({ length: 30 }, (_, i) => bigProduct(i, 60)); // ~1.8 MB
  await store.writeCatalogList(db, 'products', list, { source: 'test' });
  assert.ok(db.docs.has('catalog/products__1'));
  const back = await store.readCatalogDoc(db, 'products');
  assert.equal(back.list.length, 30);
  assert.equal(back.source, 'test');
});

test('store: a smaller save retires the pages it no longer uses', async () => {
  const db = fakeDb();
  await store.writeCatalogList(db, 'products', Array.from({ length: 30 }, (_, i) => bigProduct(i, 60)));
  const before = (await store.readCatalog(db, 'products')).shardCount;
  await store.writeCatalogList(db, 'products', [{ id: 'only' }]);
  const out = await store.readCatalog(db, 'products');
  assert.equal(out.shardCount, 1);
  assert.deepEqual(out.list, [{ id: 'only' }]);
  for (let i = 1; i < before; i++) {
    const page = db.docs.get('catalog/products__' + i);
    assert.equal(page.retired, true);
    assert.deepEqual(page.list, []);
  }
});

test('store: mutate edits one product on a later page without losing the others', async () => {
  const db = fakeDb();
  const list = Array.from({ length: 30 }, (_, i) => bigProduct(i, 60));
  await store.writeCatalogList(db, 'products', list, { keep: 'me' });
  const result = await store.mutateCatalogList(db, 'products', (l) => {
    const i = l.findIndex((p) => p.id === 'p29');
    l[i] = { ...l[i], name: 'Edited' };
    return { list: l, result: l[i].name };
  });
  assert.equal(result, 'Edited');
  const back = await store.readCatalogDoc(db, 'products');
  assert.equal(back.list.length, 30);
  assert.equal(back.list.find((p) => p.id === 'p29').name, 'Edited');
  assert.equal(back.keep, 'me', 'other head fields survive a mutate');
});

test('connector helpers (mcp/lib/settings.js) work across pages', async () => {
  const settings = require('../mcp/lib/settings');
  const db = fakeDb();
  await store.writeCatalogList(db, 'products', Array.from({ length: 30 }, (_, i) => bigProduct(i, 60)));
  await settings.upsertCatalogItem(db, 'products', { id: 'new1', name: 'New' }, { isNew: true });
  await assert.rejects(settings.upsertCatalogItem(db, 'products', { id: 'new1' }, { isNew: true }), /already exists/);
  await settings.upsertCatalogItem(db, 'products', { id: 'p28', status: 'draft' }, { isNew: false });
  await settings.appendCatalogProductMedia(db, 'p27', { url: 'https://res.cloudinary.com/x/image/upload/a', type: 'image' });
  await settings.deleteCatalogItem(db, 'products', 'p0');
  const list = await settings.listCatalogDoc(db, 'products');
  assert.equal(list.length, 30);
  assert.equal(list.find((p) => p.id === 'p28').status, 'draft');
  assert.equal(list.find((p) => p.id === 'p28').description.length, 60 * 1024, 'merge keeps other fields');
  assert.equal(list.find((p) => p.id === 'p27').gallery.length, 1);
  assert.ok(!list.some((p) => p.id === 'p0'));
  // Categories are still a single plain document.
  await settings.upsertCatalogItem(db, 'categories', { id: 'gifts', name: 'Gifts' }, { isNew: true });
  assert.deepEqual(db.docs.get('catalog/categories').list, [{ id: 'gifts', name: 'Gifts' }]);
});

test('public copy publisher reads every page and only rewrites on change', async () => {
  const { publishPublicCatalog } = require('../api/core/public-catalog');
  const db = fakeDb();
  const list = Array.from({ length: 30 }, (_, i) => ({ ...bigProduct(i, 60), physical: { supplierCost: 3.5 } }));
  assert.equal(await publishPublicCatalog(db, list, 'test'), true);
  const pub = await store.readCatalogList(db, 'publicProducts');
  assert.equal(pub.length, 30);
  assert.ok(!JSON.stringify(pub).includes('supplierCost'), 'supplier cost never reaches the public copy');
  const writes = db.writes;
  assert.equal(await publishPublicCatalog(db, list, 'test'), false);
  assert.equal(db.writes, writes);
});

test('REST reader follows pages and stops on a missing one', async () => {
  const enc = (v) => {
    if (Array.isArray(v)) return { arrayValue: { values: v.map(enc) } };
    if (v && typeof v === 'object') return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) } };
    if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    if (typeof v === 'boolean') return { booleanValue: v };
    if (v == null) return { nullValue: null };
    return { stringValue: String(v) };
  };
  const pages = {
    publicProducts: { list: [{ id: 'a' }], shardCount: 2, shardGen: 'g' },
    publicProducts__1: { list: [{ id: 'b', price: 1.5 }], shardIndex: 1, shardGen: 'g' },
  };
  const fetchImpl = async (url) => {
    const name = decodeURIComponent(url.split('/catalog/')[1]);
    if (!pages[name]) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => ({ fields: enc(pages[name]).mapValue.fields }) };
  };
  const doc = await store.readCatalogDocRest('demo', 'publicProducts', fetchImpl);
  assert.deepEqual(doc.list, [{ id: 'a' }, { id: 'b', price: 1.5 }]);
  delete pages.publicProducts__1;
  await assert.rejects(store.readCatalogDocRest('demo', 'publicProducts', fetchImpl), /missing/);
});

test('no server code reads catalog/products directly any more', () => {
  const fs = require('fs');
  const path = require('path');
  const root = path.join(__dirname, '..');
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else if (p.endsWith('.js')) files.push(p);
    }
  };
  for (const d of ['api', 'mcp', 'scripts']) walk(path.join(root, d));
  files.push(path.join(root, 'server.js'), path.join(root, 'admin-console', 'admin.js'), path.join(root, 'js', 'state.js'));
  const direct = /doc\(\s*['"]catalog\/(products|publicProducts)['"]\s*\)|collection\(\s*['"]catalog['"]\s*\)\s*\.doc\(\s*['"](products|publicProducts)['"]\s*\)|doc\(\s*fbDb\s*,\s*"catalog"\s*,\s*"(products|publicProducts)"\s*\)/;
  const offenders = files.filter((f) => direct.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(root, f));
  assert.deepEqual(offenders, []);
});
