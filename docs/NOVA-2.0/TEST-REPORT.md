# NOVA 2.0: Test report

## Automated suite (`npm test`)

| When | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|
| Baseline (`d0a42a1`) | 647 | 646 | 0 | 1 |
| Package 3 (admin hardening) | 698 | 697 | 0 | 1 |
| Package 4 (Christmas, SEO, brand) | 713 | 712 | 0 | 1 |
| Package 5 (brand rollout, photo hosting) | 719 | 718 | 0 | 1 |
| Package 6 (storage split, security #13 #17, rule allow-lists) | 746 | 745 | 0 | 1 |

The skipped test is the Firestore rules suite, which needs the emulator. In
package 6 it was run separately in the Firestore emulator
(`firebase emulators:exec --only firestore --config firebase.test.json` with
`RUN_FIRESTORE_RULE_TESTS=1`): **18 of 18 pass**. This includes the new test P
(field allow-lists) and the private storage pages in test L.

New in package 6:
- `test/catalog-shards.test.js` (14 tests). It covers:
  - the old single-document format still reads and writes;
  - a 1.8 MB catalogue saves across pages and reads back complete;
  - a smaller save retires unused pages;
  - one product too big to save is refused by name;
  - pages from different saves, or a missing page, are never joined;
  - a transactional edit on a later page keeps every other product;
  - the AI connector's add, edit, photo and delete helpers;
  - the public-copy publisher (no supplier cost leaks; no rewrite when nothing changed);
  - the REST reader used by the page generators;
  - a scan proving that no server, connector or browser file reads `catalog/products` directly any more.
- `test/m2-payout-account-hold.test.js` (7 tests, Paystack and email mocked, no real money). It covers:
  - a stale sign-in is refused before Paystack is called, and the account is unchanged;
  - a fresh change saves, sets the 48-hour hold, emails the creator, ignores a client-sent name, and the withdrawal is then refused;
  - adding the first account sends a notice, with no hold.
- `test/m2-mcp-human-only.test.js` (6 tests). It covers:
  - human-only deletes, and the owner switch;
  - money-related content keys;
  - everyday catalogue tools are unaffected;
  - public text is fenced, and a forged end marker is neutralised.
- `test/chatgpt-actions.test.js` now also checks that applicant text comes back flagged as untrusted.


New in package 5:
- `test/media-rehost.test.js` (6 tests, no network: Cloudinary is mocked). It covers:
  - the synchronous answer;
  - the asynchronous `pending` answer, served after a few tries;
  - a pending answer that never appears (falls back to the original);
  - an unsafe `public_id` (never turned into a URL);
  - re-importing an existing file;
  - an `http://` source (refused);
  - a mixed batch (order is kept).
- `scripts/e2e/storefront-signin-check.js` still passes with the brand layer: shopper sign-in works, the admin route redirects, and there are no page errors.
- Visual check on a Pixel 7 profile, light and dark: home, a product page with the sticky "Buy Now" bar, and product cards. No console errors.
- Contrast, computed:
  - prices: 5.93:1;
  - links on cream: 12.7:1;
  - muted text: 5.93:1;
  - ink on saffron buttons: 7.78:1;
  - dark-theme text: 17.0:1;
  - dark-theme saffron: 7.13:1.

New in package 4:
- `test/seasonal-pricing.test.js` (7 tests). Mutation-checked: removing the
  automatic price return fails 2 tests, and publishing the margin fails 1.
- `test/seo-pages.test.js` (8 tests). Mutation-checked: putting a digital
  product in the Merchant feed, or indexing the ended Christmas guide, fails 2
  tests.
- The pages were also generated from the live catalogue (Christmas drafts
  previewed as published). The visible text was searched for supplier names,
  costs, margins and carrier names: none were found.

The one skipped suite is the Firestore rules emulator suite. It runs in the
`firestore-user-authority` workflow with `RUN_FIRESTORE_RULE_TESTS=1`. The
rules were not changed in this package.

New test files:

- `test/admin-hardening.test.js` (36 tests). Covers:
  - the admin rule (verified email, password sign-in, freshness, UID pin, MFA);
  - the console endpoint (no token, forged token, non-admin, expired sign-in, verified admin, no caching, lock-out);
  - the session endpoint (marker, log, one alert per sign-in, stray marker removed);
  - the two-step switch;
  - the CJ endpoint gate;
  - the `get-product-fulfilment` gate;
  - the public-site allow-list and its refusal checks;
  - no admin identity or console in public files;
  - the service worker;
  - the gate behaviour;
  - the Pages workflow;
  - MCP redirect policy;
  - the 9 findings of the independent red-team review (lock-out order, uncounted empty requests, 503 on our faults, bounded logs, server-set session limit, console-open log, admin helpers out of public code, exact connector return addresses, the connector's live account re-check and sign-in age).
- `test/m2-input-safety.test.js` (7 tests). Covers:
  - inline-handler escaping, using real attack strings, decoded and run;
  - stored records cannot override their own id;
  - review normalisation;
  - the send-email policy;
  - lifecycle email rebuilding and limits, bank-account look-up auth and limits, and verified-email purchase matching.

- `test/m2-payment-integrity.test.js` (6 tests). Covers:
  - #16: the download link is repeated only to the buyer (account, verified email, or checkout email within 30 minutes);
  - #4: Paystack test-mode payments refused while live; unsupported currency refused;
  - #10: affiliate credit needs the verified buyer; same-email self-referral and malformed references ignored.

Changed tests:

- `test/public-view.test.js`: added #14 (paid variant links) and #15 (`_public` marker ignored, projection idempotent).

- `test/server-security.test.js`: other `*.onrender.com` sites are refused.
- `test/storefront-regressions.test.js` and `test/commerce-pricing-syntax.test.js` now read the console from `admin-console/`.
- `test/chatgpt-actions.test.js`: the admin Actions test uses the real connector identity check with a stand-in Firebase account.
- `test/checkout-shipping-picker.test.js`: the shared server helper is now `novaApiPost`.

Each new security test was checked to fail when its protection is removed (for example, removing the verified-email check fails 2 tests; re-adding the console to the offline cache fails 1; checking the address block before the token, dropping the connector's revocation check, or widening the ChatGPT return addresses each fail their test).

## Browser checks (Playwright, Chromium)

Firebase and the API are stubbed; nothing real is contacted. Run with
`node scripts/e2e/<file> .` from the repository root.

| Check | Result |
|---|---|
| `admin-gate-check.js`: the admin page is served from the allow-listed public folder | ✅ |
| Before sign-in: no console functions in memory, only `gate.js` and shared shop scripts loaded, no admin email in the page, no console download | ✅ |
| Before sign-in: none of the admin save/delete or supplier helpers exist; after sign-in all of them do | ✅ |
| Wrong password → "Incorrect email or password." | ✅ |
| Real shopper account → same message, signed out again, console never requested | ✅ |
| Admin → session check, one console download, full console with 26 menu items, tabs work | ✅ |
| Sign-out (as from another tab) → page reloads, console gone from memory | ✅ |
| `/admin-console/admin.js` on the public site → not served | ✅ |
| No page errors | ✅ |
| `admin-mfa-check.js`: Dashboard card shows "Off", setup shows the key, wrong code refused, right code turns it on | ✅ |
| With two-step on: code asked after the password, console not loaded before the code, wrong code retried, right code opens the console | ✅ |
| `storefront-signin-check.js`: shop home renders, shopper sign-in treated as shopper (not admin), `#admin` leads to the admin page, no page errors | ✅ |
| Package 6: all three checks above re-run with the storage-page code: no page errors | ✅ |
| Package 6: the built public site in Chromium, with the catalogue split over two storage pages, shows all 5 products from both pages, no page errors | ✅ |

## Not tested here (needs the owner's live setup)

- Real Firebase sign-in, the custom claim and TOTP against the live project (also on the AI-connector sign-in page).
- A real Paystack test-card payment against live and test modes.
- The real GitHub Pages "GitHub Actions" deployment. The workflow YAML is
  validated, and the build script runs here and produces 109 files.
- The Render deploy and the Brevo alert email.
- The DEPLOYMENT-GUIDE "Check" steps are the acceptance tests for these.
