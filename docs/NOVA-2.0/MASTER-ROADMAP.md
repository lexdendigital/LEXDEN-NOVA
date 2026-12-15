# NOVA 2.0: Master roadmap

Status key: ✅ done in this package (tested, not deployed) · 🟡 partly done ·
⏳ not started · 👤 needs the owner.

Order follows the NOVA 2.0 brief: security and financial integrity first,
redesign last.

## Phase 0 (earlier sessions)

| Task | Status |
|---|---|
| Hide supplier costs, supplier names and paid links from every public surface (`publicProducts` / `publicSettings` projection) | ✅ code. 👤 upload, then publish the Firestore rules |
| Fix sign-up/login crashes, services icons, rating contrast | ✅ |
| Brand directions A/B/C (plus the brief's "NOVA INDEX" idea) | 🟡 waiting for the owner's choice |

## Milestone 1: Baseline

| Task | Status |
|---|---|
| Baseline recorded (`BASELINE.md`), recovery tag `recovery-pre-nova2` | ✅ |

## Milestone 2: Security remediation

| Task | Status |
|---|---|
| **Admin portal hardening (owner request)**: console out of the public site, server-checked sign-in, no admin identity in public code, sign-in log and alerts, lock-out, idle/expiry locks, CJ endpoints admin-only, CORS fix, MCP redirect policy, two-step sign-in | ✅ code. 👤 DEPLOYMENT-GUIDE steps 1–7 |
| Independent red-team review of the admin hardening: 9 findings (2 high, 3 medium, 4 low) | ✅ all fixed with tests |
| Inline-handler escaping (122 handlers), record ids, review normalisation | ✅ |
| `/api/send-email` policy (no open relay) | ✅ |
| Lifecycle emails rebuilt from the catalogue, 1/address/day | ✅ |
| Paystack test/live mode check, currency rejection (#4) | ✅ |
| Entitlements require a verified email (#8) | ✅ |
| Affiliate attribution from the verified sign-in, not the request body (#10) | ✅ |
| `affiliate-resolve-account` auth and rate limit (#12) | ✅ |
| Payout-account change: re-auth, notice, hold (#13) | ✅ package 6 |
| Projection gaps: paid variant under free parent, `_public` input (#14/#15) | ✅ |
| Existing-order delivery link replay needs buyer ownership (#16) | ✅ |
| MCP human-only tools (#17): deletes, money settings, untrusted-content fencing | ✅ package 6 |
| Firestore rules field allow-lists (leads, newsletter, reviews, product views) | ✅ code, emulator-tested. 👤 publish rules |
| Low: shipping-quote limits, OTP transaction, X-Forwarded-For limiters, affiliate click/sign-up abuse | ⏳ |

## Milestones 3–5

| Milestone | Scope | Status |
|---|---|---|
| M3 Payment integrity | record every paid exit (D1), first-party refunds and affiliate reversal (D6), reconciliation | ⏳ |
| M4 Fulfilment reliability | `storeFulfillmentJobs` sweep (D2), jobs actually running (D12), automation register | ⏳ |
| M5 Catalogue integrity | one pricing/"free" module (D5), transactional catalogue writes (D3: storage pages and transactional stock sync done in package 6; admin-portal whole-list save remains), error wrapping and persistent diagnostics (D7) | ⏳ |
| M6–M9 | product strategy, brand system, storefront rebuild, documentation set | ⏳ |

## Owner actions waiting (👤)

1. DEPLOYMENT-GUIDE.md steps 1–6 (Render settings, upload, delete `admin/admin.js` and `lexden-nova-data.json`, switch Pages to GitHub Actions, sign in, two-step sign-in).
2. Phase 0: publish the Firestore rules after the upload.
3. Rotate the Classroom invite link. Remove `PAYSTACK_SECRET_KEY_TEST` from Render if it is set. Set `CRON_SECRET`.
4. Delist products that cannot ship to Nigeria.
5. Choose a brand direction.

## Next action (developer)

Continue Milestone 2 from the ⏳ list, top to bottom, each with a regression test.
