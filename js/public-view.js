/* LEXDEN NOVA — public product view.
 *
 * The full product record (catalog/products) holds things shoppers must never
 * see: supplier cost and SKUs, supplier mappings, internal pricing notes, live
 * supplier stock, and paid delivery links. This file turns a full record into
 * the shopper-safe copy that is published as catalog/publicProducts and used by
 * every public surface (storefront, share pages, catalog.json, llms.txt, the
 * public API/MCP and NOVA AI).
 *
 * It is an ALLOW-LIST: a field reaches shoppers only if it is named below, so a
 * new internal field added by an import tool stays private by default.
 *
 * Works in the browser (window.NovaPublic) and in Node (require()).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NovaPublic = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Campaign pricing helper (js/seasonal.js). In the browser it is a separate
  // script; in Node it is required.
  var seasonalLib = (typeof module === 'object' && module.exports) ? require('./seasonal') : (typeof self !== 'undefined' ? self.NovaSeasonal : null);

  // Marks a record as the public copy. The admin save refuses to write any
  // product carrying this flag back into the full catalogue.
  var PUBLIC_FLAG = '_public';
  var STORE_SELLER = 'LEXDEN NOVA';

  // Plain fields copied as-is (after text clean-up where they are text).
  var COPY_FIELDS = [
    'id', 'shareId', 'slug', 'status', 'active', 'demo', 'featured', 'trending',
    'productType', 'format', 'level', 'category', 'categoryId', 'categoryName',
    'price', 'salePrice', 'discount', 'free', 'currency', 'outOfStock',
    'rating', 'reviewCount', 'itemCode', 'seller', 'secureDelivery',
    'affiliateEnabled', 'affiliateCommissionPct', 'externalPaymentLink', 'affiliateLink',
    'image', 'images', 'createdAt', 'updatedAt', 'publishedAt', 'buyButtonText',
  ];
  var TEXT_FIELDS = [
    'name', 'seoTitle', 'metaDescription', 'shortDescription', 'description', 'heroCopy',
    'durationNote', 'deliveryFormat', 'accessDelivery', 'supportWording', 'refundPolicy',
    'complianceDisclaimer', 'earningsDisclaimer', 'requirements', 'tools',
    'audienceFor', 'audienceNotFor', 'learningOutcomes', 'courseContents',
    'assignmentsDetails', 'capstoneDetails', 'certificateDetails',
  ];

  // Spec rows that describe the supplier or logistics rather than the product.
  var INTERNAL_SPEC_KEY = /\bcj\b|supplier|customs|logistics|shipping|source country|listed quantity|barcode|suggested (?:sell )?price|sell price|variant id|product id|\bstock\b|\bsku\b|freight|warehouse|cost/i;
  // Anything that still names the supplier after the rewrites below is dropped.
  var INTERNAL_TOKEN = /\bCJ\b|\bCJ[A-Z]{2}\d|cjdropshipping|dropship|\bsupplier\b|CJPacket|Liquid Line|PostNL|supplier sell|wholesale/i;
  var INTERNAL_TAG = /\bCJ\b|dropship|supplier|import/i;

  // Ordered rewrites: supplier wording -> neutral shopper wording.
  var REWRITES = [
    [/\bCJ Dropshipping\b/g, ''],
    [/Supplier stock, freight prices and carrier timelines are revalidated at checkout\.?/gi, 'Stock, delivery cost and delivery time are confirmed at checkout.'],
    [/shipped to the buyer through supplier fulfil?ment/gi, 'shipped to your delivery address'],
    [/(?:Live )?CJ freight and (?:delivery )?timing are (?:confirmed again|reconfirmed|revalidated) at checkout\.?/gi, 'Delivery cost and timing are confirmed at checkout.'],
    [/\bThe CJ shipping calculator\b/g, 'Our delivery check'],
    [/\bDoes CJ (?:currently )?return shipping to Nigeria\?/g, 'Does this currently ship to Nigeria?'],
    [/\bDoes CJ ship this variant to Nigeria\?/g, 'Does this option ship to Nigeria?'],
    [/\bCJ returned (\w+) shipping methods?\b/g, '$1 delivery options are available'],
    [/because CJ returned no valid shipping method[^.]*/gi, 'because no delivery route to Nigeria is available right now'],
    [/until CJ returns a valid compliant route/gi, 'until a compliant delivery route is available'],
    [/\bCJ currently returns no valid Nigeria shipping method\b/g, 'No delivery route to Nigeria is available right now'],
    [/\bA supported CJ shipping route\b/g, 'A supported delivery route'],
    [/\bCJ currently estimates\b/g, 'Current estimates are'],
    [/\bCJ currently offers routes from\b/g, 'Current delivery options take'],
    [/\bon its lowest-cost route\b/g, 'on the lowest-cost route'],
    [/\s*during the live \d{4}-\d{2}-\d{2} review/gi, ''],
    [/\bbased on CJ supplier data\b/gi, 'based on manufacturer data'],
    [/\bCJ supplier data\b/gi, 'manufacturer data'],
    [/\b(?:are |is )?supplier claims from CJ\b/gi, function (m) { return /^\s*(are|is) /i.test(m) ? m.replace(/supplier claims from CJ/i, 'manufacturer claims') : 'manufacturer claims'; }],
    [/\bthat CJ has not supplied\b/gi, 'that the manufacturer has not supplied'],
    [/\bbeyond the supplier record\b/gi, "beyond the manufacturer's specifications"],
    [/\bdesigned by the supplier\b/gi, 'designed by the manufacturer'],
    [/\b(?:CJ|supplier)-listed\b/gi, 'manufacturer-listed'],
    [/\blisted by CJ\b/gi, 'listed by the manufacturer'],
    [/\b(does|did) CJ (list|state|describe|label)\b/gi, '$1 the manufacturer $2'],
    [/\bCJ (lists|states|describes|labels|marks)\b/g, 'the manufacturer $1'],
    [/\bCJ supplies\b/g, 'this listing includes'],
    [/\bthe supplier\b/gi, 'the manufacturer'],
    [/\bNot provided by CJ\b\.?/gi, ''],
  ];

  function isPlainObject(v) { return v && typeof v === 'object' && !Array.isArray(v); }

  function capitaliseSentences(s) {
    return s.replace(/(^|[.!?]\s+)([a-z])/g, function (_, lead, ch) { return lead + ch.toUpperCase(); });
  }

  // Rewrite supplier wording; drop any sentence that still names the supplier.
  function cleanText(value) {
    if (value == null) return value;
    if (Array.isArray(value)) {
      return value.map(cleanText).filter(function (v) { return v != null && String(v).trim() !== ''; });
    }
    if (typeof value !== 'string') return value;
    var out = value;
    for (var i = 0; i < REWRITES.length; i++) out = out.replace(REWRITES[i][0], REWRITES[i][1]);
    if (INTERNAL_TOKEN.test(out)) {
      out = out.split('\n').map(function (line) {
        if (!INTERNAL_TOKEN.test(line)) return line;
        return line.split(/(?<=[.!?])\s+/).filter(function (s) { return !INTERNAL_TOKEN.test(s); }).join(' ');
      }).join('\n');
    }
    out = out.replace(/[ \t]{2,}/g, ' ').replace(/\s+([.,;:])/g, '$1').replace(/^[ \t]*[;,]\s*/gm, '');
    return capitaliseSentences(out.trim());
  }

  function cleanSpecs(specs) {
    if (!isPlainObject(specs)) return undefined;
    var out = {};
    Object.keys(specs).forEach(function (key) {
      if (INTERNAL_SPEC_KEY.test(key)) return;
      var value = specs[key];
      if (value == null || isPlainObject(value)) return;
      var text = cleanText(Array.isArray(value) ? value.join(', ') : String(value));
      if (!text || INTERNAL_TOKEN.test(text)) return;
      out[key] = text;
    });
    return Object.keys(out).length ? out : undefined;
  }

  function cleanFaqs(faqs) {
    if (!Array.isArray(faqs)) return undefined;
    var out = [];
    faqs.forEach(function (f) {
      if (!f) return;
      var q = cleanText(f.q || f.question || '');
      var a = cleanText(f.a || f.answer || '');
      if (!q || !a) return;
      if (/\bstock\b/i.test(q) && /\d{3,}/.test(a)) return; // live supplier stock counts
      out.push({ q: q, a: a });
    });
    return out.length ? out : undefined;
  }

  // "CJ live Nigeria routes verified …: Liquid Line USD 21.92 (20–60 days); Postal … (12–50)"
  // -> "Estimated 12–60 days to Nigeria. Exact cost and time are shown at checkout."
  function cleanDeliveryEstimate(text) {
    if (!text) return undefined;
    var s = String(text);
    if (!INTERNAL_TOKEN.test(s) && !/USD\s*\d/.test(s)) return cleanText(s);
    var lo = Infinity, hi = 0, m, re = /\((\d{1,3})\s*[–-]\s*(\d{1,3})(?:\s*days?)?\)/g;
    while ((m = re.exec(s))) { lo = Math.min(lo, +m[1]); hi = Math.max(hi, +m[2]); }
    if (hi > 0) return 'Estimated ' + lo + '–' + hi + ' days to Nigeria. Exact delivery cost and time are shown at checkout.';
    return 'Delivery cost and time are shown at checkout.';
  }

  var PUBLIC_STOCK_CAP = 99; // never publish the supplier's real warehouse count
  function capStock(n) {
    if (n == null || n === '') return n;
    var v = Number(n);
    return Number.isFinite(v) ? Math.max(0, Math.min(v, PUBLIC_STOCK_CAP)) : undefined;
  }

  function needsLiveQuote(ph) {
    var mappings = Array.isArray(ph.supplierMappings) ? ph.supplierMappings : [];
    var approved = mappings.some(function (m) { return m && m.status === 'MAPPED' && m.approvedForFulfillment === true && m.supplierId && m.providerKey; });
    var legacy = !!(ph.cj && (ph.cj.variantId || ph.cj.productId));
    return approved || legacy;
  }

  function cleanPhysical(ph) {
    if (!isPlainObject(ph)) return undefined;
    var out = {};
    ['stockStatus', 'shippingCountries', 'pickupAvailable', 'processingDays'].forEach(function (k) {
      if (ph[k] != null) out[k] = ph[k]; // enums and lists: copied untouched
    });
    ['weight', 'dimensions', 'returnPolicy', 'condition', 'warranty'].forEach(function (k) {
      if (typeof ph[k] === 'string' && ph[k].trim()) { var t = cleanText(ph[k]); if (t) out[k] = t; }
    });
    var est = cleanDeliveryEstimate(ph.deliveryEstimate);
    if (est) out.deliveryEstimate = est;
    // Checkout only needs to know whether a live delivery quote is required.
    // Same rule as the storefront's original isCjPhysicalProduct().
    if (needsLiveQuote(ph) || ph.quoteAtCheckout === true) out.quoteAtCheckout = true;
    return out;
  }

  function cleanGallery(gallery) {
    if (!Array.isArray(gallery)) return undefined;
    return gallery.filter(function (g) { return g && typeof g.url === 'string'; })
      .map(function (g) { return { url: g.url, type: g.type === 'video' ? 'video' : 'image', alt: cleanText(g.alt || '') }; });
  }

  function cleanOptions(options) {
    if (!Array.isArray(options)) return undefined;
    return options.map(function (o) {
      return {
        id: o.id, name: cleanText(o.name || ''),
        values: (o.values || []).map(function (v) { return { id: v.id, label: cleanText(v.label || '') }; }),
      };
    });
  }

  function isFree(p) {
    if (p.free === true) return true;
    var price = Number(p.salePrice != null && p.salePrice !== '' ? p.salePrice : p.price);
    return Number.isFinite(price) && price === 0;
  }

  // A variant's download is open only when the product is free AND the variant
  // itself costs nothing (NOVA 2.0 #14: a paid variant under a free product
  // used to publish its paid link).
  function variantIsFree(v, productIsFree) {
    if (!productIsFree) return false;
    var own = v.salePrice != null && v.salePrice !== '' ? v.salePrice : v.price;
    if (own == null || own === '') return true;
    var n = Number(own);
    return Number.isFinite(n) && n === 0;
  }

  function cleanVariants(variants, productIsFree) {
    if (!Array.isArray(variants)) return undefined;
    return variants.map(function (v) {
      v = isPlainObject(v) ? v : {};
      var out = {
        id: v.id, title: cleanText(v.title || ''), optionValues: v.optionValues,
        price: v.price, salePrice: v.salePrice, active: v.active, available: v.available,
        image: v.image, affiliateEnabled: v.affiliateEnabled, affiliateCommissionPct: v.affiliateCommissionPct,
      };
      if (v.stock != null) out.stock = capStock(v.stock);
      if (variantIsFree(v, productIsFree)) { if (v.deliveryLink) out.deliveryLink = v.deliveryLink; if (v.fileUrl) out.fileUrl = v.fileUrl; }
      else if (v.deliveryLink || v.fileUrl || v.hasDownload === true) out.hasDownload = true;
      Object.keys(out).forEach(function (k) { if (out[k] === undefined) delete out[k]; });
      return out;
    });
  }

  function toPublicProduct(p) {
    if (!isPlainObject(p)) return p;
    // Always project, even a record that claims to be the public copy already:
    // the flag is just a field, and trusting it would let a full record that
    // happens to carry it through untouched (NOVA 2.0 #15). Projecting a public
    // copy again gives the same copy.
    var out = {};
    COPY_FIELDS.forEach(function (k) { if (p[k] !== undefined) out[k] = p[k]; });
    TEXT_FIELDS.forEach(function (k) { if (p[k] !== undefined) out[k] = cleanText(p[k]); });
    if (p.stock != null) out.stock = capStock(p.stock);
    // The seller shown to shoppers is never the supplier, and a supplier SKU is not our item code.
    if (out.seller && INTERNAL_TOKEN.test(out.seller)) out.seller = STORE_SELLER;
    if (out.itemCode && /^CJ|\bCJ\b/i.test(String(out.itemCode))) delete out.itemCode;
    // Campaign block without the private margins.
    var seasonalCopy = seasonalLib && seasonalLib.publicSeasonal(p.seasonal); if (seasonalCopy) out.seasonal = seasonalCopy;
    var specs = cleanSpecs(p.specs); if (specs) out.specs = specs;
    var faqs = cleanFaqs(p.productFaqs); if (faqs) out.productFaqs = faqs;
    if (Array.isArray(p.tags)) out.tags = p.tags.filter(function (t) { return typeof t === 'string' && !INTERNAL_TAG.test(t); });
    if (Array.isArray(p.searchKeywords)) out.searchKeywords = p.searchKeywords.filter(function (t) { return typeof t === 'string' && !INTERNAL_TAG.test(t); });
    var physical = cleanPhysical(p.physical); if (physical) out.physical = physical;
    var gallery = cleanGallery(p.gallery); if (gallery) out.gallery = gallery;
    var options = cleanOptions(p.options); if (options) out.options = options;
    var free = isFree(p);
    var variants = cleanVariants(p.variants, free); if (variants) out.variants = variants;
    // Paid delivery links are handed out by the server after a verified payment
    // (/api/verify-paystack and /api/order-delivery). Free resources stay open.
    if (free) { if (p.deliveryLink) out.deliveryLink = p.deliveryLink; if (p.fileUrl) out.fileUrl = p.fileUrl; }
    else if (p.deliveryLink || p.fileUrl || p.hasDownload === true) { out.hasDownload = true; if (p.fileUrl || p.hasFile === true) out.hasFile = true; }
    if (out.affiliateLink === '#') delete out.affiliateLink;
    out[PUBLIC_FLAG] = true;
    return out;
  }

  // Drafts never leave the private catalogue.
  function toPublicCatalog(list) {
    return (Array.isArray(list) ? list : [])
      .filter(function (p) { return p && p.id != null && String(p.status || '').toLowerCase() !== 'draft'; })
      .map(toPublicProduct);
  }

  function isPublicCopy(p) { return !!(p && p[PUBLIC_FLAG]); }

  // catalog/settings mixes storefront copy with private operations data:
  // supplier records, supplier API config and the pricing/margin policy.
  // Shoppers get everything except those.
  var PRIVATE_CONTENT_KEY = /^(cj|supplier|commercePricingPolicy$|pricingPolicy$|margin)/i;
  function toPublicSettings(doc) {
    var src = doc || {};
    var out = {};
    ['services', 'feed', 'management', 'faqs'].forEach(function (k) { if (src[k] !== undefined) out[k] = src[k]; });
    var content = src.content || {};
    var c = {};
    Object.keys(content).forEach(function (k) { if (!PRIVATE_CONTENT_KEY.test(k)) c[k] = content[k]; });
    // The checkout only needs the "shipping looks high" threshold.
    var ship = content.commercePricingPolicy && content.commercePricingPolicy.shipping;
    if (ship && ship.highShippingItemPriceRatioWarning != null) {
      c.commercePricingPolicy = { shipping: { highShippingItemPriceRatioWarning: ship.highShippingItemPriceRatioWarning } };
    }
    out.content = c;
    out[PUBLIC_FLAG] = true;
    return out;
  }

  return {
    PUBLIC_FLAG: PUBLIC_FLAG,
    toPublicProduct: toPublicProduct,
    toPublicCatalog: toPublicCatalog,
    isPublicCopy: isPublicCopy,
    toPublicSettings: toPublicSettings,
    cleanText: cleanText,
    cleanSpecs: cleanSpecs,
    cleanFaqs: cleanFaqs,
    cleanDeliveryEstimate: cleanDeliveryEstimate,
  };
});
