'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSeoPages, renderMerchantFeed, deliveryDays, XMAS } = require('../scripts/generate-seo-pages');
const { renderProductPreview, getEligibleProducts } = require('../scripts/generate-product-share-pages');
const seasonal = require('../js/seasonal');
const kit = require('../scripts/lib/page-kit');

const RATE = 1330.635588;
const XMAS_BLOCK = {
  campaign: 'christmas-2026', label: 'Christmas price',
  startsAt: '2026-12-01T00:00:00+01:00', endsAt: '2027-01-06T23:59:59+01:00', regularPrice: 20,
};
const DURING = Date.parse('2026-12-15T12:00:00+01:00');
const AFTER = Date.parse('2027-01-10T12:00:00+01:00');

function catalogue(now) {
  const list = [
    { id: 'p1', shareId: 'p1', name: 'Course', productType: 'DIGITAL', category: 'courses', price: 5, image: 'https://example.com/c.jpg' },
    { id: 'p2', shareId: 'p2', name: 'Lamp', productType: 'PHYSICAL', categoryId: 'home', categoryName: 'Home & Living', price: 17.5, seasonal: XMAS_BLOCK,
      image: 'https://example.com/l.jpg', gallery: [{ url: 'https://example.com/l2.jpg' }],
      physical: { deliveryEstimate: 'Ships from overseas: about 15–50 days in total.' } },
    { id: 'p3', shareId: 'p3', name: 'Draft gadget', productType: 'PHYSICAL', category: 'gadgets', price: 30, status: 'draft', image: 'https://example.com/d.jpg' },
    { id: 'p4', shareId: 'p4', name: 'Odd', productType: 'PHYSICAL', categoryName: 'Computer > Bags', price: 40, image: 'https://example.com/o.jpg' },
  ];
  return seasonal.applySeasonToList(list, now);
}

test('collections: one page per shopper category, drafts and raw supplier paths left out', () => {
  const { files, collectionSlugs } = buildSeoPages(catalogue(DURING), { rate: RATE, now: DURING });
  assert.deepEqual([...collectionSlugs].sort(), ['courses', 'home']);
  const home = files.get('collections/home/index.html');
  assert.match(home, /<h1>Home &amp; Living<\/h1>/);
  assert.match(home, /href="\.\.\/\.\.\/product\/p2\/"/);
  assert.doesNotMatch(home, /Draft gadget/);
  const lds = [...home.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  const list = lds.find((d) => d['@type'] === 'ItemList');
  assert.equal(list.numberOfItems, 1);
  assert.equal(list.itemListElement[0].url, kit.SITE_BASE + '/product/p2/');
  assert.ok(lds.find((d) => d['@type'] === 'BreadcrumbList'));
  assert.match(home, /rel="canonical" href="https:\/\/lexdendigital\.github\.io\/LEXDEN-NOVA\/collections\/home\/"/);
});

test('Christmas guide exists during the season and becomes a noindex pointer after it', () => {
  const during = buildSeoPages(catalogue(DURING), { rate: RATE, now: DURING }).files.get('gifts/christmas-gift-guide/index.html');
  assert.ok(during);
  assert.match(during, /Christmas prices until 6 January 2027/);
  assert.match(during, /index, follow/);
  // Honest dates: 15–50 days from 15 December.
  assert.match(during, /between 30 December 2026 and 3 February 2027/);
  assert.match(during, /Course/); // instant digital gifts listed
  const after = buildSeoPages(catalogue(AFTER), { rate: RATE, now: AFTER }).files.get('gifts/christmas-gift-guide/index.html');
  assert.match(after, /noindex/);
  assert.match(after, /http-equiv="refresh" content="0; url=\.\.\/"/);
  assert.doesNotMatch(after, /Lamp/);
  const before = buildSeoPages(catalogue(XMAS.start - 86400000), { rate: RATE, now: XMAS.start - 86400000 }).files;
  assert.equal(before.has('gifts/christmas-gift-guide/index.html'), false);
});

test('gift ideas sort physical gifts into naira budget bands', () => {
  const gifts = buildSeoPages(catalogue(DURING), { rate: RATE, now: DURING }).files.get('gifts/index.html');
  assert.match(gifts, /id="under-25k"/); // 17.50 USD = ₦23,286
  assert.match(gifts, /₦23,286/);
  assert.match(gifts, /id="over-50k"/); // 40 USD = ₦53,225
});

test('Merchant Center feed: physical, published, naira, matching the page price', () => {
  const entries = getEligibleProducts(catalogue(DURING));
  const { xml, count } = renderMerchantFeed(entries, RATE);
  assert.equal(count, 2); // p2 and p4; the course is digital, p3 is a draft
  assert.match(xml, /<g:id>p2<\/g:id>/);
  assert.match(xml, /<g:price>23286\.00 NGN<\/g:price>/);
  assert.doesNotMatch(xml, /<g:sale_price>/); // a seasonal price is not a fake discount
  assert.match(xml, /<g:additional_image_link>https:\/\/example\.com\/l2\.jpg<\/g:additional_image_link>/);
  assert.doesNotMatch(xml, /<g:id>p1<\/g:id>|<g:id>p3<\/g:id>/);
  assert.equal(renderMerchantFeed(entries, null).count, 0); // never a guessed rate
  const page = renderProductPreview(catalogue(DURING)[1], 'p2', { rate: RATE });
  assert.match(page, /₦23,286/);
});

test('product page: naira offer, season end date, breadcrumbs and key facts', () => {
  const product = catalogue(DURING)[1];
  const html = renderProductPreview(product, 'p2', { rate: RATE });
  const lds = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  const ld = lds.find((d) => d['@type'] === 'Product');
  assert.equal(ld.offers.priceCurrency, 'NGN');
  assert.equal(ld.offers.price, '23286.00');
  assert.equal(ld.offers.priceValidUntil, '2027-01-06');
  assert.equal(ld.offers.itemCondition, 'https://schema.org/NewCondition');
  assert.equal(ld.offers.shippingDetails, undefined); // fee is quoted at checkout
  const crumbs = lds.find((d) => d['@type'] === 'BreadcrumbList');
  assert.equal(crumbs.itemListElement[1].item, kit.SITE_BASE + '/collections/home/');
  assert.match(html, /Christmas price until 6 January 2027/);
  assert.match(html, /<b>Delivery fee:<\/b> charged separately/);
  assert.doesNotMatch(html, /class="was"/); // no invented struck-through price
  assert.match(html, /<title>Lamp – ₦23,286 \| LEXDEN NOVA<\/title>/);
});

test('after the season the page shows the regular price and no seasonal claim', () => {
  const html = renderProductPreview(catalogue(AFTER)[1], 'p2', { rate: RATE });
  assert.match(html, /₦26,613/); // 20 USD regular price
  assert.doesNotMatch(html, /Christmas price/);
  assert.doesNotMatch(html, /priceValidUntil/);
});

test('store name is never printed twice in the title', () => {
  const html = renderProductPreview({ id: 'p9', name: 'Mug', seoTitle: 'Ceramic Mug | LEXDEN NOVA', price: 5 }, 'p9');
  assert.match(html, /<title>Ceramic Mug – \$5\.00 \| LEXDEN NOVA<\/title>/);
  assert.match(html, /<h1>Mug<\/h1>/);
});

test('delivery estimate parsing and a custom domain base', () => {
  assert.deepEqual(deliveryDays({ physical: { deliveryEstimate: 'Estimated 12–60 days to Nigeria.' } }), { lo: 12, hi: 60 });
  assert.equal(deliveryDays({ physical: {} }), null);
  const path = require.resolve('../scripts/lib/page-kit');
  const saved = process.env.NOVA_SITE_BASE;
  try {
    delete require.cache[path];
    process.env.NOVA_SITE_BASE = 'https://shop.example.ng/';
    assert.equal(require(path).SITE_BASE, 'https://shop.example.ng');
    delete require.cache[path];
    process.env.NOVA_SITE_BASE = 'javascript:alert(1)';
    assert.equal(require(path).SITE_BASE, kit.DEFAULT_BASE);
  } finally {
    if (saved === undefined) delete process.env.NOVA_SITE_BASE; else process.env.NOVA_SITE_BASE = saved;
    delete require.cache[path];
    require(path);
  }
});
