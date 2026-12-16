# NOVA 2.0: Changelog

## Unreleased: admin sign-in fix (package 6.1, 16 Dec 2026)

### Fixed
- **Admin sign-in box emptied itself while signing in.** After the password was accepted, the page's background refresh redrew the sign-in box. The email and password disappeared, and any error was written into the old, hidden box, so the admin saw nothing. The box now stays as it is until the sign-in finishes (`admin/gate.js`).
- **Clear messages when the server cannot be reached.** A dropped connection is retried once. A timeout and a blocked connection now get different messages that say what to do. A server-side fault (503) shows the server's own message instead of "Incorrect email or password".
- **No more silent 90-second waits on the server side.** Each call the server makes to Google (sign-in check, account lookup, admin marker, Firestore records) now has a 20-second limit. If a call stalls, the admin gets "try again" at once and the server log names the step that stalled (`api/admin-console.js`).

### Added
- Server log lines `[admin-console] session granted` and `[admin-console] console sent to the admin`. Only the verified admin produces them, so they cannot flood the log. Together with the existing refusal lines, every admin sign-in attempt that reaches the server now leaves a trace.
- 3 tests in `test/admin-hardening.test.js`.

## Unreleased: storage split and security (package 6)

### Added
- **Product storage pages** (`js/catalog-shards.js`, `api/core/catalog-store.js`).
  - Firestore limits one document to 1 MiB. The whole catalogue lived in one document (about 520 KB with 63 products), so roughly 60 more products would have made every save fail.
  - The product list now spreads across storage pages automatically: `catalog/products`, then `catalog/products__1`, `catalog/products__2`, and so on. The shopper copy `catalog/publicProducts` works the same way.
  - Pages are filled to about 600 KB, so the shop can hold several thousand products.
  - While the list fits on one page, the format is exactly the old one.
  - Pages from one save carry the same save id. A reader that sees pages from two different saves retries; if it still cannot get a complete list it stops with an error. It never uses a partial list, because saving a partial list would delete products.
  - Every reader and writer now goes through the store: checkout pricing, delivery links, shipping quotes, CJ stock and webhooks, the AI connector, the public-copy publisher, the share-page generator, the storefront and the admin portal.
  - The admin portal saves all pages in one batch: either every page saves or none does.
- **Payout-account protection for creators (security #13)** (`api/creator/payout-guard.js`).
  - Changing the payout bank account needs a sign-in from the last 10 minutes.
  - Replacing an existing account pauses withdrawals for 48 hours.
  - The creator gets an email (security-alert template) whenever an account is added or changed.
  - The saved account records whether the bank's account name matches the creator's name. This is advisory, for the admin who approves withdrawals; it never blocks.
  - The creator AI connection cannot change the account (it has no sign-in time).
  - The creator money screen explains the rule and shows when withdrawals open again.
- **AI connector protection (security #17)** (`mcp/lib/risk.js`).
  - Deleting a product or a category is human-only. The connector refuses it unless the owner turns on `MCP_HIGH_RISK_TOOLS=ENABLED`.
  - Content keys about payments, prices, currency rates, fees, commissions or payouts are refused through the connector. Hero text, links, branding and other content still work.
  - Results that contain text typed by the public (contact messages, reviews, newsletter sign-ups, user names, creator applications, listings, disputes, affiliates, the SLA queue) are fenced and labelled as data, so hidden instructions in them are not followed. A forged end marker is neutralised. ChatGPT Actions get the same warning as a separate field.
- **Database rule allow-lists** (`firestore.rules`).
  - Contact messages, newsletter sign-ups, reviews and product-view events now accept only the fields the shop sends, with size limits.
  - Reviews: rating 1 to 5, text up to 2,000 characters, the review id must match, and there are still no client-set "verified purchase" flags.
  - Newsletter: consent must be true, and an account id, when present, must be the caller's own.
  - Product views: a new event can never be marked as already emailed or at a later stage, and the account id must be the caller's own.
  - Storage pages of the private catalogue (`products__N`) are as private as `catalog/products`.
- Tests:
  - `test/catalog-shards.test.js`: 14 tests;
  - `test/m2-payout-account-hold.test.js`: 7 tests;
  - `test/m2-mcp-human-only.test.js`: 6 tests;
  - rule test P (emulator) and two more storage-page cases in rule test L.

### Changed
- The CJ stock sync and the CJ stock webhook now update the catalogue in one transaction. A stock update can no longer overwrite a product edit saved at the same moment.
- The offline cache is bumped to `nova-shell-v9` and now includes `js/catalog-shards.js`.
- The three browser checks' Firebase stand-in now includes `writeBatch`, which the real Firebase library has.

## Unreleased: brand rollout and photo hosting (package 5)

### Added
- **Storefront brand layer** (`css/nova-brand.css`, loaded after `css/app.css`):
  - re-maps the app's colour variables to "Ink & Saffron", for both the light (default) and dark themes;
  - turns off the old aurora gradients, glows, pulsing logo, button sheen and floating particles;
  - switches to system fonts. The Google Fonts download is removed, which helps on slow connections.
  - It changes paint only, not markup or JavaScript, so checkout works as before. Removing the one `<link>` rolls it back.
- **New app icons** (`icon-192.png`, `icon-512.png`, `icon-maskable-512.png`), exported from `assets/brand/`.
  - The favicon is now `assets/brand/nova-mark.svg`.
- `test/media-rehost.test.js` (6 tests).

### Changed
- `manifest.json` and `<meta name="theme-color">` now use ink `#0F1B3D`, with a cream background.
- The built-in default logo (`js/data.js`) is now the new mark.
- The offline cache is bumped to `nova-shell-v8` and now includes the brand layer.
- **Usability fixes found while checking the new look on a phone:**
  - On product cards, the discount label (for example "-40%") no longer hides under the product-type label.
  - On product pages, the round assistant button and the back-to-top button no longer cover "Buy Now".
  - The back-to-top button is now a full 44px tap target.
  - Prices and star ratings on light backgrounds use dark saffron (5.9:1 contrast) instead of bright yellow.
- **`mcp/lib/mediaRehost.js`:** imported supplier photos really move to Cloudinary now.
  - Previously, the account's asynchronous `pending` answer was treated as a failure, so the supplier's link was kept without any warning.
  - Now each image is sent with a stable name (a hash of the source URL, so re-imports reuse the file), the Cloudinary URL is built from it, and the URL is checked before use.
  - The supplier link is kept only if the picture never appears.
- The page no longer preconnects to the supplier's image server.

### Live catalogue (done through the admin connector, no code)
- The photos of all 30 Christmas drafts now come only from Cloudinary.
  - 21 drafts had their photos moved; p36 had 4 leftover supplier links removed.
  - Prices, notes and status were not touched. All drafts are still drafts.

## Unreleased: Christmas 2026, SEO pages and brand (package 4)

### Added
- **Seasonal prices that end on their own** (`js/seasonal.js`).
  - A product can carry a `seasonal` block: campaign, label, start, end, and regular prices.
  - Checkout (`api/product-variants.js`), the storefront and the generated pages all charge the regular price again once `endsAt` passes, even if nobody edits the product.
  - The private margin is never published.
- **Christmas look**, on from 1 December 2026 to 6 January 2027 (Lagos time), then off by itself:
  - a red bar linking to the gift guide;
  - a "Christmas price" badge on product cards and product pages, with the end date.
  - There is no fake struck-through price (`css/christmas.css`).
- **SEO landing pages** (`scripts/generate-seo-pages.js`, run every 15 minutes by the sync workflow):
  - `collections/` and one page per category, with ItemList and BreadcrumbList data;
  - `gifts/`: gift ideas by naira budget, plus instant digital gifts;
  - `gifts/christmas-gift-guide/`: honest delivery dates calculated from each product's estimate. After 6 January it becomes a noindex pointer to `gifts/`;
  - `merchant/google-products.xml`: a Google Merchant Center feed for free listings. Physical, published, in-stock products only, priced in naira.
- **Shared page kit** (`scripts/lib/page-kit.js`): one look, naira prices with checkout's rounding, header and trust footer.
  - `NOVA_SITE_BASE` moves every canonical URL to a custom domain later with one setting.
- **Brand system "Ink & Saffron"**:
  - `docs/NOVA-2.0/BRAND-SYSTEM.md`;
  - `css/brand-tokens.css`;
  - `assets/brand/` (mark, wordmark, app icon).
  - Used on the generated pages only, until the owner approves the app-wide rollout.

### Changed
- **Product pages** (`product/pN/`):
  - naira price and an NGN Offer in structured data (USD only when the live rate is unknown);
  - `priceValidUntil` during a season, item condition, a key-facts box (price, delivery, delivery fee, returns, payment, seller), options with prices, questions and answers, and breadcrumbs;
  - the store name is never repeated in the title.
- The product index, feed and affiliate pages use the new look. The product index shows naira.
- `catalog.json` adds `priceNGN` and `seasonalPriceUntil`. `llms.txt` starts with key facts and lists naira prices.
- The storefront boot screen links to Collections and Gift ideas (crawlable links).
- `build-public-site.js` publishes `collections/`, `gifts/` and `merchant/`. The sync workflow generates and commits them.
- Service worker cache is now `nova-shell-v7`.

### Live shop (done through the admin connector, all drafts, nothing published)
- 29 Christmas gift drafts were imported and priced at the approved 15% Christmas margin. The regular 25% price is stored for after 6 January.
  - Every draft passes the rule "delivery fee ≤ item price".
- p34 (Christmas lights) fails that rule and is back to draft.
- Raw supplier data was stripped from the older drafts p21, p22, p23, p29, p31, p32 and p33.
- Seven duplicate product numbers were fixed: the second item of each pair moved to p57–p63.

## Unreleased: admin portal hardening and Milestone 2 (part 1)

### Security
- The admin console is no longer a public file. `admin/` publishes a sign-in box only; the console (`admin-console/admin.js`) is sent by the server to the verified admin only (`/api/admin-session`, `/api/admin-console`).
- The admin email is removed from all public code. Admin detection uses a server-set `nova_admin` claim.
- Admin sign-ins are logged (`adminAccessLog`) and each new one emails an alert. Eight failures from one address lock it for 15 minutes.
- The console locks after 30 minutes idle and after 12 hours, closes in every tab on sign-out, and cannot be framed.
- Optional two-step sign-in (authenticator app), with a server switch `ADMIN_REQUIRE_MFA=1` and a UID pin `ADMIN_ALLOWED_UIDS`.
- Every admin API requires a verified email.
- CJ supplier endpoints are admin-only over HTTP. `get-product-fulfilment` accepts the admin or `CRON_SECRET`.
- CORS no longer trusts every `*.onrender.com` site.
- The admin MCP OAuth only returns codes to Claude, ChatGPT, loopback or listed addresses, and shows a consent line.
- GitHub Pages publishing switches to an allow-list workflow that refuses to publish private files (owner must switch the Pages source).
- The service worker no longer caches the admin console. Cache version is now `nova-shell-v6`.
- Inline-handler escaping (`jsArg`), review normalisation, send-email policy, and lifecycle email rebuilding (from the earlier part of Milestone 2).
- Red-team review fixes: the admin always gets past an address lock-out; empty requests and server faults are not counted; bounded failure tracking and logging; server-set session expiry; console openings logged; admin helpers moved out of public files.
- Admin AI connector: same rules as the console, re-checked against the live Firebase account on every request (password change ends it; 14-day sign-in limit; two-step supported and enforceable); exact return addresses only, with the full address shown.
- Payments: repeat confirmations repeat the download link only to the buyer; test-mode payments refused while live; unsupported currencies refused; affiliate credit only for a verified buyer.

### Added
- `scripts/build-public-site.js`, `.github/workflows/pages-deploy.yml`.
- `api/admin/guard.js`, `api/admin/http-gate.js`, `api/admin-console.js`, `mcp/lib/redirectPolicy.js`, `mcp/lib/adminIdentity.js`, `api/payments/order-access.js`.
- `admin/gate.js`.
- Browser checks in `scripts/e2e/`.
- Docs in `docs/NOVA-2.0/`.

### Changed
- The product-sync workflow publishes through the new Pages workflow.
- "Exit Admin" signs out before leaving the page.
- AI connectors must be reconnected once after this update.
- The publish workflow fails (red) instead of silently skipping when it cannot read the Pages setting.
