# LEXDEN NOVA 2.0: Deployment guide (for Destiny)

This guide is written for the owner, step by step. Nothing in this package
has been uploaded, deployed or switched on for you. Every step below is yours
to do, in this order. Each step says how to check that it worked.

If anything looks wrong at any point, stop and use **ROLLBACK-GUIDE.md**.

---

## Why the order matters

Two separate places serve your site:

| Place | What it serves | How it updates |
|---|---|---|
| **GitHub Pages** (`lexdendigital.github.io/LEXDEN-NOVA`) | the shop pages people see | when files change on GitHub |
| **Render** (`lexden-nova.onrender.com`) | the server (payments, emails, admin checks) | when Render redeploys from GitHub |

**The GitHub Pages switch (Step 2) must happen BEFORE you upload (Step 3).**
Right now Pages publishes every file in the repository, private or not. If you
upload first, the protected console (`admin-console/admin.js`) and all server
code would be public for as long as the old setting stays. Switched first, they
are never published.

Then the server settings, the upload, and Render.

---

## Step 1: Render settings (5 minutes)

Render dashboard → your **lexden-nova** service → **Environment** → *Add
Environment Variable*. Add or check these, then press **Save changes**.

| Name | Value | Needed? |
|---|---|---|
| `ADMIN_EMAILS` | your admin email address (the one you sign in with) | Recommended. Without it the server uses the address already written in the code. |
| `ADMIN_ALLOWED_UIDS` | your admin **User UID** (Firebase console → Authentication → Users → click your admin row → copy *User UID*) | Recommended. Even an account later created with the same email would be refused. |
| `ADMIN_SESSION_MAX_HOURS` | `12` | Optional, 1 to 72. After this many hours the admin must sign in again. |
| `MCP_ADMIN_SIGNIN_DAYS` | `14` | Optional, 1 to 90. How long an AI connector (Claude/ChatGPT) stays connected before asking you to sign in again. |
| `CHATGPT_ALLOWED_GPT_IDS` | your own Custom GPT id(s), e.g. `g-abc123` | Only if you use a Custom GPT. Refuses everyone else's GPT. |
| `CRON_SECRET` | a long random password (at least 16 characters, e.g. from a password manager) | Recommended if not already set. |
| `BREVO_TPL_SECURITY` | (already set if "new sign-in" emails work) | Needed for the admin sign-in alert email. |

Do **not** set `ADMIN_REQUIRE_MFA` yet. That comes in Step 6, after you have
set up your authenticator app **and signed in with it once**. Setting it
earlier locks you out of the console, and the only way back is to remove the
setting on Render again.

**If you use Make.com** to read `/api/get-product-fulfilment`: that address now
needs a key. In the Make HTTP module add a header `x-cron-secret` with the
same value as `CRON_SECRET`.

---

## Step 2: Switch GitHub Pages to "GitHub Actions" (before any upload)

1. GitHub → your **LEXDEN-NOVA** repository → **Settings** → **Pages**.
2. Under **Build and deployment** → **Source**, choose **GitHub Actions**
   (instead of *Deploy from a branch*).

That is all for now. Do Step 3 straight after it: until the upload in Step 3
runs the new publishing workflow, the shop either keeps showing the last
published copy or is briefly unavailable, so keep the gap to a few minutes.

---

## Step 3: Upload the new files to GitHub

Upload the contents of this package to the `main` branch as you normally do.

Then **delete these files on GitHub** (uploading never deletes old files, and
these must go):

1. `admin/admin.js`. The admin console now lives in `admin-console/admin.js`,
   which is only handed out by the server after you sign in.
2. `lexden-nova-data.json`. This is an old data export (products, settings,
   suppliers). Nothing in the site uses it. Keep a copy on your computer if you
   like, but remove it from GitHub.

To delete a file on GitHub: open the file → the **…** menu (top right of the
file) → **Delete file** → *Commit changes*.

The upload starts **Actions → Publish website (public files only)** by itself.
Wait for a green tick (about 1–2 minutes). If it did not start: Actions →
*Publish website (public files only)* → **Run workflow**.

- A red cross titled *Could not read the GitHub Pages setting* means the site
  was **not** published: run the workflow again.
- A yellow warning *The whole repository is on the public web* means Step 2
  was not saved: do Step 2 now, then run the workflow again.

**Check:** each of these should show GitHub's *404 / File not found* page:

- `https://lexdendigital.github.io/LEXDEN-NOVA/admin/admin.js`
- `https://lexdendigital.github.io/LEXDEN-NOVA/admin-console/admin.js`
- `https://lexdendigital.github.io/LEXDEN-NOVA/api/send-email.js`
- `https://lexdendigital.github.io/LEXDEN-NOVA/firestore.rules`
- `https://lexdendigital.github.io/LEXDEN-NOVA/server.js`
- `https://lexdendigital.github.io/LEXDEN-NOVA/lexden-nova-data.json`

And these should still work normally:

- `https://lexdendigital.github.io/LEXDEN-NOVA/` (the shop)
- `https://lexdendigital.github.io/LEXDEN-NOVA/product/` (product pages)
- `https://lexdendigital.github.io/LEXDEN-NOVA/admin/` (the admin sign-in box)

From now on, every upload and the automatic 15-minute product sync publish
through this workflow. It copies only the shop files and **refuses to publish**
if any admin console code, server file or admin email would be included.

**Also check:** if this repository is still connected to a **Vercel** project
(there is a `vercel.json` file), Vercel would publish every file too. If you no
longer use Vercel, disconnect the project there (Vercel → project → Settings →
*Delete project*, or Git → *Disconnect*).

**Be realistic about the past:** the old `admin/admin.js` was public for a long
time and may exist in web archives. It held no passwords or keys (we checked),
but assume its screens are known. The protection that matters is the server
check, which is new.

---

## Step 4: Let Render deploy the new server

If Render deploys automatically, it starts by itself after Step 3. If not:
Render → lexden-nova → **Manual Deploy** → *Deploy latest commit*.

**Check:** open `https://lexden-nova.onrender.com/health`. It should show
`{"ok":true,...}`. It may take a minute if the server was asleep.

---

## Step 5: Sign in to the admin console

1. Open `https://lexdendigital.github.io/LEXDEN-NOVA/admin/`.
2. You will see only a sign-in box. Sign in with your admin email and password.
3. The first time, it can take up to a minute ("Waking the secure server…")
   if Render was asleep.
4. The console opens as before.

Within a minute you should receive a **"Admin console sign-in"** security
email. You get one every time someone signs in to the admin console. **If you
ever receive one you did not cause, change your admin password immediately**
(Firebase console → Authentication → Users → your admin → *Reset password*)
and tell us.

What else changed:

- The console locks itself after **30 minutes without activity**, and after
  **12 hours** in any case. Just sign in again.
- **Exit Admin** fully signs you out and removes the console from the browser.
- Signing out in one tab closes the console in every tab.
- A wrong password and "this is not the admin account" now show the same
  message, *Incorrect email or password*, so nobody can learn which accounts
  exist.

---

## Step 6: Turn on two-step sign-in (strongly recommended)

With two-step sign-in, a stolen password alone can no longer open the admin
console: the 6-digit code from your phone is needed too.

1. Install **Google Authenticator** or **Microsoft Authenticator** on your phone.
2. Sign in to the admin console. On the **Dashboard** you will see a card
   **🔐 Two-step sign-in: Off**. Press **Set up an authenticator app**.
3. If it says the project is not switched on yet, press **Switch on
   authenticator sign-in for the project**. If that says Firebase must be
   upgraded first:
   - Firebase console → **Authentication** → **Settings** → upgrade to
     *Firebase Authentication with Identity Platform*.
   - Google may ask you to attach a billing account (the "Blaze" plan). At
     your size, normal sign-in usage stays inside the free allowance, but read
     Google's price page before you agree. This is your decision; nothing
     here does it for you.
   - Then press the button again.
4. On your phone, tap **add to my authenticator app**. On a computer, open the
   authenticator app → *Add* → *Enter a setup key* and type the key shown.
5. Type the 6-digit code from the app and press **Turn on**. The card shows
   **On**.
6. Choose **Exit Admin**, then sign in again. After your password it asks for
   the 6-digit code. Check this works **before** the next point.
7. Render → Environment → add `ADMIN_REQUIRE_MFA` = `1` → Save. From now on
   the server refuses any admin sign-in, and any AI connector, without the code.
   If you are ever locked out, remove `ADMIN_REQUIRE_MFA` on Render, sign in,
   fix the authenticator, and add it back.

Keep the setup key somewhere safe and offline (written down). If you lose
your phone, you need it to add the authenticator again.

---

## Step 7: AI connector (only if you use Claude/ChatGPT with the admin tools)

After this update, **reconnect the connector once** (Claude: Settings →
Connectors → LEXDEN NOVA → reconnect; ChatGPT: the same in its settings).
Connections made before the update are refused on purpose.

What changed:

- It only sends sign-in codes back to Claude's own address, real ChatGPT
  addresses, apps on your own computer, or exact addresses you list in
  `MCP_EXTRA_REDIRECT_URIS` on Render. If you use a Custom GPT, set
  `CHATGPT_ALLOWED_GPT_IDS` (Step 1) so only your GPT can connect.
- Its sign-in page names the app and shows the full address the approval goes
  to. **Only approve it when you started the connection yourself.**
- It follows the same rules as the console: verified admin email, password
  sign-in, your pinned account, and the 6-digit code when two-step sign-in is on.
- It is checked on every request: **changing your admin password ends every
  connector session at once**, and a connection lasts at most
  `MCP_ADMIN_SIGNIN_DAYS` (14 days by default) before it asks you to sign in.

---

## Step 8: Payment changes to know about

- While the shop is in **live** mode, a payment made with Paystack's **test**
  cards is refused and never becomes an order. (Before, anyone could have used
  a free test card to get real goods.) To test checkout, switch the admin
  *Payments* setting to **test** first, and back to **live** afterwards.
- A payment in a currency the shop does not charge (anything other than NGN
  or USD) is refused and logged instead of guessed. Check it in Paystack.
- A repeat confirmation of an old payment no longer hands out the download
  link to anyone who has the reference. The buyer gets it signed in, or by the
  checkout email within 30 minutes of paying; later, from **Order History**.
- Affiliate commission now needs the buyer's real sign-in, and an affiliate
  buying through their own link with a second account (same email) earns
  nothing. Normal commissions are unchanged.

---

## Step 9: Christmas, SEO pages and Google free listings

1. **Upload.** Upload this package as in Step 3.
   - The 15-minute product sync now also builds `collections/`, `gifts/`, the
     Christmas gift guide and `merchant/google-products.xml`.
   - Wait for one green run of *Sync product share preview pages*.
2. **Check the pages.** Open each of these:
   - `…/LEXDEN-NOVA/collections/`
   - `…/LEXDEN-NOVA/gifts/`
   - `…/LEXDEN-NOVA/gifts/christmas-gift-guide/`
3. **Publish the Christmas drafts.**
   - In the admin, check each Christmas draft: photos, wording, price.
   - Then publish it. Only published products appear on these pages and in the
     Google feed.
4. **Google Search Console** (free): add the site, then submit
   `…/LEXDEN-NOVA/sitemap.xml`.
5. **Google Merchant Center** (free listings, Nigeria, NGN):
   1. Create the account and verify the site (Search Console verification works).
   2. Products → Add products → *Scheduled fetch* → URL
      `https://lexdendigital.github.io/LEXDEN-NOVA/merchant/google-products.xml`
      → daily.
   3. **Shipping:** set Nigeria and a delivery time of 15–50 days.
      - The fee is calculated at checkout. If Google insists on a rate, use the
        lowest real fee you see for small items, or choose "free listings only".
   4. **Returns:** 7 days, customer pays return shipping, link to
      `legal/refunds.html`.
6. **After 6 January 2027.** Nothing to do. Prices, the badge, the red bar and
   the guide switch off on their own.
   - Optional tidy-up: ask Claude to copy each product's regular price into its
     main price and remove the seasonal block.
7. **Custom domain later.** Add a repository variable or workflow env
   `NOVA_SITE_BASE=https://www.yourdomain.ng`. Canonical URLs, the sitemap base
   and the feed follow it.
   - Also update `robots.txt` and the `Sitemap:` line by hand.

**Important security note.** The Firestore rules from the security package are
still not published.
- Until they are, the full `catalog/products` document can be read from the
  public internet, including supplier costs and margins. So can the `settings`
  document.
- Publish the rules **only after** the new server is live (Step 4). The
  server creates the shopper-safe copies, `catalog/publicProducts` and
  `catalog/publicSettings`, that the shop reads once the rules are on.
- Then publish `firestore.rules` (Firebase console → Firestore → Rules).
- Do it before the Christmas push brings more visitors.

## Step 10: New look ("Ink & Saffron") and the logo setting

1. **Upload.** Upload this package as in Step 3.
   - The shop opens in the new colours.
   - Visitors with the app installed get the new icon the next time their phone refreshes it. This can take a few days and is normal.
2. **Logo setting (1 minute).** The live settings still point to the old logo image.
   - Go to Admin → Branding & Currency → App logo → "Logo image URL", then save.
   - Set it to `https://lexdendigital.github.io/LEXDEN-NOVA/assets/brand/nova-mark.svg`, or clear the field to use the built-in new mark.
   - Until you do this, the header shows the old logo next to the new colours.
3. **Check on your phone:**
   - Home: the "Explore" button is saffron.
   - A product page: the "Buy Now" button is not covered.
   - One test checkout in Paystack **test** mode.
4. **Roll back if needed.** Delete the line `<link rel="stylesheet" href="css/nova-brand.css">` from `index.html`. The old look comes back on the next load.

## Step 11: Storage split and security (package 6)

**Order matters here too.** Do these in this order, the same day:

1. **Upload the shop pages first (Step 3).**
   - The new pages read both the old format and the new storage pages.
   - Old pages read only the first page. Shoppers on old pages would see part of the shop once the catalogue grows past one page, so the new pages must be live before the server starts writing pages.
2. **Then let Render deploy (Step 4).**
3. **Close every open admin tab and open the admin portal again.**
   - An old admin tab could load only the first storage page and save it back, which would delete the products on the other pages.
   - Until the catalogue passes about 600 KB, there is only one page and nothing changes. This step matters before the next big import.
4. **Publish the database rules.**
   - Firebase console → Firestore Database → Rules: paste the contents of `firestore.rules`, then Publish.
   - This keeps supplier costs, extra storage pages and payment settings private.
   - It also turns on the field limits for contact messages, newsletter, reviews and product views.
5. **Check:**
   - Shop home and one product page load. One review submits.
   - The Contact Us form sends.
   - In the admin portal, edit one draft product's description and save. Reload: the edit is still there and the product count is the same.

**What changes for you:**
- **Creators:** changing the payout bank account now needs a fresh sign-in (within 10 minutes). It pauses that creator's withdrawals for 48 hours, and they get an email.
- **AI connector:**
  - Deleting products or categories is now done by you in the admin portal. Ask the AI to set a product to draft instead.
  - Payment, price, rate, fee, commission and payout settings are changed by you in the portal.
  - Everything else works as before.
  - To allow the connector to delete again, set `MCP_HIGH_RISK_TOOLS=ENABLED` on Render. This also unlocks the other human-only tools, so it is not recommended.
- **Nothing changes for shoppers**, except that a review now has a 2,000-character limit and a contact message a 5,000-character limit.

**Rollback:** see ROLLBACK-GUIDE.md. If the catalogue already spans several pages, do not roll the shop pages back without also rolling back the server.

## What is and is not possible: the honest version

- **Before sign-in**, the admin console's code is no longer sent to the
  browser at all, so DevTools (or any download tool) has nothing to show.
  This holds only after Steps 2 and 3.
- **After the admin signs in**, the console runs in the admin's own browser,
  so the admin can of course see it in DevTools. Every website works this way.
- **The real lock is the server and the Firestore rules**, not hidden code.
  Even someone who somehow had the code could not use it without your admin
  sign-in: every admin action is checked on the server or by the Firestore
  rules.
- The shop's own files (product pages, the shop's JavaScript) are public by
  nature. Any website's are. They contain no admin screens and no admin
  email.
- Your best protection is a **strong, unique admin password** plus
  **two-step sign-in** (Step 6). Never reuse the admin password anywhere else.
