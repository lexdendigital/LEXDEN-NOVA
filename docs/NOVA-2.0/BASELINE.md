# NOVA 2.0: Baseline

Recorded before any NOVA 2.0 change, so every later result can be compared.

| Item | Value |
|---|---|
| Source | the zip uploaded by the owner, identical to the live commit `f13eccd` |
| Developer copy | commit `2265383` (baseline). Phase 0 work is in `6eed54e`, `f6b88d6`, `cd23ebd` and `d0a42a1`. Tag `recovery-pre-nova2` = `d0a42a1` |
| Automated tests at `d0a42a1` | 647 tests: 646 pass, 0 fail, 1 skipped (the Firestore rules suite, which runs only against the emulator: `RUN_FIRESTORE_RULE_TESTS=1`) |
| Production state (read-only check) | `catalog/products` and `catalog/settings` are still publicly readable. `catalog/publicProducts` and `catalog/publicSettings` do not exist yet, so Phase 0 is **not deployed** |
| Publishing | GitHub Pages "deploy from branch" with `.nojekyll`, so **every repository file is public**, including the admin console, server code and Firestore rules |
| Server | Render web service `lexden-nova.onrender.com` (Express, firebase-admin). It does not serve repository files |
