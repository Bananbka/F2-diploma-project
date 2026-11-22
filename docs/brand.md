# Brand: mark, wordmark, icons

The mark is variant **19a** (an abstract, faceted purple paper plane). Source files live in
`src/front/public/logo/`; the Angular components are `shared/ui/brand-mark` (mark only) and
`shared/ui/brand-logo` (mark plus wordmark).

## Files

| File | Background | Use |
| --- | --- | --- |
| `public/logo/mark.svg` | none (neutral palette that works on both) | In-app: auth cards, rail, sidebar, empty state, 404. `favicon.svg` is a copy. |
| `public/logo/mark-dark.svg` | `#0a090d` baked in | Anywhere the mark is shown on its own tile: app icons, social cards. |
| `public/logo/mark-white.svg` | `#ffffff` baked in | Light contexts only (print, a document on white). The app has no light theme and nothing in it uses this file yet. |
| `public/favicon.svg`, `favicon.ico` (16/32/48) | transparent / dark | Browser tab. |
| `public/apple-touch-icon.png` (180), `icon-192.png`, `icon-512.png` | dark, full bleed | iOS home screen, PWA "any" icons. |
| `public/icon-maskable-512.png` | dark, mark scaled to 80% | PWA maskable icon: the mark stays inside the 80% safe circle. |
| `public/site.webmanifest` | `theme_color` / `background_color` `#0a090d` | Installable-app metadata. |

The PNG and ICO files were rendered from the dark SVG (the maskable one from the same SVG with the
mark group scaled by 0.8 about the canvas centre). Regenerate them from the SVGs rather than
editing by hand.

## Rules

- **Minimum size 16px.** Below that the facets merge. The mark's canvas is square and carries its
  own padding (about 14% per side), so a 48px element shows a mark about 35px wide.
- **Clear space** is one quarter of the mark's width on every side. The padding already inside the
  canvas counts towards it.
- **Backgrounds.** Transparent variant on the app's dark surfaces; dark variant when the mark must
  carry its own background; white variant only on white. Do not recolour the mark or put it on a
  mid-tone background.
- **Wordmark:** `Mess&Gags` in Unbounded 600, `letter-spacing: -0.01em`, the `&` in `#8b5cf6`
  (`--brand-accent`), the rest in the foreground colour. Unbounded is for the wordmark and for the
  auth and 404 headings only; body text stays Inter. Fonts are self-hosted
  (`public/fonts/unbounded-{600,700}-*.woff2`, `@font-face` in `src/styles/_fonts.scss`) because the
  CSP is `font-src 'self'`.
- Decorative use (next to a heading or wordmark): `aria-hidden`. Standalone use: `role="img"`
  labelled "Mess&Gags" (`[decorative]="false"`).

## Palette

| Role | Dark | Light counterpart |
| --- | --- | --- |
| Violet | `#7c3aed` `#8b5cf6` `#a78bfa` `#c4b5fd` | `#6d28d9` |
| Deep indigo | `#4c1d95` | |
| Surfaces | `#0a090d` `#111016` `#121117` `#16141c` `#1b1824` `#2a2635` | `#ffffff` `#f7f5fb` |
| Text | `#ece9f2` | |
| Muted | `#9a94a8` | |

The app's own tokens live in `src/front/src/styles.scss` and are not yet aligned to this palette
(the primary is `#a358f9`, the background `#0a0a0c`); only `--brand-accent` and `--font-brand` were
added for the logo.
