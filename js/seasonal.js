/* LEXDEN NOVA — seasonal (campaign) pricing.
 *
 * A product can carry a `seasonal` block, e.g. for the Christmas 2026 campaign:
 *
 *   seasonal: {
 *     campaign: 'christmas-2026', label: 'Christmas price',
 *     startsAt: '2026-12-15T00:00:00+01:00', endsAt: '2027-01-06T23:59:59+01:00',
 *     regularPrice: 17.08,                       // price after the campaign
 *     regularVariantPrices: { 'cj-123': 17.08 }, // same, per variant
 *     marginPct: 15, regularMarginPct: 25        // PRIVATE: never sent to shoppers
 *   }
 *
 * The stored price/variant prices are the CAMPAIGN prices. This module is the
 * single place that decides which price is in force right now, so the
 * storefront, the server's payment check and the static page generators all
 * agree and prices go back to normal on their own after `endsAt`.
 *
 *   active  : startsAt <= now <= endsAt  -> stored (campaign) price
 *   before  : now < startsAt             -> regular price
 *   ended   : now > endsAt               -> regular price
 *   none    : no valid endsAt            -> nothing is touched (fail safe)
 *
 * Nothing here ever invents a price: a missing regular price leaves the stored
 * price alone. Works in the browser (window.NovaSeasonal) and in Node.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NovaSeasonal = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The only keys shoppers may see. marginPct / regularMarginPct stay private.
  var PUBLIC_KEYS = ['campaign', 'label', 'startsAt', 'endsAt', 'regularPrice', 'regularVariantPrices'];

  function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
  function time(v) { var t = Date.parse(v); return isFinite(t) ? t : null; }
  function money(v) { return typeof v === 'number' && isFinite(v) && v >= 0 ? v : null; }
  function clock(now) { return typeof now === 'number' && isFinite(now) ? now : Date.now(); }

  function phase(seasonal, now) {
    if (!isObj(seasonal)) return 'none';
    var end = time(seasonal.endsAt);
    if (end === null) return 'none';
    var at = clock(now);
    if (at > end) return 'ended';
    var start = time(seasonal.startsAt);
    if (start !== null && at < start) return 'before';
    return 'active';
  }

  // The regular (non-campaign) base price for a product or one of its variants
  // when the campaign is NOT running; otherwise null (use the stored price).
  function baseOverride(product, variant, now) {
    if (!product) return null;
    var p = phase(product.seasonal, now);
    if (p !== 'ended' && p !== 'before') return null;
    var s = product.seasonal;
    if (variant) return isObj(s.regularVariantPrices) ? money(s.regularVariantPrices[variant.id]) : null;
    return money(s.regularPrice);
  }

  // Returns a copy of the product showing the price that is in force now.
  function applySeason(product, now) {
    if (!isObj(product) || !isObj(product.seasonal)) return product;
    var p = phase(product.seasonal, now);
    if (p === 'none') return product;
    var out = Object.assign({}, product);
    if (p === 'active') {
      out.seasonActive = true;
      out.seasonLabel = String(product.seasonal.label || 'Seasonal price');
      return out;
    }
    var reg = money(product.seasonal.regularPrice);
    if (reg !== null) out.price = reg;
    if (Array.isArray(product.variants) && isObj(product.seasonal.regularVariantPrices)) {
      var table = product.seasonal.regularVariantPrices;
      out.variants = product.variants.map(function (v) {
        var r = v && money(table[v.id]);
        return r === null || r === undefined ? v : Object.assign({}, v, { price: r });
      });
    }
    delete out.seasonal; // campaign over: nothing seasonal left to show
    return out;
  }

  function applySeasonToList(list, now) {
    return Array.isArray(list) ? list.map(function (p) { return applySeason(p, now); }) : list;
  }

  // The shopper-safe copy of a seasonal block (drops margins and any extra key).
  function publicSeasonal(seasonal) {
    if (!isObj(seasonal) || time(seasonal.endsAt) === null) return undefined;
    var out = {};
    PUBLIC_KEYS.forEach(function (k) { if (seasonal[k] !== undefined) out[k] = seasonal[k]; });
    return out;
  }

  // Is any campaign running right now for this campaign name (or any)?
  function campaignActive(products, campaign, now) {
    return (Array.isArray(products) ? products : []).some(function (p) {
      return p && isObj(p.seasonal) && (!campaign || p.seasonal.campaign === campaign) && phase(p.seasonal, now) === 'active';
    });
  }

  return {
    PUBLIC_KEYS: PUBLIC_KEYS,
    phase: phase,
    baseOverride: baseOverride,
    applySeason: applySeason,
    applySeasonToList: applySeasonToList,
    publicSeasonal: publicSeasonal,
    campaignActive: campaignActive,
  };
});
