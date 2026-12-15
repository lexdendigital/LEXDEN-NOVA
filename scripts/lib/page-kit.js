'use strict';

// Shared pieces for every generated, crawlable page (product pages, collections,
// gift guides, Merchant Center feed). One place for the site address, the brand
// look and the naira price, so the pages agree with each other and with checkout.
//
// Moving to a custom domain later: set NOVA_SITE_BASE in the workflow (for
// example https://www.example.ng) and every canonical URL, sitemap entry and
// feed link follows. Page-to-page links are relative, so they need no change.

const DEFAULT_BASE = 'https://lexdendigital.github.io/LEXDEN-NOVA';

function siteBase() {
  const raw = String(process.env.NOVA_SITE_BASE || '').trim().replace(/\/+$/, '');
  if (/^https:\/\/[A-Za-z0-9.-]+(?:\/[A-Za-z0-9._~\/-]*)?$/.test(raw)) return raw;
  return DEFAULT_BASE;
}

const SITE_BASE = siteBase();
const APP_NAME = 'LEXDEN NOVA';
const TZ = 'Africa/Lagos';

// Brand tokens: "Ink & Saffron" (see BRAND-SYSTEM.md). Solid colours only.
const BRAND = {
  ink: '#0F1B3D', ink2: '#1B2B5C', saffron: '#E8A317', saffronDark: '#B97E0B',
  cream: '#FBF7EE', paper: '#FFFFFF', text: '#16203B', muted: '#5B6479',
  line: '#E4E0D3', ok: '#12805C', festive: '#B3122B',
};

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function up(depth) { return depth ? '../'.repeat(depth) : './'; }

function positive(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Same rounding as checkout (api/product-variants.js): Math.round(usd * rate).
function toNgn(usd, rate) {
  const u = positive(usd); const r = positive(rate);
  return u === null || r === null ? null : Math.round(u * r);
}

function formatNgn(amount) {
  return amount === null ? '' : '₦' + Number(amount).toLocaleString('en-NG');
}

// Naira when the live rate is known; dollars otherwise (never a guessed rate).
function priceText(usd, rate) {
  const ngn = toNgn(usd, rate);
  if (ngn !== null) return formatNgn(ngn);
  const u = positive(usd);
  return u === null ? '' : '$' + u.toFixed(2);
}

function lagosDate(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return new Date(t).toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric', timeZone: TZ });
}

// The live naira rate the storefront and checkout use (catalog/publicSettings).
async function fetchNgnRate(firestoreDocs, firestoreValue) {
  try {
    let response = await fetch(firestoreDocs + 'publicSettings');
    if (response.status === 404 || response.status === 403) response = await fetch(firestoreDocs + 'settings');
    if (!response.ok) return null;
    const doc = await response.json();
    const fields = doc && doc.fields ? doc.fields : {};
    const content = fields.content ? firestoreValue(fields.content) : null;
    const rates = (content && content.exchangeRates) || (fields.exchangeRates ? firestoreValue(fields.exchangeRates) : null);
    return positive(rates && rates.NGN);
  } catch (_) {
    return null;
  }
}

// The brand mark, inline so pages need no extra request: an ink square, a white
// N and a saffron diagonal (the route from order to doorstep).
function markSvg(size, onDark) {
  const s = size || 28;
  return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 64 64" aria-hidden="true" focusable="false">'
    + '<rect width="64" height="64" rx="14" fill="' + BRAND.ink + '"' + (onDark ? ' stroke="#fff" stroke-opacity=".35" stroke-width="3"' : '') + '/>'
    + '<path d="M18 48V16h7l14 22V16h7v32h-7L25 26v22z" fill="#fff"/>'
    + '<path d="M25 16h-7l21 32h7z" fill="' + BRAND.saffron + '"/></svg>';
}

const STYLE = [
  ':root{--ink:' + BRAND.ink + ';--ink2:' + BRAND.ink2 + ';--saffron:' + BRAND.saffron + ';--cream:' + BRAND.cream + ';--text:' + BRAND.text + ';--muted:' + BRAND.muted + ';--line:' + BRAND.line + ';--ok:' + BRAND.ok + ';--festive:' + BRAND.festive + '}',
  '*{box-sizing:border-box}body{margin:0;background:var(--cream);color:var(--text);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}',
  'a{color:var(--ink2)}a:focus-visible,.btn:focus-visible,.cta:focus-visible{outline:3px solid var(--saffron);outline-offset:2px}',
  '.top{background:var(--ink);color:#fff}.top .in{max-width:960px;margin:0 auto;padding:10px 16px;display:flex;flex-wrap:wrap;align-items:center;gap:6px 16px}',
  '.logo{display:flex;align-items:center;gap:8px;color:#fff;text-decoration:none;font-weight:800;letter-spacing:.04em}.logo b{color:var(--saffron)}',
  '.top nav a{color:#fff;opacity:.9;text-decoration:none;font-size:.95rem;padding:8px 0;display:inline-block;margin-right:14px}.top nav a:hover{opacity:1;text-decoration:underline}',
  'main{max-width:960px;margin:0 auto;padding:20px 16px 40px}h1{font-size:1.6rem;line-height:1.25;margin:.4em 0;color:var(--ink)}h2{font-size:1.2rem;color:var(--ink);margin-top:1.6em}',
  '.crumbs{font-size:.88rem;color:var(--muted)}.crumbs a{color:var(--muted)}',
  'img{max-width:100%;height:auto;border-radius:12px;background:#fff}',
  '.meta{color:var(--muted);font-size:.9rem}ul{padding-left:20px}li{margin:6px 0}.grid li,.facts li{margin:0}',
  '.price{font-size:1.7rem;font-weight:800;color:var(--ink);margin:.3em 0}.was{color:var(--muted);text-decoration:line-through;font-size:1rem;margin-left:8px;font-weight:400}',
  '.tag{display:inline-block;background:var(--festive);color:#fff;font-weight:700;font-size:.8rem;padding:3px 10px;border-radius:999px;vertical-align:middle}',
  '.btn,.cta{display:inline-block;min-height:48px;padding:13px 24px;border-radius:10px;font-weight:800;text-decoration:none;background:var(--saffron);color:var(--ink);border:2px solid var(--saffron)}.btn.alt{background:transparent;color:var(--ink);border-color:var(--ink)}',
  '.facts{list-style:none;padding:14px 16px;margin:16px 0;background:#fff;border:1px solid var(--line);border-radius:12px}.facts li{padding:6px 0;border-bottom:1px solid var(--line)}.facts li:last-child{border:0}.facts b{color:var(--ink)}',
  'table{border-collapse:collapse;width:100%;background:#fff;border:1px solid var(--line);border-radius:12px}th,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--line);vertical-align:top}',
  '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:14px;padding:0;list-style:none}.card{background:#fff;border:1px solid var(--line);border-radius:12px;overflow:hidden}.card a{display:block;color:var(--text);text-decoration:none;padding-bottom:10px}.card img{border-radius:0;aspect-ratio:1/1;object-fit:cover;width:100%}.card span{display:block;padding:4px 10px 0;font-size:.92rem}.card strong{display:block;padding:2px 10px 0;color:var(--ink)}',
  'details{background:#fff;border:1px solid var(--line);border-radius:10px;padding:10px 14px;margin:8px 0}summary{font-weight:700;cursor:pointer;color:var(--ink)}',
  '.note{background:#fff;border-left:4px solid var(--saffron);padding:10px 14px;border-radius:6px}',
  'footer{background:var(--ink);color:#fff;font-size:.9rem}footer .in{max-width:960px;margin:0 auto;padding:20px 16px}footer a{color:#fff;margin-right:14px}',
  '@media (min-width:720px){h1{font-size:2rem}.two{display:grid;grid-template-columns:1fr 1fr;gap:28px;align-items:start}}',
].join('');

function header(depth) {
  const u = up(depth);
  return [
    '  <header class="top"><div class="in">',
    '    <a class="logo" href="' + u + 'index.html">' + markSvg(32, true) + '<span>LEXDEN <b>NOVA</b></span></a>',
    '    <nav aria-label="Site"><a href="' + u + 'product/">All products</a><a href="' + u + 'gifts/">Gifts</a><a href="' + u + 'collections/">Collections</a><a href="' + u + 'feed/">Guides</a></nav>',
    '  </div></header>',
  ].join('\n');
}

function footer(depth) {
  const u = up(depth);
  return [
    '  <footer><div class="in">',
    '    <p>Pay securely by card, bank transfer or USSD with Paystack. Delivery cost and time are shown before you pay.</p>',
    '    <p><a href="' + u + 'legal/refunds.html">Returns and refunds</a><a href="' + u + 'legal/terms.html">Terms</a><a href="' + u + 'legal/privacy.html">Privacy</a><a href="' + u + 'affiliate-program/">Earn as an affiliate</a></p>',
    '  </div></footer>',
  ].join('\n');
}

function breadcrumbLd(items) {
  return {
    '@context': 'https://schema.org', '@type': 'BreadcrumbList',
    itemListElement: items.map(function (item, i) { return { '@type': 'ListItem', position: i + 1, name: item.name, item: item.url }; }),
  };
}

function ldScript(data) {
  return '  <script type="application/ld+json">' + JSON.stringify(data).replace(/</g, '\\u003c') + '</script>';
}

module.exports = {
  DEFAULT_BASE, SITE_BASE, APP_NAME, BRAND, STYLE, TZ,
  esc, up, positive, toNgn, formatNgn, priceText, lagosDate, fetchNgnRate,
  markSvg, header, footer, breadcrumbLd, ldScript,
};
