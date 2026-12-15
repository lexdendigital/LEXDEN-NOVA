#!/usr/bin/env node
'use strict';

// Builds crawler-readable GitHub Pages routes from the live Firestore catalog.
// The storefront is still a client-rendered SPA; social crawlers need a real
// static HTML file for every product URL because they do not run the SPA JS.
const fs = require('node:fs/promises');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PRODUCT_DIR = path.join(ROOT, 'product');
const FIRESTORE_PROJECT = 'lexden-nova';
const FIRESTORE_DOCS = 'https://firestore.googleapis.com/v1/projects/' + FIRESTORE_PROJECT + '/databases/(default)/documents/catalog/';
// The shopper-safe copy (js/public-view.js). catalog/products is admin-only.
const FIRESTORE_URL = FIRESTORE_DOCS + 'publicProducts';
const FIRESTORE_FALLBACK_URL = FIRESTORE_DOCS + 'products';
const { toPublicCatalog } = require('../js/public-view');
const seasonal = require('../js/seasonal');
const kit = require('./lib/page-kit');
// The site's public address. Set NOVA_SITE_BASE to move to a custom domain.
const PAGES_BASE = kit.SITE_BASE;
const RENDER_BASE = 'https://lexden-nova.onrender.com';
const APP_URL = PAGES_BASE + '/index.html';
const APP_NAME = 'LEXDEN NOVA';
const FALLBACK_IMAGE = 'https://images.unsplash.com/photo-1551288049-bebda4e38f71?w=1200&h=630&fit=crop';
const FALLBACK_DESCRIPTION = 'Discover products, digital courses and tools at LEXDEN NOVA.';
const GENERATOR_MARKER = 'LEXDEN NOVA catalog-generated preview';
// Demo items are marked with `demo: true` on the product itself. Real products
// such as the p1 and p3-p8 courses must never be hidden by a hard-coded ID list.
const DEMO_PRODUCT_IDS = new Set();
const SAFE_ROUTE_ID = /^[A-Za-z0-9._~-]+$/;

function firestoreValue(value) {
  if (value == null) return null;
  if (Object.prototype.hasOwnProperty.call(value, 'stringValue')) return value.stringValue;
  if (Object.prototype.hasOwnProperty.call(value, 'integerValue')) return Number(value.integerValue);
  if (Object.prototype.hasOwnProperty.call(value, 'doubleValue')) return value.doubleValue;
  if (Object.prototype.hasOwnProperty.call(value, 'booleanValue')) return value.booleanValue;
  if (Object.prototype.hasOwnProperty.call(value, 'nullValue')) return null;
  if (Object.prototype.hasOwnProperty.call(value, 'arrayValue')) return (value.arrayValue.values || []).map(firestoreValue);
  if (Object.prototype.hasOwnProperty.call(value, 'mapValue')) return firestoreFields(value.mapValue.fields || {});
  return null;
}

function firestoreFields(fields) {
  const output = {};
  for (const key of Object.keys(fields || {})) output[key] = firestoreValue(fields[key]);
  return output;
}

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (char) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
  });
}

function plainText(value) {
  return String(value || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstParagraph(value, maxLength) {
  const raw = String(value || '');
  const paragraph = raw.split(/\n\s*\n/).map(function (part) { return part.trim(); }).find(Boolean) || raw.trim();
  const clean = plainText(paragraph);
  const limit = maxLength || 200;
  return clean.length > limit ? clean.slice(0, limit - 1).trim() + '…' : clean;
}

function productImage(product) {
  const galleryImage = Array.isArray(product.gallery)
    ? product.gallery.find(function (item) { return item && item.type !== 'video' && typeof item.url === 'string' && item.url.trim(); })
    : null;
  const candidates = [
    product.image,
    galleryImage && galleryImage.url,
    Array.isArray(product.images) ? product.images[0] : '',
  ];

  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    try {
      const parsed = new URL(candidate.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
    } catch (_) {
      // Skip malformed catalog image URLs; the next available image may be valid.
    }
  }
  return FALLBACK_IMAGE;
}

function socialImage(value) {
  try {
    const parsed = new URL(value || FALLBACK_IMAGE);
    if (parsed.hostname === 'res.cloudinary.com' && parsed.pathname.includes('/upload/')) {
      parsed.protocol = 'https:';
      parsed.pathname = parsed.pathname.replace('/upload/', '/upload/c_fill,w_1200,h_630,f_jpg,q_auto/');
    }
    return parsed.toString();
  } catch (_) {
    return FALLBACK_IMAGE;
  }
}

function getEligibleProducts(products) {
  const eligible = [];
  const seenRouteIds = new Set();

  for (const product of Array.isArray(products) ? products : []) {
    if (!product || product.id == null || !String(product.id).trim()) continue;
    const internalId = String(product.id).trim();
    if (DEMO_PRODUCT_IDS.has(internalId) || product.demo === true) continue;
    if (String(product.status || '').toLowerCase() === 'draft') continue;

    const routeId = String(product.shareId || internalId).trim();
    if (!SAFE_ROUTE_ID.test(routeId)) {
      throw new Error('Unsafe product share ID for product ' + internalId + ': ' + routeId);
    }
    if (seenRouteIds.has(routeId)) {
      throw new Error('Duplicate product share ID "' + routeId + '". Refusing to generate ambiguous preview pages.');
    }

    seenRouteIds.add(routeId);
    eligible.push({ product: product, routeId: routeId });
  }
  return eligible;
}

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// The price a shopper is charged: the sale price when it is a real discount.
function effectivePrice(product) {
  const price = positiveNumber(product.price);
  const sale = positiveNumber(product.salePrice);
  if (sale !== null && (price === null || sale < price)) return sale;
  return price;
}

function formatUsd(value) {
  return value === null ? '' : '$' + value.toFixed(2);
}

function descriptionParagraphs(value, maxParagraphs) {
  return String(value || '')
    .split(/\n\s*\n/)
    .map(function (part) { return plainText(part); })
    .filter(Boolean)
    .slice(0, maxParagraphs || 12);
}

// Structured data must match what the product page itself promises. A product's own
// stated policy wins (e.g. "7-day return ... customer pays return shipping"); when it
// states nothing, use the 14-day window published in legal/refunds.html.
function returnPolicyFor(product) {
  const text = String((product.physical && product.physical.returnPolicy) || product.refundPolicy || '');
  const match = /(\d{1,3})\s*-?\s*day/i.exec(text);
  const days = match ? Number(match[1]) : 14;
  const policy = {
    '@type': 'MerchantReturnPolicy',
    applicableCountry: 'NG',
    returnPolicyCategory: 'https://schema.org/MerchantReturnFiniteReturnWindow',
    merchantReturnDays: days > 0 ? days : 14,
    merchantReturnLink: PAGES_BASE + '/legal/refunds.html',
  };
  if (/customer pays return shipping/i.test(text)) policy.returnFees = 'https://schema.org/ReturnShippingFees';
  return policy;
}

function categoryOf(product) {
  const id = String(product.categoryId || product.category || '').trim();
  const name = plainText(product.categoryName || '') || (id ? id.charAt(0).toUpperCase() + id.slice(1) : '');
  const slug = id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug || name.includes('>')) return null; // raw supplier paths are not a shopper category
  return { id: id, slug: slug, name: name };
}

function isPhysical(product) {
  return String(product.productType || '').toUpperCase() === 'PHYSICAL';
}

// A season's end date, when the product is on a seasonal price right now.
function seasonEnd(product) {
  if (product.seasonActive !== true || !product.seasonal) return null;
  const t = Date.parse(product.seasonal.endsAt);
  return Number.isFinite(t) ? new Date(t) : null;
}

function buildJsonLd(product, title, description, image, pageUrl, rate) {
  const price = effectivePrice(product);
  const data = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: title,
    description: description,
    image: [productImage(product)],
    url: pageUrl,
  };
  if (product.itemCode) data.sku = String(product.itemCode);
  if (product.category) data.category = String(product.category);
  // Google asks for a brand or other global identifier. The seller is the real
  // provider of the item; fall back to the store name when none is recorded.
  data.brand = { '@type': 'Brand', name: String(product.seller || APP_NAME) };
  if (price !== null) {
    const physical = isPhysical(product);
    const outOfStock = (product.physical && product.physical.stockStatus === 'out_of_stock') || product.outOfStock === true;
    const ngn = kit.toNgn(price, rate);
    // Checkout charges naira (Math.round(usd * rate)), so publish the naira
    // amount when the live rate is known; dollars otherwise.
    data.offers = {
      '@type': 'Offer',
      url: pageUrl,
      priceCurrency: ngn !== null ? 'NGN' : 'USD',
      price: ngn !== null ? ngn.toFixed(2) : price.toFixed(2),
      availability: 'https://schema.org/' + (outOfStock ? 'OutOfStock' : 'InStock'),
      itemCondition: 'https://schema.org/NewCondition',
      seller: { '@type': 'Organization', name: APP_NAME },
      hasMerchantReturnPolicy: returnPolicyFor(product),
    };
    const end = seasonEnd(product);
    if (end) data.offers.priceValidUntil = end.toISOString().slice(0, 10);
    // Digital items have no postage. Physical items are priced by a live shipping
    // quote at checkout, so no fixed rate is published for them.
    if (!physical) {
      data.offers.shippingDetails = {
        '@type': 'OfferShippingDetails',
        shippingRate: { '@type': 'MonetaryAmount', value: 0, currency: data.offers.priceCurrency },
        shippingDestination: { '@type': 'DefinedRegion', addressCountry: 'NG' },
        deliveryTime: {
          '@type': 'ShippingDeliveryTime',
          handlingTime: { '@type': 'QuantitativeValue', minValue: 0, maxValue: 0, unitCode: 'DAY' },
          transitTime: { '@type': 'QuantitativeValue', minValue: 0, maxValue: 0, unitCode: 'DAY' },
        },
      };
    }
  }
  // Only publish ratings backed by at least one stored review.
  const rating = positiveNumber(product.rating);
  const reviews = positiveNumber(product.reviewCount);
  if (rating !== null && reviews !== null) {
    data.aggregateRating = { '@type': 'AggregateRating', ratingValue: String(rating), reviewCount: String(reviews) };
  }
  // Keep the JSON safe inside a <script> element.
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

function variantRows(product, rate) {
  if (!Array.isArray(product.variants)) return [];
  return product.variants
    .filter(function (v) { return v && v.active !== false && v.available !== false && plainText(v.title); })
    .slice(0, 24)
    .map(function (v) {
      const price = effectivePrice(v) || effectivePrice(product);
      return { title: plainText(v.title), price: price === null ? '' : kit.priceText(price, rate) };
    });
}

// Plain facts first: what AI assistants and shoppers both look for.
function keyFacts(product, priceLabel, returnDays) {
  const facts = [];
  const end = seasonEnd(product);
  if (priceLabel) {
    facts.push('<b>Price:</b> ' + escapeHtml(priceLabel) + (end ? ' (' + escapeHtml(plainText(product.seasonLabel || 'Christmas price')) + ' until ' + escapeHtml(kit.lagosDate(end.toISOString())) + ')' : ''));
  }
  if (isPhysical(product)) {
    const est = product.physical && product.physical.deliveryEstimate;
    facts.push('<b>Delivery:</b> ' + escapeHtml(est ? plainText(est) : 'Delivery cost and time are shown at checkout, before you pay.'));
    facts.push('<b>Delivery fee:</b> charged separately and shown at checkout.');
  } else {
    facts.push('<b>Delivery:</b> digital. Access is given online once payment is confirmed; nothing is posted.');
  }
  facts.push('<b>Returns:</b> ' + returnDays + '-day return window. <a href="../../legal/refunds.html">Read the returns policy</a>.');
  facts.push('<b>Payment:</b> card, bank transfer or USSD, processed securely by Paystack.');
  facts.push('<b>Sold by:</b> ' + escapeHtml(plainText(product.seller || APP_NAME)) + '.');
  return facts;
}

function faqItems(product, returnDays) {
  const items = [];
  (Array.isArray(product.productFaqs) ? product.productFaqs : []).slice(0, 8).forEach(function (f) {
    if (f && plainText(f.q) && plainText(f.a)) items.push({ q: plainText(f.q), a: plainText(f.a) });
  });
  if (isPhysical(product)) {
    items.push({ q: 'How much is delivery?', a: 'The delivery fee depends on your address and is shown at checkout before you pay. It is not included in the item price.' });
  }
  items.push({ q: 'How do I pay?', a: 'Pay by card, bank transfer or USSD. Payments are processed by Paystack; ' + APP_NAME + ' never sees your card details.' });
  items.push({ q: 'Can I return it?', a: 'Yes, within ' + returnDays + ' days, as set out in the returns policy. Contact us from your order page to start a return.' });
  return items;
}

function renderProductPreview(product, routeId, options) {
  const opts = options || {};
  const rate = kit.positive(opts.rate);
  // The search title may already end with the store name; never print it twice.
  const brandSuffix = new RegExp('\\s*[|–-]\\s*' + APP_NAME + '\\s*$', 'i');
  const seoTitle = plainText(product.seoTitle || product.name || APP_NAME).replace(brandSuffix, '') || APP_NAME;
  const title = plainText(product.name || '').replace(brandSuffix, '') || seoTitle;
  const description = firstParagraph(product.metaDescription || product.shortDescription || product.description, 200) || FALLBACK_DESCRIPTION;
  const image = socialImage(productImage(product));
  const pageUrl = PAGES_BASE + '/product/' + routeId + '/';
  // One canonical host: the page's own URL, not the Render API server.
  const canonicalUrl = pageUrl;
  const destination = '../../index.html#product/' + encodeURIComponent(routeId);
  const price = effectivePrice(product);
  const listPrice = positiveNumber(product.price);
  const paragraphs = descriptionParagraphs(product.description || product.shortDescription, 12);
  const specs = product.specs && typeof product.specs === 'object' ? Object.keys(product.specs) : [];
  const jsonLd = buildJsonLd(product, title, description, image, pageUrl, rate);
  const category = categoryOf(product);
  const returnDays = returnPolicyFor(product).merchantReturnDays;
  const priceLabel = price === null ? '' : (rate ? kit.priceText(price, rate) : formatUsd(price));
  const wasLabel = listPrice !== null && price !== null && listPrice > price ? (rate ? kit.priceText(listPrice, rate) : formatUsd(listPrice)) : '';
  const variants = variantRows(product, rate);
  const faqs = faqItems(product, returnDays);
  const crumbs = [{ name: APP_NAME, url: PAGES_BASE + '/' }];
  if (category) crumbs.push({ name: category.name, url: PAGES_BASE + '/collections/' + category.slug + '/' });
  crumbs.push({ name: title, url: pageUrl });
  const escapedTitle = escapeHtml(title);
  const escapedDescription = escapeHtml(description);
  const escapedImage = escapeHtml(image);
  const escapedPageUrl = escapeHtml(pageUrl);
  const escapedCanonicalUrl = escapeHtml(canonicalUrl);
  const escapedDestination = escapeHtml(destination);

  return [
    '<!doctype html>',
    '<html lang="en-NG">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    '  <meta name="generator" content="' + GENERATOR_MARKER + '">',
    '  <meta name="theme-color" content="' + kit.BRAND.ink + '">',
    '  <title>' + escapeHtml(seoTitle) + (priceLabel ? ' – ' + escapeHtml(priceLabel) : '') + ' | ' + APP_NAME + '</title>',
    '  <meta name="description" content="' + escapedDescription + '">',
    '  <link rel="canonical" href="' + escapedCanonicalUrl + '">',
    '  <meta property="og:type" content="product">',
    '  <meta property="og:locale" content="en_NG">',
    '  <meta property="og:site_name" content="' + APP_NAME + '">',
    '  <meta property="og:title" content="' + escapedTitle + '">',
    '  <meta property="og:description" content="' + escapedDescription + '">',
    '  <meta property="og:image" content="' + escapedImage + '">',
    '  <meta property="og:image:secure_url" content="' + escapedImage + '">',
    '  <meta property="og:image:width" content="1200">',
    '  <meta property="og:image:height" content="630">',
    '  <meta property="og:image:alt" content="' + escapedTitle + '">',
    '  <meta property="og:url" content="' + escapedPageUrl + '">',
    '  <meta name="twitter:card" content="summary_large_image">',
    '  <meta name="twitter:title" content="' + escapedTitle + '">',
    '  <meta name="twitter:description" content="' + escapedDescription + '">',
    '  <meta name="twitter:image" content="' + escapedImage + '">',
    '  <script type="application/ld+json">' + jsonLd + '</script>',
    kit.ldScript(kit.breadcrumbLd(crumbs)),
    '  <style>' + kit.STYLE + '</style>',
    '</head>',
    '<body>',
    kit.header(2),
    '  <main>',
    '    <p class="crumbs"><a href="../../index.html">Home</a>' + (category ? ' › <a href="../../collections/' + escapeHtml(category.slug) + '/">' + escapeHtml(category.name) + '</a>' : '') + ' › <a href="../">All products</a></p>',
    '    <div class="two">',
    '    <div><img src="' + escapeHtml(productImage(product)) + '" alt="' + escapedTitle + '" width="800" height="800" fetchpriority="high"></div>',
    '    <div>',
    '    <h1>' + escapedTitle + '</h1>',
    seasonEnd(product) ? '    <p><span class="tag">' + escapeHtml(plainText(product.seasonLabel || 'Christmas price')) + '</span></p>' : '',
    priceLabel ? '    <p class="price">' + escapeHtml(priceLabel) + (wasLabel ? '<span class="was">' + escapeHtml(wasLabel) + '</span>' : '') + '</p>' : '',
    '    <p><a class="btn" href="' + escapedDestination + '">View and buy on ' + APP_NAME + '</a></p>',
    '    <ul class="facts">',
    keyFacts(product, priceLabel, returnDays).map(function (f) { return '      <li>' + f + '</li>'; }).join('\n'),
    '    </ul>',
    '    </div>',
    '    </div>',
    variants.length
      ? '    <h2>Options and prices</h2>\n    <table>\n' + variants.map(function (v) {
        return '      <tr><th scope="row">' + escapeHtml(v.title) + '</th><td>' + escapeHtml(v.price) + '</td></tr>';
      }).join('\n') + '\n    </table>'
      : '',
    paragraphs.length ? '    <h2>About this product</h2>' : '',
    paragraphs.map(function (text) { return '    <p>' + escapeHtml(text) + '</p>'; }).join('\n'),
    specs.length
      ? '    <h2>Details</h2>\n    <table>\n' + specs.map(function (key) {
        return '      <tr><th scope="row">' + escapeHtml(key) + '</th><td>' + escapeHtml(product.specs[key]) + '</td></tr>';
      }).join('\n') + '\n    </table>'
      : '',
    '    <h2>Questions</h2>',
    faqs.map(function (f) { return '    <details><summary>' + escapeHtml(f.q) + '</summary><p>' + escapeHtml(f.a) + '</p></details>'; }).join('\n'),
    '    <p><a class="btn" href="' + escapedDestination + '">View and buy on ' + APP_NAME + '</a></p>',
    '    <p>More: ' + (category ? '<a href="../../collections/' + escapeHtml(category.slug) + '/">' + escapeHtml(category.name) + '</a> &middot; ' : '') + '<a href="../../gifts/">Gift ideas</a> &middot; <a href="../../feed/">Feed</a> &middot; <a href="../../affiliate-program/">Affiliate programme</a></p>',
    '  </main>',
    kit.footer(2),
    '</body>',
    '</html>',
    ''
  ].filter(function (line) { return line !== ''; }).join('\n') + '\n';
}

async function fetchLiveProducts() {
  // The list may span several storage pages (api/core/catalog-store.js);
  // readCatalogDocRest reads them all, or throws rather than return a part.
  const { readCatalogDocRest } = require('../api/core/catalog-store');
  let document = await readCatalogDocRest(FIRESTORE_PROJECT, 'publicProducts');
  // Until the server publishes the public copy for the first time, read the
  // old document; the projection below removes anything private either way.
  if (!document) document = await readCatalogDocRest(FIRESTORE_PROJECT, 'products');
  if (!document || !document.list) {
    throw new Error('Live catalog document has no list field; leaving existing preview pages untouched.');
  }
  const products = document.list;
  if (!Array.isArray(products)) throw new Error('Live catalog list is not an array; refusing to modify preview pages.');
  // Shoppers see the price that applies today: a season that has ended shows the
  // regular price again, exactly as checkout charges it.
  return seasonal.applySeasonToList(toPublicCatalog(products));
}

async function fetchNgnRate() {
  return kit.fetchNgnRate(FIRESTORE_DOCS, firestoreValue);
}

async function writeIfChanged(filePath, content) {
  let current = '';
  try {
    current = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
  if (current === content) return false;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
  return true;
}

async function removeStaleGeneratedPages(activeRouteIds) {
  let entries = [];
  try {
    entries = await fs.readdir(PRODUCT_DIR, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return 0;
    throw error;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || activeRouteIds.has(entry.name)) continue;
    const directory = path.join(PRODUCT_DIR, entry.name);
    const indexPath = path.join(directory, 'index.html');
    try {
      const html = await fs.readFile(indexPath, 'utf8');
      if (!html.includes(GENERATOR_MARKER)) continue;
      await fs.rm(directory, { recursive: true, force: true });
      removed++;
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
  }
  return removed;
}

async function main() {
  const products = await fetchLiveProducts();
  const rate = await fetchNgnRate();
  const entries = getEligibleProducts(products);
  if (entries.length === 0) {
    throw new Error('No eligible products found; refusing to remove existing preview pages.');
  }

  await fs.mkdir(PRODUCT_DIR, { recursive: true });
  const activeRouteIds = new Set(entries.map(function (entry) { return entry.routeId; }));
  let updated = 0;

  for (const entry of entries) {
    const filePath = path.join(PRODUCT_DIR, entry.routeId, 'index.html');
    const html = renderProductPreview(entry.product, entry.routeId, { rate: rate });
    if (await writeIfChanged(filePath, html)) updated++;
  }

  const removed = await removeStaleGeneratedPages(activeRouteIds);
  console.log('Product preview sync complete: ' + entries.length + ' published/non-draft products, ' + updated + ' pages created or updated, ' + removed + ' stale generated pages removed.');
}

if (require.main === module) {
  main().catch(function (error) {
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
  });
}

module.exports = {
  PAGES_BASE,
  APP_NAME,
  GENERATOR_MARKER,
  FIRESTORE_URL,
  FIRESTORE_DOCS,
  firestoreValue,
  escapeHtml,
  plainText,
  productImage,
  effectivePrice,
  formatUsd,
  fetchLiveProducts,
  fetchNgnRate,
  categoryOf,
  isPhysical,
  seasonEnd,
  returnPolicyFor,
  DEMO_PRODUCT_IDS,
  getEligibleProducts,
  renderProductPreview,
  firstParagraph,
  socialImage,
};
