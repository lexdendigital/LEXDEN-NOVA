# LEXDEN NOVA brand system: "Ink & Saffron"

Status: **approved by the owner and rolled out.**
- The generated public pages (product pages, collections, gift guides, the product index, the feed and the affiliate page) use `css/brand-tokens.css`.
- The storefront app (`index.html`) uses `css/nova-brand.css`. This layer re-maps the app's existing colour variables, so no screen's markup changed.

## 1. Why this direction

What Nigerian online shoppers say stops them buying:
- refunds that never come;
- wrong or defective goods;
- product information they can't trust;
- not knowing when an item will arrive.

The brand therefore has to look **dependable first and exciting second**.

Directions explored (design files kept with the working notes):

| Direction | Idea | Verdict |
|---|---|---|
| NOVA INDEX (current dark navy and cyan) | Tech, "AI" feel | Reads as a gadget or crypto site. The cyan-on-dark buttons are low-trust for a payment page. Rejected. |
| Emerald | Green and white, "national" feel | Clean, but too close to banks and fintechs. Weak for gifts and fashion. Kept as a fallback. |
| **Ink & Saffron** | Deep ink with one warm saffron accent | Ink signals a bank-grade, serious company. Saffron is warm, local (palm oil, ankara, sunrise) and draws the eye to one action. **Chosen.** |

The rules from the master brief are kept:
- no gradients, neon or glassmorphism;
- no sparkles, stars or "AI" symbols;
- one clear primary action per screen.

## 2. Logo

| File | Use |
|---|---|
| `assets/brand/nova-mark.svg` | Secondary mark: favicon, avatar, small placements (works at 16 px) |
| `assets/brand/nova-wordmark.svg` | Primary logo: mark plus "LEXDEN **NOVA**" |
| `assets/brand/nova-app-icon.svg` | App icon / PWA (full-bleed square, maskable-safe) |

The mark is an ink rounded square holding a white **N**. The N's diagonal is
saffron: the route from order to doorstep.

Clear space: half the mark's height on every side. Minimum size: 16 px.

On ink backgrounds, add a 35%-white hairline around the square, as the page
header does.

## 3. Colour tokens (`css/brand-tokens.css`)

| Token | Hex | Use | Contrast |
|---|---|---|---|
| ink | `#0F1B3D` | Header, footer, headings, logo | White on ink: 16.9:1 |
| ink-2 | `#1B2B5C` | Links | 12.7:1 on cream |
| saffron | `#E8A317` | **Primary button only**, focus ring | Ink text on saffron: 7.8:1 |
| saffron-dark | `#B97E0B` | "NOVA" in the wordmark, large text only | 3.3:1 on cream (large or bold only) |
| cream | `#FBF7EE` | Page background | |
| paper | `#FFFFFF` | Cards, inputs | |
| text | `#16203B` | Body text | 15.1:1 on cream |
| muted | `#5B6479` | Secondary text | 5.5:1 on cream |
| line | `#E4E0D3` | Borders | |
| ok | `#12805C` | Success, in stock | |
| danger / festive | `#B3122B` | Errors; the seasonal "Christmas price" badge | White on it: 6.9:1 |

All text pairs meet WCAG 2.2 AA. Saffron-dark is the exception and is used only
for large, bold text.

## 4. Type, space and shape

- **Fonts:** system fonts only (`system-ui`, Segoe UI, Roboto). Nothing to
  download, so the first paint stays fast on 3G and cheap Android phones.
- **Sizes:** 14 / 16 / 20 / 26 (mobile H1) / 32 (desktop H1). Headings are 800
  weight in ink.
- **Spacing:** a 4 px grid (4, 8, 12, 16, 24, 32).
- **Corners:** cards 12 px radius, buttons 10 px.
- **Tap targets:** at least 48 px tall.

## 5. Components

- **Primary button:** saffron fill, ink text, no gradient or shadow. One per
  screen, for the main action ("View and buy", "Pay now").
- **Secondary button:** transparent, 2 px ink outline.
- **Key-facts box:** white card with dividers. Every product shows price,
  delivery estimate, delivery fee, returns window, payment methods and seller,
  in that order. This is the trust block.
- **Seasonal badge:** a festive red pill with a plain label ("Christmas price").
  There is **never** a struck-through "was" price unless a real, stored discount
  exists.
- **Note:** white card with a saffron left rule, for honest caveats such as
  delivery dates.
- **Product card:** square image, name, naira price, optional seasonal badge.

## 6. Responsive and accessibility rules

- Design for a 360 px-wide screen first. Two columns start at 720 px. The content
  is at most 960 px wide.
- Every interactive element shows a visible `:focus-visible` ring: saffron on
  light backgrounds, ink on saffron.
- `prefers-reduced-motion` turns animation off. There is no decorative motion
  anyway.
- Images carry `width`/`height` and `loading="lazy"` below the fold.
- Prices are always in naira when the live rate is known, using the same rounding
  as checkout.

## 7. Voice

- **Plain and exact.** Say "Arrives between 30 December and 3 February", not
  "Fast delivery!".
- **No invented urgency, reviews or statistics.**
- **Say who processes payment:** "Paystack".

## 8. Rollout

1. **Done:** generated public pages (SEO surface).
2. **Done (package 5), approved by the owner:**
   - the storefront uses `css/nova-brand.css` (light and dark themes);
   - `manifest.json` and `theme-color` use `#0F1B3D`;
   - PNG app icons are exported from the brand SVGs;
   - system fonts replace the Google Fonts download.

   Checkout and payment screens get colours only: no markup or script changes. The automated suite and the storefront browser check pass.
   The owner should still run one test-mode checkout after upload (Deployment guide, Step 10).
3. **Owner action:** point Admin → Branding & Currency → "Logo image URL" at the new mark (Deployment guide, Step 10).
3. **Social:** square avatar = mark. The cover uses the wordmark on cream.
