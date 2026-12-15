#!/usr/bin/env node
'use strict';

// Builds the landing pages people search for, from the same live catalogue as the
// product pages (published products only, prices as checkout charges them):
//   collections/index.html            every shopper category
//   collections/<category>/index.html  one page per category, with ItemList data
//   gifts/index.html                  evergreen gift ideas by budget and type
//   gifts/christmas-gift-guide/       the Christmas guide while the season runs;
//                                     afterwards a noindex page that points to gifts/
//   merchant/google-products.xml      Google Merchant Center product feed (free
//                                     listings), physical products in naira
// Run by .github/workflows/sync-product-share-pages.yml before the sitemap.
const fs = require('node:fs/promises');
const path = require('node:path');
const {
  APP_NAME, GENERATOR_MARKER, plainText, productImage, effectivePrice, firstParagraph,
  fetchLiveProducts, fetchNgnRate, getEligibleProducts, categoryOf, isPhysical, seasonEnd,
} = require('./generate-product-share-pages');
const kit = require('./lib/page-kit');

const ROOT = path.resolve(__dirname, '..');
const BASE = kit.SITE_BASE;
const esc = kit.esc;

// The Christmas 2026 season, Lagos time. Same window as the banner in index.html.
const XMAS = { start: Date.parse('2026-12-01T00:00:00+01:00'), end: Date.parse('2027-01-06T23:59:59+01:00') };

// Budget bands in naira (dollars when no live rate is known).
const BUDGETS_NGN = [
  { id: 'under-25k', label: 'Under ₦25,000', max: 25000 },
  { id: '25k-50k', label: '₦25,000 to ₦50,000', min: 25000, max: 50000 },
  { id: 'over-50k', label: 'Over ₦50,000', min: 50000 },
];

function page(opts) {
  const url = BASE + opts.route;
  const lines = [
    '<!doctype html>',
    '<html lang="en-NG">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    '  <meta name="generator" content="' + GENERATOR_MARKER + '">',
    '  <meta name="theme-color" content="' + kit.BRAND.ink + '">',
    '  <title>' + esc(opts.title) + ' | ' + APP_NAME + '</title>',
    '  <meta name="description" content="' + esc(opts.description) + '">',
    opts.noindex
      ? '  <meta name="robots" content="noindex, follow">'
      : '  <meta name="robots" content="index, follow, max-image-preview:large">',
    opts.redirect ? '  <meta http-equiv="refresh" content="0; url=' + esc(opts.redirect) + '">' : '',
    '  <link rel="canonical" href="' + esc(opts.canonical || url) + '">',
    '  <meta property="og:type" content="website">',
    '  <meta property="og:locale" content="en_NG">',
    '  <meta property="og:site_name" content="' + APP_NAME + '">',
    '  <meta property="og:title" content="' + esc(opts.title) + '">',
    '  <meta property="og:description" content="' + esc(opts.description) + '">',
    '  <meta property="og:url" content="' + esc(url) + '">',
    opts.image ? '  <meta property="og:image" content="' + esc(opts.image) + '">' : '',
    '  <meta name="twitter:card" content="' + (opts.image ? 'summary_large_image' : 'summary') + '">',
    (opts.jsonLd || []).map(kit.ldScript).join('\n'),
    '  <style>' + kit.STYLE + '</style>',
    '</head>',
    '<body>',
    kit.header(opts.depth),
    '  <main>',
    opts.body,
    '  </main>',
    kit.footer(opts.depth),
    '</body>',
    '</html>',
  ];
  return lines.filter(function (line) { return line !== ''; }).join('\n') + '\n';
}

function priceOf(entry, rate) {
  const usd = effectivePrice(entry.product);
  return { usd: usd, ngn: kit.toNgn(usd, rate), label: usd === null ? '' : kit.priceText(usd, rate) };
}

function card(entry, rate, depth) {
  const p = entry.product;
  const price = priceOf(entry, rate);
  const name = plainText(p.name || entry.routeId);
  const tag = seasonEnd(p) ? '<span><span class="tag">' + esc(plainText(p.seasonLabel || 'Christmas price')) + '</span></span>' : '';
  return '      <li class="card"><a href="' + kit.up(depth) + 'product/' + encodeURIComponent(entry.routeId) + '/">'
    + '<img src="' + esc(productImage(p)) + '" alt="' + esc(name) + '" width="320" height="320" loading="lazy">'
    + '<span>' + esc(name) + '</span>' + (price.label ? '<strong>' + esc(price.label) + '</strong>' : '') + tag + '</a></li>';
}

function grid(entries, rate, depth) {
  return '    <ul class="grid">\n' + entries.map(function (e) { return card(e, rate, depth); }).join('\n') + '\n    </ul>';
}

function itemListLd(name, url, entries) {
  return {
    '@context': 'https://schema.org', '@type': 'ItemList', name: name, url: url,
    numberOfItems: entries.length,
    itemListElement: entries.slice(0, 100).map(function (e, i) {
      return { '@type': 'ListItem', position: i + 1, url: BASE + '/product/' + e.routeId + '/', name: plainText(e.product.name || e.routeId) };
    }),
  };
}

function byPrice(entries, rate) {
  return entries.slice().sort(function (a, b) { return (priceOf(a, rate).usd || 0) - (priceOf(b, rate).usd || 0); });
}

function groupByCategory(entries) {
  const groups = new Map();
  entries.forEach(function (e) {
    const c = categoryOf(e.product);
    if (!c) return;
    if (!groups.has(c.slug)) groups.set(c.slug, { category: c, entries: [] });
    groups.get(c.slug).entries.push(e);
  });
  return [...groups.values()].sort(function (a, b) { return a.category.name.localeCompare(b.category.name); });
}

function budgetBands(entries, rate) {
  return BUDGETS_NGN.map(function (band) {
    const list = entries.filter(function (e) {
      const ngn = priceOf(e, rate).ngn;
      if (ngn === null) return false;
      return (band.min === undefined || ngn >= band.min) && (band.max === undefined || ngn < band.max);
    });
    return { band: band, entries: byPrice(list, rate) };
  }).filter(function (b) { return b.entries.length; });
}

// "Estimated 12–25 days to Nigeria…" -> { lo: 12, hi: 25 }
function deliveryDays(product) {
  const est = product.physical && product.physical.deliveryEstimate;
  const m = /(\d{1,3})\s*[–-]\s*(\d{1,3})\s*days?/i.exec(String(est || ''));
  return m ? { lo: Number(m[1]), hi: Number(m[2]) } : null;
}

function addDays(now, days) { return new Date(now + days * 86400000).toISOString(); }

function renderCollection(group, rate) {
  const c = group.category;
  const route = '/collections/' + c.slug + '/';
  const entries = byPrice(group.entries, rate);
  const prices = entries.map(function (e) { return priceOf(e, rate); }).filter(function (p) { return p.usd !== null; });
  const range = prices.length ? prices[0].label + (prices.length > 1 ? ' to ' + prices[prices.length - 1].label : '') : '';
  const title = c.name + ' in Nigeria: prices and delivery';
  const description = 'Shop ' + entries.length + ' ' + c.name.toLowerCase() + ' product' + (entries.length === 1 ? '' : 's') + ' on ' + APP_NAME + (range ? ', ' + range : '') + '. Clear prices in naira, honest delivery dates, secure Paystack payment.';
  const body = [
    '    <p class="crumbs"><a href="../../index.html">Home</a> › <a href="../">Collections</a> › ' + esc(c.name) + '</p>',
    '    <h1>' + esc(c.name) + '</h1>',
    '    <p>' + entries.length + ' product' + (entries.length === 1 ? '' : 's') + (range ? ', ' + esc(range) : '') + '. Prices are what you pay for the item; any delivery fee is shown at checkout before you pay.</p>',
    grid(entries, rate, 2),
    '    <p class="note">Need help choosing? Every product page lists the delivery estimate, the returns window and answers to common questions.</p>',
  ].join('\n');
  return page({
    title: title, description: description, route: route, depth: 2,
    image: entries[0] ? productImage(entries[0].product) : '',
    jsonLd: [
      { '@context': 'https://schema.org', '@type': 'CollectionPage', name: c.name, url: BASE + route, description: description },
      itemListLd(c.name, BASE + route, entries),
      kit.breadcrumbLd([{ name: APP_NAME, url: BASE + '/' }, { name: 'Collections', url: BASE + '/collections/' }, { name: c.name, url: BASE + route }]),
    ],
    body: body,
  });
}

function renderCollectionsIndex(groups) {
  const body = [
    '    <h1>Shop by collection</h1>',
    '    <p>Every category on ' + APP_NAME + ', with the number of products in each.</p>',
    '    <ul>',
    groups.map(function (g) {
      return '      <li><a href="./' + esc(g.category.slug) + '/">' + esc(g.category.name) + '</a> <span class="meta">(' + g.entries.length + ')</span></li>';
    }).join('\n'),
    '    </ul>',
    '    <p><a href="../gifts/">Gift ideas</a> &middot; <a href="../product/">All products</a></p>',
  ].join('\n');
  return page({
    title: 'Collections', description: 'Browse ' + APP_NAME + ' by category: gadgets, beauty, fashion, home, kids, courses and more.',
    route: '/collections/', depth: 1, body: body,
    jsonLd: [{ '@context': 'https://schema.org', '@type': 'CollectionPage', name: APP_NAME + ' collections', url: BASE + '/collections/' }],
  });
}

function renderGiftsIndex(entries, rate, xmasLive) {
  const digital = byPrice(entries.filter(function (e) { return !isPhysical(e.product); }), rate);
  const physical = entries.filter(function (e) { return isPhysical(e.product); });
  const bands = budgetBands(physical, rate);
  const body = [
    '    <p class="crumbs"><a href="../index.html">Home</a> › Gifts</p>',
    '    <h1>Gift ideas</h1>',
    '    <p>Gifts for birthdays, anniversaries, graduations and holidays, sorted by budget. Every price is in naira and is what you pay for the item; delivery is shown at checkout.</p>',
    xmasLive ? '    <p class="note"><b>Christmas:</b> see the <a href="./christmas-gift-guide/">Christmas gift guide</a> for this season\'s prices and honest delivery dates.</p>' : '',
    digital.length ? '    <h2>Gifts that arrive instantly</h2>\n    <p>Courses and digital products are delivered online once payment is confirmed: no delivery wait and no delivery fee.</p>\n' + grid(digital.slice(0, 12), rate, 1) : '',
    bands.map(function (b) {
      return '    <h2 id="' + b.band.id + '">' + esc(b.band.label) + '</h2>\n' + grid(b.entries.slice(0, 12), rate, 1);
    }).join('\n'),
  ].filter(Boolean).join('\n');
  return page({
    title: 'Gift ideas by budget', description: 'Gift ideas on ' + APP_NAME + ' sorted by budget, with naira prices, delivery estimates and instant digital gifts.',
    route: '/gifts/', depth: 1, body: body,
    jsonLd: [
      { '@context': 'https://schema.org', '@type': 'CollectionPage', name: 'Gift ideas', url: BASE + '/gifts/' },
      itemListLd('Gift ideas', BASE + '/gifts/', digital.concat(physical)),
    ],
  });
}

function renderChristmasGuide(entries, rate, now) {
  const route = '/gifts/christmas-gift-guide/';
  const digital = byPrice(entries.filter(function (e) { return !isPhysical(e.product); }), rate);
  const seasonal = entries.filter(function (e) { return isPhysical(e.product) && seasonEnd(e.product); });
  const bands = budgetBands(seasonal, rate);
  const days = seasonal.map(function (e) { return deliveryDays(e.product); }).filter(Boolean);
  const fastest = days.length ? Math.min.apply(null, days.map(function (d) { return d.lo; })) : null;
  const slowest = days.length ? Math.max.apply(null, days.map(function (d) { return d.hi; })) : null;
  const deliveryLine = fastest !== null
    ? 'Ordered today, the gifts below are estimated to arrive between ' + kit.lagosDate(addDays(now, fastest)) + ' and ' + kit.lagosDate(addDays(now, slowest)) + ', depending on the item. Each product page shows its own estimate, and the delivery fee is shown at checkout before you pay.'
    : 'Each product page shows its delivery estimate, and the delivery fee is shown at checkout before you pay.';
  const body = [
    '    <p class="crumbs"><a href="../../index.html">Home</a> › <a href="../">Gifts</a> › Christmas gift guide</p>',
    '    <h1>Christmas gift guide 2026</h1>',
    '    <p><span class="tag">Christmas prices until 6 January 2027</span></p>',
    '    <p>Gifts with a Christmas price until 6 January 2027, Lagos time. After that date each item returns to its regular price automatically. We never show an invented "was" price.</p>',
    '    <p class="note"><b>Honest delivery dates:</b> ' + esc(deliveryLine) + ' If it must be there for Christmas Day, choose an instant digital gift.</p>',
    digital.length ? '    <h2>Instant digital gifts: delivered online after payment</h2>\n' + grid(digital.slice(0, 12), rate, 2) : '',
    bands.map(function (b) { return '    <h2 id="' + b.band.id + '">' + esc(b.band.label) + '</h2>\n' + grid(b.entries, rate, 2); }).join('\n'),
    '    <h2>Questions</h2>',
    '    <details><summary>When do Christmas prices end?</summary><p>At the end of 6 January 2027, Lagos time. Prices then return to normal on their own.</p></details>',
    '    <details><summary>Will it arrive before Christmas?</summary><p>Many physical gifts ship from abroad and may arrive in January. Each product page gives its own estimate. Digital gifts are delivered online straight after payment.</p></details>',
    '    <details><summary>How do I pay?</summary><p>By card, bank transfer or USSD, processed securely by Paystack.</p></details>',
    '    <details><summary>Can I return a gift?</summary><p>Yes, within the return window shown on each product page. <a href="../../legal/refunds.html">Read the returns policy</a>.</p></details>',
  ].filter(Boolean).join('\n');
  return page({
    title: 'Christmas gift guide 2026: gifts with Christmas prices',
    description: 'Christmas gifts on ' + APP_NAME + ' with Christmas prices until 6 January 2027, naira prices, honest delivery dates and instant digital gifts.',
    route: route, depth: 2, body: body,
    image: seasonal[0] ? productImage(seasonal[0].product) : '',
    jsonLd: [
      { '@context': 'https://schema.org', '@type': 'CollectionPage', name: 'Christmas gift guide 2026', url: BASE + route },
      itemListLd('Christmas gift guide 2026', BASE + route, digital.concat(seasonal)),
      kit.breadcrumbLd([{ name: APP_NAME, url: BASE + '/' }, { name: 'Gifts', url: BASE + '/gifts/' }, { name: 'Christmas gift guide', url: BASE + route }]),
    ],
  });
}

function renderChristmasEnded() {
  return page({
    title: 'Christmas gift guide', description: 'The Christmas 2026 season has ended. See our current gift ideas.',
    route: '/gifts/christmas-gift-guide/', canonical: BASE + '/gifts/', depth: 2, noindex: true, redirect: '../',
    body: '    <h1>The Christmas season has ended</h1>\n    <p>Christmas prices ended on 6 January 2027. <a href="../">See current gift ideas</a>.</p>',
  });
}

function xml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c];
  });
}

// Google Merchant Center feed (RSS 2.0, g: namespace). Physical, published, in
// stock products with a known naira price only; the landing page shows the same
// price. Shipping and returns are set once in Merchant Center (see the guide).
function renderMerchantFeed(entries, rate) {
  const items = entries.filter(function (e) {
    const p = e.product;
    return isPhysical(p) && kit.toNgn(effectivePrice(p), rate) !== null && /^https:\/\//.test(productImage(p)) && p.outOfStock !== true
      && !(p.physical && p.physical.stockStatus === 'out_of_stock');
  });
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">',
    '<channel>',
    '<title>' + xml(APP_NAME) + '</title>',
    '<link>' + xml(BASE + '/') + '</link>',
    '<description>' + xml(APP_NAME + ' products') + '</description>',
  ];
  items.forEach(function (e) {
    const p = e.product;
    const regular = kit.toNgn(kit.positive(p.price), rate);
    const charged = kit.toNgn(effectivePrice(p), rate);
    const images = (Array.isArray(p.gallery) ? p.gallery : [])
      .filter(function (g) { return g && g.type !== 'video' && /^https:\/\//.test(String(g.url || '')); })
      .map(function (g) { return g.url; })
      .filter(function (u) { return u !== productImage(p); })
      .slice(0, 10);
    const c = categoryOf(p);
    lines.push('<item>');
    lines.push('<g:id>' + xml(e.routeId) + '</g:id>');
    lines.push('<g:title>' + xml(plainText(p.name).slice(0, 150)) + '</g:title>');
    lines.push('<g:description>' + xml(firstParagraph(p.description || p.shortDescription || p.name, 5000)) + '</g:description>');
    lines.push('<g:link>' + xml(BASE + '/product/' + e.routeId + '/') + '</g:link>');
    lines.push('<g:image_link>' + xml(productImage(p)) + '</g:image_link>');
    images.forEach(function (u) { lines.push('<g:additional_image_link>' + xml(u) + '</g:additional_image_link>'); });
    lines.push('<g:availability>in_stock</g:availability>');
    lines.push('<g:condition>new</g:condition>');
    // A real discount only (salePrice below price). A seasonal price is the price.
    if (regular !== null && charged !== null && charged < regular) {
      lines.push('<g:price>' + regular.toFixed(2) + ' NGN</g:price>');
      lines.push('<g:sale_price>' + charged.toFixed(2) + ' NGN</g:sale_price>');
    } else {
      lines.push('<g:price>' + charged.toFixed(2) + ' NGN</g:price>');
    }
    lines.push('<g:brand>' + xml(APP_NAME) + '</g:brand>');
    lines.push('<g:identifier_exists>no</g:identifier_exists>');
    if (c) lines.push('<g:product_type>' + xml(c.name) + '</g:product_type>');
    lines.push('</item>');
  });
  lines.push('</channel>', '</rss>');
  return { xml: lines.join('\n') + '\n', count: items.length };
}

function buildSeoPages(products, options) {
  const opts = options || {};
  const rate = kit.positive(opts.rate);
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const entries = getEligibleProducts(products);
  const groups = groupByCategory(entries);
  const xmasLive = now >= XMAS.start && now <= XMAS.end;
  const files = new Map();
  files.set('collections/index.html', renderCollectionsIndex(groups));
  groups.forEach(function (g) { files.set('collections/' + g.category.slug + '/index.html', renderCollection(g, rate)); });
  files.set('gifts/index.html', renderGiftsIndex(entries, rate, xmasLive));
  if (xmasLive) files.set('gifts/christmas-gift-guide/index.html', renderChristmasGuide(entries, rate, now));
  else if (now > XMAS.end) files.set('gifts/christmas-gift-guide/index.html', renderChristmasEnded());
  const feed = renderMerchantFeed(entries, rate);
  files.set('merchant/google-products.xml', feed.xml);
  return { files: files, collectionSlugs: new Set(groups.map(function (g) { return g.category.slug; })), feedCount: feed.count };
}

async function writeIfChanged(filePath, content) {
  let current = '';
  try { current = await fs.readFile(filePath, 'utf8'); } catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
  if (current === content) return false;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
  return true;
}

async function removeStaleCollections(active) {
  const dir = path.join(ROOT, 'collections');
  let removed = 0;
  let list = [];
  try { list = await fs.readdir(dir, { withFileTypes: true }); } catch (error) { if (error && error.code === 'ENOENT') return 0; throw error; }
  for (const entry of list) {
    if (!entry.isDirectory() || active.has(entry.name)) continue;
    const file = path.join(dir, entry.name, 'index.html');
    try {
      if (!(await fs.readFile(file, 'utf8')).includes(GENERATOR_MARKER)) continue;
      await fs.rm(path.join(dir, entry.name), { recursive: true, force: true });
      removed++;
    } catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
  }
  return removed;
}

async function main() {
  const [products, rate] = await Promise.all([fetchLiveProducts(), fetchNgnRate()]);
  const built = buildSeoPages(products, { rate: rate });
  if (!built.collectionSlugs.size) throw new Error('No collections found; refusing to modify pages.');
  let updated = 0;
  for (const [rel, text] of built.files) if (await writeIfChanged(path.join(ROOT, rel), text)) updated++;
  const removed = await removeStaleCollections(built.collectionSlugs);
  console.log('SEO pages: ' + built.files.size + ' files, ' + updated + ' updated, ' + removed + ' stale collections removed; Merchant feed ' + built.feedCount + ' items' + (rate ? '' : ' (no naira rate: feed left empty)') + '.');
}

if (require.main === module) {
  main().catch(function (error) { console.error(error && error.stack ? error.stack : error); process.exitCode = 1; });
}

module.exports = { buildSeoPages, renderMerchantFeed, deliveryDays, XMAS, BUDGETS_NGN };
