# NOVA 2.0: Security fixes (Milestone 2, in progress)

Every fix listed here has an automated regression test, named in the last
column, unless the row says otherwise. Nothing has been deployed.

## A. Admin portal hardening (owner request, December 2026)

**Goal:** no admin-portal code reaches anyone's browser, or any download
tool, before a proper admin sign-in, and no admin function works without one.

| # | Problem found | Fix | Test |
|---|---|---|---|
| A1 | GitHub Pages ("deploy from branch" + `.nojekyll`) published **every repository file**: the 233 KB admin console, all server code (`api/`, `mcp/`), `firestore.rules`, reports, a data export. The repository being private does not stop this. | `scripts/build-public-site.js` builds the published folder from an **allow-list** and refuses to publish if console code, a private path or the admin email would be included. `.github/workflows/pages-deploy.yml` publishes it; the 15-minute product sync calls it. **The owner must switch Pages → Source → GitHub Actions** (DEPLOYMENT-GUIDE Step 2, **before** uploading). Until then, every run shows a warning. | `admin-hardening.test.js`: *allow-list publishes the sign-in box only*, *build refuses to publish console code or the admin identity*, *pages workflow…* |
| A2 | The admin console (`admin/admin.js`) was a public static file, and the service worker pre-downloaded it onto **every shopper's** phone. | Moved to `admin-console/admin.js` (never published). The public `admin/` page is a sign-in box only (`admin/gate.js`). The console is sent by `GET /api/admin-console` only to the verified admin, with `no-store`, and is run from memory. `sw.js` no longer caches it (cache version bumped, so old copies are deleted). | *admin console: refused without a sign-in…*, *verified admin receives the console, never cached*, *offline cache never stores the admin console*, browser check `scripts/e2e/admin-gate-check.js` |
| A3 | The admin email was written in public code (`js/firebase.js`), and the old sign-in compared it in the browser, so anyone could read who the admin is. | Removed from every public file. The server decides (`api/admin/guard.js`, `ADMIN_EMAILS` on Render) and marks the admin account with a `nova_admin` claim, which the browser reads to steer screens. | *public code holds no admin identity and no console* |
| A4 | The admin rule on the server ignored whether the email was verified (Firestore rules already required it). | `requireAdminAuth` (affiliate and creator), `admin-payment-mode` and the MCP admin sign-in now require a **verified** email. The console also requires a **password** sign-in that is **recent** (12 h by default). There are optional locks: `ADMIN_ALLOWED_UIDS` pins the admin account, and `ADMIN_REQUIRE_MFA=1` requires two-step sign-in. | *guard: only a verified admin…*, *every admin API now needs a VERIFIED admin email* |
| A5 | No record or alert of admin sign-ins; unlimited guessing against the console endpoint. | Each console sign-in is written to `adminAccessLog` (address stored as a hash). Each **new** sign-in emails the admin a security alert. Eight failures from one address lock it for 15 minutes, on top of per-address rate limits. Refusals all look the same. | *repeated failures… are locked out*, *marks the admin account, logs it and alerts once per sign-in* |
| A6 | The CJ supplier endpoints (`cj-auth`, `cj-products`, `cj-product`, `cj-stock`, `cj-shipping`, `cj-orders`, `cj-order`, `cj-tracking`) answered **anyone**: supplier searches, costs, and creating real supplier orders. `get-product-fulfilment` exposed supplier costs to anyone. | Over HTTP these now need the admin sign-in (`api/admin/http-gate.js`); the console sends it. `get-product-fulfilment` accepts the admin or `CRON_SECRET` (for Make.com). Server code that calls the same handlers directly (the MCP tools, the fulfilment dispatcher, payment verification) is unchanged. | *CJ endpoints: admin sign-in required over HTTP*, *get-product-fulfilment: admin or the automation secret only* |
| A7 | The API trusted browser requests from **any** `*.onrender.com` site (anyone can create one). | Only this service's own Render address, plus the shop and local development. | `server-security.test.js` (CORS) |
| A8 | The admin AI-connector sign-in (MCP OAuth) accepted any return address an app registered, including `javascript:` links. That made a convincing "connect your AI" phishing link possible, giving a stranger full admin tools. | Return addresses limited to Claude, ChatGPT, the admin's own computer, or exact addresses in `MCP_EXTRA_REDIRECT_URIS`. The sign-in page now names the app and where it returns to. Verified email and password sign-in are required. Refusals no longer echo the email. | *admin AI connector only sends codes back to…* |
| A9 | Admin protected by a password only. | Optional **two-step sign-in** with an authenticator app (TOTP): set up from the console's Dashboard, asked for at every sign-in, enforceable by the server (`ADMIN_REQUIRE_MFA=1`). There is a button to allow it for the Firebase project (verified admin only; it allows, never forces). | *two-step sign-in switch…*, browser check `scripts/e2e/admin-mfa-check.js` |
| A10 | Admin session never expired; a forgotten open tab stayed signed in. | 30-minute inactivity lock, 12-hour maximum, sign-out in any tab closes the console everywhere, page refuses to be shown inside another site's frame, and **Exit Admin** signs out before leaving. | *the sign-in gate downloads the console with the token, uncached, and locks itself*, browser check |

### A11–A19: independent red-team review of the admin hardening

An independent reviewer, working read-only, attacked the admin hardening and
reported 9 findings. All are fixed below, each with a test. Deliberately
breaking three of the fixes made their tests fail, as they should.

| # | Finding (severity) | Fix | Test |
|---|---|---|---|
| A11 | **High.** Uploading before the Pages switch would publish the protected console and all server code. | DEPLOYMENT-GUIDE reordered: switch Pages first (Step 2), then upload. Notes on the old file in web archives and on Vercel. | Documentation (owner step) |
| A12 | **High.** The admin AI connector was weaker than the console: no revocation check, no sign-in age, no account pin, no two-step, 90-day refresh; a password change did not end it. | Connector sign-in uses the console rule (`assessConsoleToken`) with revocation checking. Tokens carry the sign-in time and second-step flag. **Every connector request** re-checks the live Firebase account (`mcp/lib/adminIdentity.js`): same verified admin, not disabled, signed in after the last password change, at most `MCP_ADMIN_SIGNIN_DAYS` (14) ago, account pin, two-step when required. Refresh is refused past that age. Older tokens must reconnect once. | *review #2* tests (4) |
| A13 | **Medium.** The connector accepted any page on claude.ai, chatgpt.com and openai.com, and ignored the Custom GPT pin. | Exact Claude callbacks, real ChatGPT callback shapes with `CHATGPT_ALLOWED_GPT_IDS` honoured, listed addresses, or the admin's own computer. The consent page shows the full return address. | *review #3* |
| A14 | **Medium.** Anyone sharing the admin's address (mobile networks share them) could lock the admin out with 8 empty requests. A passing Google-key fetch failure signed the admin out as "wrong password". | The token is checked first, so the real admin always gets in. Requests with no sign-in are not counted. Faults on our side are a 503 "try again" and are not counted. | *review #4* (3 tests) |
| A15 | **Medium.** The connector sign-in page could not do two-step sign-in, so enabling it would cut off the connectors. Setting `ADMIN_REQUIRE_MFA` before enrolling locks the admin out. | Connector page handles the authenticator code. The guide says to enrol and sign in with the code first, and how to recover. | *review #2* (source check); guide Step 6 |
| A16 | **Low.** Admin save/delete helpers and supplier API helpers were still in public files. | Moved into the protected console; the shared checkout helper was renamed neutrally. Browser check confirms none exist before sign-in. | *review #6*; `admin-gate-check.js` |
| A17 | **Low.** The browser ignored the server's session limit; a tiny `ADMIN_SESSION_MAX_HOURS` refused the admin forever. | The server sends the expiry and the browser uses it. Values outside 1–72 hours fall back to 12. | *review #7* |
| A18 | **Low.** The failure list could grow without limit and the access log could be flooded. | At most 5,000 addresses are tracked; only the first few refusals per address are logged. | *review #8* |
| A19 | **Low.** Console openings by a returning admin left no trace; server faults on admin tools read as "sign in"; the publish workflow could silently skip. | Each console opening is logged once per sign-in. 500/503 errors are reported as such. The workflow fails loudly if it cannot read the Pages setting. | *review #9* (2), *pages workflow fails loudly* |

**Limits, stated plainly:** after the admin signs in, the console runs in the
admin's own browser and can be seen there. The shop's own public files
contain no admin screens and no admin identity. The protection of the data
itself is the server checks and the Firestore rules, which were already in
place and are now stricter.

## B. Earlier Milestone 2 fixes in this package

| # | Problem | Fix | Test |
|---|---|---|---|
| B1 | Text from products, reviews and users was placed inside `onclick="…"` handlers with unsafe escaping. A crafted name could run script in the admin's or a shopper's browser. | 122 handlers now use `jsArg()` (JSON plus HTML-escaped). IDs in attributes are escaped. Records can no longer override their own `id`. | `m2-input-safety.test.js` B1 (real attack strings decoded and run) |
| B2 | Cloud reviews were shown as stored (any rating, any fields). | `normalizeReview()` keeps known fields only: rating 1–5, size limits, safe date. | `m2-input-safety.test.js` B2 |
| B3 | `/api/send-email` let anyone send branded email with chosen text to any address. | Per-template policy: welcome and security emails go only to the signed-in caller; contact and newsletter emails have fixed content; admin mail always goes to the admin; the rest are refused. 3 emails per recipient per hour. | `m2-input-safety.test.js` B3 |
| B4 | Abandoned-cart emails used product names and links supplied by the browser. | Rebuilt on the server from the public catalogue. Unknown products are skipped. One email per address per 24 h. | `m2-input-safety.test.js` B4 |
| B5 | `/api/affiliate-resolve-account` answered anyone. That made it a free look-up of whose name is behind any account number, spending the store's Paystack quota (#12). | Needs a signed-in account and a 10-digit account number. 10 look-ups per account per hour, plus a per-address limit. The affiliate page sends the sign-in. | `m2-input-safety.test.js` #12 |
| B6 | Paid downloads and order tracking matched a guest purchase by email alone. An **unverified** account registered with a buyer's address could reach what they paid for (#8). | The email match now counts only for a verified email. The buying account itself always counts. | `m2-input-safety.test.js` #8 |
| B7 | Shopper-safe product copy: a **paid variant under a free product** published its paid link (#14). A full record carrying the `_public` marker skipped the clean-up entirely (#15). | A variant's link is open only if the product and the variant are both free. Every record is always projected, and projecting twice gives the same result. | `public-view.test.js` #14, #15 |

## C. Payment verification (M2)

| # | Problem | Fix | Test |
|---|---|---|---|
| B8 | A repeat call to `/api/verify-paystack` returned the paid download link to anyone who knew the payment reference (#16). | The link is repeated only to the buyer's sign-in (account or verified email), or to the checkout email within 30 minutes of paying (`api/payments/order-access.js`). Others get "confirmed" without the link; the shop then points to Order History. The shop now sends the sign-in with the call. | `m2-payment-integrity.test.js` #16 (3 tests) |
| B9 | In live mode the server also tried the **test** key, so a payment made with Paystack's free public test card could become a real order with real delivery (#4). A payment in an unexpected currency was only logged. | A test-mode transaction is accepted only while the shop is in test mode (or an old setup whose only key is a test key). An unsupported currency is refused and logged. | `m2-payment-integrity.test.js` #4 (2 tests) |
| B10 | Affiliate commission trusted the buyer uid sent in the request, so an affiliate could invent a "buyer" for their own purchases and get around the self-referral and once-per-buyer rules (#10). | Only the buyer's verified sign-in counts. The same email as the affiliate is blocked. Malformed references are ignored. | `m2-payment-integrity.test.js` #10 |

## D. Package 6

| # | Problem | Fix | Test |
|---|---|---|---|
| B11 | A creator's payout bank account could be changed without a recent sign-in, a notice or a hold, so a stolen session could redirect earnings (#13). | A sign-in from the last 10 minutes is required. Replacing an account pauses withdrawals for 48 hours. The creator is emailed on every add or change. An advisory name check is recorded for the admin (`api/creator/payout-guard.js`). | `m2-payout-account-hold.test.js` (7) |
| B12 | Anonymous contact messages reached the AI connector verbatim, and destructive or money-related tools were not human-only (#17). | Product and category deletes are human-only. Payment, price, rate, fee, commission and payout content keys are refused. Public-written results are fenced and labelled as untrusted data, also for ChatGPT Actions. | `m2-mcp-human-only.test.js` (6), `chatgpt-actions.test.js` |
| B13 | Public-write collections accepted any fields: for example a pre-"emailed" product-view event, another person's uid, or a 1 MB review. | Field allow-lists with type and size limits for `leads`, `newsletterSubs`, `reviews` and `productViewEvents`. | Rules test P (emulator) |
| B14 | The single catalogue document would hit Firestore's 1 MiB limit at about 120 products, making every save fail. Stock sync rewrote the whole list outside a transaction. | Storage pages with a shared save id, all-or-nothing writes, and transactional stock updates. Extra private pages are admin-only in the rules. | `catalog-shards.test.js` (14), rules test L |

## E. Still open

The low-severity items listed in MASTER-ROADMAP.md (shipping-quote limits, OTP
transaction, X-Forwarded-For limiters, affiliate click/sign-up abuse).
