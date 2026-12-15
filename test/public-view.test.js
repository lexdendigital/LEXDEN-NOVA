'use strict';
// The shopper-safe product copy (js/public-view.js). Everything a shopper,
// crawler, AI assistant or affiliate sees is built from this, so these tests
// pin down what must never leave the private catalogue.
const test = require('node:test');
const assert = require('node:assert/strict');
const pv = require('../js/public-view');
const { deliveryUrlFor } = require('../api/order-delivery');

const supplierPhone = () => ({
  id: 'cj-2502130228421619500', shareId: 'p28', status: 'published', productType: 'PHYSICAL',
  name: 'Rugged Phone', price: 307, seller: 'CJ Dropshipping', itemCode: 'CJSJ229025301AZ',
  description: 'Big battery phone. CJ supplies EU-plug charger variants; buyers may need an adapter. CJ lists 15,080mAh.',
  tags: ['Phone', 'CJ Dropshipping'],
  specs: { Battery: '15,080mAh', 'CJ product ID': '2502130228421619500', 'Supplier SKU': 'CJSJ229025301AZ', 'CJ supplier sell price': 'USD 10.39', 'Live CJ stock': '6545', 'Source country': 'CN', Condition: 'Not provided by CJ' },
  productFaqs: [
    { q: 'What is the live CJ stock?', a: '12277 units at the time checked.' },
    { q: 'What battery life does CJ list?', a: '4–8 hours.' },
  ],
  pricingReviewNotes: 'Live CJ China stock is 6,545', importSource: { supplier: 'CJ Dropshipping' }, publishBlockers: [],
  physical: {
    stockStatus: 'in_stock', supplierCost: 188, supplierSku: 'CJSJ229025301AZ', supplier: 'CJ Dropshipping',
    deliveryEstimate: 'CJ live Nigeria routes verified 2026-10-31: Liquid Line USD 21.92 (20–60 days); Postal USD 24.79 (12–50).',
    cj: { productId: '2502130228421619500', variantId: '2502130228421619700' },
    supplierMappings: [{ supplierCost: 188, status: 'MAPPED' }],
  },
  variants: [{ id: 'v1', title: 'Black', price: 307, stock: 6545, sku: 'CJSJ229025301AZ', cjVariantId: '2502130228421619700', active: true }],
});

test('public copy removes supplier costs, SKUs, mappings and internal notes', () => {
  const p = pv.toPublicProduct(supplierPhone());
  const json = JSON.stringify(p);
  for (const banned of ['supplierCost', 'supplierSku', 'supplierMappings', 'pricingReviewNotes', 'importSource', 'publishBlockers', 'cjVariantId', 'USD 10.39', 'Liquid Line', 'CJSJ']) {
    assert.ok(!json.includes(banned), `public copy must not contain ${banned}`);
  }
  assert.doesNotMatch(json, /\bCJ\b/);
  assert.equal(p.seller, 'LEXDEN NOVA');
  assert.equal(p.itemCode, undefined);
  assert.deepEqual(p.tags, ['Phone']);
  assert.deepEqual(Object.keys(p.specs), ['Battery']);
});

test('supplier wording is rewritten, not just deleted', () => {
  const p = pv.toPublicProduct(supplierPhone());
  assert.match(p.description, /This listing includes EU-plug charger variants/);
  assert.match(p.description, /The manufacturer lists 15,080mAh/);
  assert.deepEqual(p.productFaqs, [{ q: 'What battery life does the manufacturer list?', a: '4–8 hours.' }]);
});

test('delivery estimate keeps the day range but drops carriers and freight prices', () => {
  const p = pv.toPublicProduct(supplierPhone());
  assert.equal(p.physical.deliveryEstimate, 'Estimated 12–60 days to Nigeria. Exact delivery cost and time are shown at checkout.');
  assert.equal(p.physical.stockStatus, 'in_stock', 'status enums are copied untouched');
  assert.equal(p.physical.quoteAtCheckout, true);
});

test('public stock never reveals the warehouse count', () => {
  const p = pv.toPublicProduct(supplierPhone());
  assert.equal(p.variants[0].stock, 99);
  assert.equal(p.variants[0].sku, undefined);
});

test('paid delivery links stay private; free ones stay open', () => {
  const paid = pv.toPublicProduct({ id: 'c1', price: 8.7, deliveryLink: 'https://classroom.google.com/c/secret', productType: 'DIGITAL' });
  assert.equal(paid.deliveryLink, undefined);
  assert.equal(paid.hasDownload, true);
  const pdf = pv.toPublicProduct({ id: 'c2', price: 5, fileUrl: 'https://files.example/book.pdf' });
  assert.equal(pdf.fileUrl, undefined);
  assert.equal(pdf.hasFile, true);
  const free = pv.toPublicProduct({ id: 'f1', price: 0, deliveryLink: 'https://drive.example/free' });
  assert.equal(free.deliveryLink, 'https://drive.example/free');
  const paidVariant = pv.toPublicProduct({ id: 'c3', price: 5, variants: [{ id: 'a', price: 5, deliveryLink: 'https://x.example/a' }] });
  assert.equal(paidVariant.variants[0].deliveryLink, undefined);
  assert.equal(paidVariant.variants[0].hasDownload, true);
});

test('drafts never reach the public catalogue and the projection is idempotent', () => {
  const list = pv.toPublicCatalog([{ id: 'a', status: 'draft' }, supplierPhone()]);
  assert.equal(list.length, 1);
  assert.ok(pv.isPublicCopy(list[0]));
  assert.deepEqual(pv.toPublicProduct(list[0]), list[0]);
});

test('unknown internal fields stay private by default (allow-list)', () => {
  const p = pv.toPublicProduct({ id: 'x', price: 1, someNewSupplierField: 'secret', marginPct: 40 });
  assert.equal(p.someNewSupplierField, undefined);
  assert.equal(p.marginPct, undefined);
});

test('order-delivery hands out paid links only for digital, non-secure products', () => {
  assert.equal(deliveryUrlFor({ productType: 'DIGITAL', deliveryLink: 'https://drive.example/x' }), 'https://drive.example/x');
  assert.equal(deliveryUrlFor({ productType: 'DIGITAL', fileUrl: 'https://f.example/a.pdf', variants: [{ id: 'v', deliveryLink: 'https://v.example' }] }, 'v'), 'https://v.example');
  assert.equal(deliveryUrlFor({ productType: 'PHYSICAL', deliveryLink: 'https://x.example' }), null);
  assert.equal(deliveryUrlFor({ productType: 'DIGITAL', secureDelivery: true, deliveryLink: 'https://x.example' }), null);
  assert.equal(deliveryUrlFor({ productType: 'DIGITAL', deliveryLink: 'javascript:alert(1)' }), null);
  assert.equal(deliveryUrlFor(null), null);
});

test('toPublicSettings keeps storefront copy and drops supplier and pricing data', () => {
  const { toPublicSettings } = require('../js/public-view');
  const out = toPublicSettings({
    content: {
      appName: 'LEXDEN NOVA', paymentMode: 'live', exchangeRates: { NGN: 1600 },
      cjEnabled: true, cjApiBaseUrl: 'x', cjSourceCountry: 'CN', supplierNotes: 'x',
      commercePricingPolicy: { targetNetMarginPct: 25, shipping: { highShippingItemPriceRatioWarning: 0.2, markupPct: 10 } },
    },
    suppliers: [{ providerKey: 'cj' }],
    services: [{ id: 's1' }], feed: [], management: [], faqs: [],
  });
  assert.equal(out.suppliers, undefined);
  assert.equal(out.content.appName, 'LEXDEN NOVA');
  assert.equal(out.content.paymentMode, 'live');
  assert.deepEqual(out.content.exchangeRates, { NGN: 1600 });
  assert.ok(!Object.keys(out.content).some((k) => /^cj|^supplier/i.test(k)));
  assert.deepEqual(out.content.commercePricingPolicy, { shipping: { highShippingItemPriceRatioWarning: 0.2 } });
  assert.deepEqual(out.services, [{ id: 's1' }]);
  assert.ok(!/\bcj\b|margin/i.test(JSON.stringify(out)));
});

// NOVA 2.0 #14 / #15
test('#14: a paid variant under a free product never publishes its link', () => {
  const p = pv.toPublicProduct({
    id: 'f1', price: 0, productType: 'DIGITAL', deliveryLink: 'https://free.example/guide',
    variants: [
      { id: 'basic', price: 0, deliveryLink: 'https://free.example/basic' },
      { id: 'pro', price: 5000, deliveryLink: 'https://paid.example/pro' },
      { id: 'sale', price: 5000, salePrice: 0, deliveryLink: 'https://free.example/sale' },
      { id: 'inherit', deliveryLink: 'https://free.example/inherit' },
    ],
  });
  const v = Object.fromEntries(p.variants.map((x) => [x.id, x]));
  assert.equal(p.deliveryLink, 'https://free.example/guide');
  assert.equal(v.basic.deliveryLink, 'https://free.example/basic');
  assert.equal(v.pro.deliveryLink, undefined);
  assert.equal(v.pro.hasDownload, true);
  assert.equal(v.sale.deliveryLink, 'https://free.example/sale');
  assert.equal(v.inherit.deliveryLink, 'https://free.example/inherit');
  assert.doesNotMatch(JSON.stringify(p), /paid\.example/);
  const paid = pv.toPublicProduct({ id: 'p1', price: 9000, variants: [{ id: 'z', price: 0, deliveryLink: 'https://paid.example/z' }] });
  assert.equal(paid.variants[0].deliveryLink, undefined, 'a free variant of a paid product stays server-delivered');
});

test('#15: a full record that claims to be public is still projected', () => {
  const p = pv.toPublicProduct({ ...supplierPhone(), _public: true, price: 100, deliveryLink: 'https://paid.example/x' });
  const json = JSON.stringify(p);
  for (const banned of ['supplierCost', 'supplierSku', 'pricingReviewNotes', 'paid.example', 'CJSJ']) assert.ok(!json.includes(banned), banned);
  assert.equal(p.hasDownload, true);
  const again = pv.toPublicProduct(p);
  assert.deepEqual(again, p, 're-projecting a public copy changes nothing');
});
