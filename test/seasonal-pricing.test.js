'use strict';
// Christmas / campaign pricing: prices must go back to the regular price on their
// own after the campaign, on the server and in the shopper copy, and the private
// margin figures must never reach shoppers.
const test = require('node:test');
const assert = require('node:assert/strict');
const seasonal = require('../js/seasonal');
const { effectivePrice, resolveProductSelection } = require('../api/product-variants');
const { toPublicProduct } = require('../js/public-view');

const START = Date.parse('2026-12-15T00:00:00+01:00');
const END = Date.parse('2027-01-06T23:59:59+01:00');
const product = () => ({
  id: 'p-test', status: 'published', productType: 'PHYSICAL', price: 2.26, salePrice: null,
  options: [{ id: 'o', name: 'Size', values: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }],
  variants: [
    { id: 'v1', price: 2.26, salePrice: null, active: true, optionValues: { o: 'a' } },
    { id: 'v2', price: 3.18, salePrice: null, active: true, optionValues: { o: 'b' } },
  ],
  seasonal: {
    campaign: 'christmas-2026', label: 'Christmas price',
    startsAt: '2026-12-15T00:00:00+01:00', endsAt: '2027-01-06T23:59:59+01:00',
    regularPrice: 2.62, regularVariantPrices: { v1: 2.62, v2: 3.68 },
    marginPct: 15, regularMarginPct: 25,
  },
});

test('phase: before / active / ended / none', () => {
  const s = product().seasonal;
  assert.equal(seasonal.phase(s, START - 1), 'before');
  assert.equal(seasonal.phase(s, START), 'active');
  assert.equal(seasonal.phase(s, END), 'active');
  assert.equal(seasonal.phase(s, END + 1), 'ended');
  assert.equal(seasonal.phase({ campaign: 'x' }, START), 'none'); // no end date: never applied
  assert.equal(seasonal.phase(undefined, START), 'none');
  assert.equal(seasonal.phase({ endsAt: 'not a date' }, START), 'none');
});

test('server price: campaign price while active, regular price after', () => {
  const p = product();
  assert.equal(effectivePrice(p, p.variants[1], START + 1000), 3.18);
  assert.equal(effectivePrice(p, p.variants[1], END + 1000), 3.68);
  assert.equal(effectivePrice(p, p.variants[0], END + 1000), 2.62);
});

test('server selection: NGN amount uses the regular price after the campaign', () => {
  const p = product();
  const settings = { exchangeRates: { NGN: 1000 } };
  const realNow = Date.now;
  try {
    Date.now = () => START + 60000;
    assert.equal(resolveProductSelection(p, 'v2', 'NGN', settings).price, 3180);
    Date.now = () => END + 60000;
    assert.equal(resolveProductSelection(p, 'v2', 'NGN', settings).price, 3680);
  } finally { Date.now = realNow; }
});

test('a missing regular price never invents a price', () => {
  const p = product(); delete p.seasonal.regularVariantPrices; delete p.seasonal.regularPrice;
  assert.equal(effectivePrice(p, p.variants[1], END + 1000), 3.18);
});

test('storefront copy: campaign flag while active, regular prices after, seasonal block removed', () => {
  const active = seasonal.applySeason(product(), START + 1000);
  assert.equal(active.seasonActive, true);
  assert.equal(active.seasonLabel, 'Christmas price');
  assert.equal(active.price, 2.26);
  const ended = seasonal.applySeason(product(), END + 1000);
  assert.equal(ended.price, 2.62);
  assert.deepEqual(ended.variants.map(v => v.price), [2.62, 3.68]);
  assert.equal(ended.seasonal, undefined);
  assert.equal(ended.seasonActive, undefined);
  assert.equal(product().variants[1].price, 3.18, 'the input is not mutated');
});

test('shopper copy keeps the campaign dates and regular prices but never the margins', () => {
  const pub = toPublicProduct(product());
  assert.ok(pub.seasonal);
  assert.equal(pub.seasonal.endsAt, '2027-01-06T23:59:59+01:00');
  assert.equal(pub.seasonal.regularVariantPrices.v2, 3.68);
  assert.equal(pub.seasonal.marginPct, undefined);
  assert.equal(pub.seasonal.regularMarginPct, undefined);
  assert.ok(!JSON.stringify(pub).includes('marginPct'));
});

test('a seasonal block without a valid end date is not published', () => {
  const p = product(); delete p.seasonal.endsAt;
  assert.equal(toPublicProduct(p).seasonal, undefined);
});
