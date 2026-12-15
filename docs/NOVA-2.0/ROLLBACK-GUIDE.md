# LEXDEN NOVA 2.0: Rollback guide (for Destiny)

Use this if something stops working after an upload. Undo only the step that
caused the problem.

## "I can't get into the admin console"

Work down this list. Stop at the first one that fixes it.

1. **"Waking the secure server…" for a long time.** Open
   `https://lexden-nova.onrender.com/health` in another tab, wait until it
   shows `{"ok":true}`, then press *Try again*.
2. **"Incorrect email or password" with the right password.**
   - Render → Environment: check `ADMIN_EMAILS` is exactly your admin email.
   - If you set `ADMIN_ALLOWED_UIDS`, check it is exactly the *User UID* of
     your admin account (Firebase console → Authentication → Users).
   - Firebase console → Authentication → Users: your admin email must show as
     verified. If it is not, the old portal could not save either; ask us to
     help verify it.
3. **It asks for a code you cannot give** (lost phone): Render → Environment →
   delete `ADMIN_REQUIRE_MFA` → Save. Then, in Firebase console →
   Authentication → Users → your admin → remove the second factor, and set it
   up again from the console.
4. **Locked out after many tries:** wait 15 minutes. The lock is per network.
5. **Still stuck:** Render → Environment → remove `ADMIN_ALLOWED_UIDS` and
   `ADMIN_REQUIRE_MFA` → Save, and try again.

You can always manage products through the Claude connector (if connected),
and nothing about the shop itself depends on the admin console.

## "The shop pages are missing or out of date"

This is the GitHub Pages switch (Step 2 of the deployment guide).

1. GitHub → Actions → *Publish website (public files only)*. If the last run
   is red, open it: the message says which file blocked publishing. Fix that
   file or tell us.
2. Quick undo: GitHub → Settings → Pages → Source → **Deploy from a branch**
   (branch `main`, folder `/ (root)`). The shop comes back exactly as before,
   **but the whole repository becomes public again**, including server code
   and Firestore rules (and, if you did not delete `admin/admin.js`, the old
   admin console). Treat this as temporary.

## "Payments, emails or something on the server broke after the upload"

Render → lexden-nova → **Events** (or Deploys) → choose the previous deploy →
**Rollback** / *Redeploy*. The server returns to how it was. The shop pages
keep working, but the new admin sign-in box needs the new server: until you
redeploy the new version, the admin console will not open.

## "Supplier (CJ) tools in the admin console say 'Sign in as the admin'"

They now need the admin sign-in. Use **Exit Admin**, sign in again, and retry.
If the Make.com automation stopped finding products, add the header
`x-cron-secret` (same value as `CRON_SECRET` on Render) to its HTTP request.

## "Products are missing after package 6" (storage pages)

- **First, check where you are looking.** An old admin tab, or a phone with the old shop still cached, reads only the first storage page.
  - Close all admin tabs and open the admin portal again.
  - On the phone, pull to refresh twice.
- **Nothing is deleted by reading.** The other pages are still in Firestore as `catalog/products__1`, `__2` and so on. You can see them in the Firebase console → Firestore Database → `catalog`.
- **Rolling package 6 back:**
  - While `catalog/products` has no `shardCount` field, or it is 1, you can roll back safely.
  - Once it is 2 or more, the older code cannot read the extra pages. Its first save would keep only the first page's products. Do not roll back after that point. Ask for a fix instead.

## Full rollback to before NOVA 2.0

Re-upload the previous package you had (for example the Phase 0 zip or the
version that was live before), redeploy it on Render, and set GitHub Pages
back to *Deploy from a branch*. In the developer copy, this state is the git
tag `recovery-pre-nova2`.
