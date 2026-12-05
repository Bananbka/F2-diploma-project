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
  auth and 404 headings only; body text is Onest. Fonts are self-hosted
  (`public/fonts/unbounded-{600,700}-*.woff2`, `onest-<subset>.woff2`, `@font-face` in
  `src/styles/_fonts.scss`) because the CSP is `font-src 'self'`.
- Decorative use (next to a heading or wordmark): `aria-hidden`. Standalone use: `role="img"`
  labelled "Mess&Gags" (`[decorative]="false"`).

## Palette

| Role | Dark | Light counterpart |
| --- | --- | --- |
| Violet | `#7c3aed` `#8b5cf6` `#a78bfa` `#c4b5fd` | `#6d28d9` |
| Deep indigo | `#4c1d95` | |
| Surfaces | `#0a090d` `#0c0b10` `#121117` `#16141c` `#1b1824` `#221d30` `#2a2635` | `#ffffff` `#f2f0f5` `#f7f5fb` `#ede9fe` |
| Text | `#ece9f2` | `#0a090d` |
| Muted | `#9a94a8` | `#5c566b` |

## Tokens

`src/front/src/styles.scss` has two layers.

1. **`--mg-*`**, the design code's tokens, verbatim. Dark is the default (`:root, [data-theme="dark"]`),
   light is `[data-theme="light"]`. Do not edit a value without editing the design code.
2. **The application's own names**, which are aliases of the first layer, so components follow the
   theme without being rewritten. Derived tints are `color-mix()` of a token and `transparent`, never
   a literal `rgb()`.

| App token | Alias of | Dark | Light |
| --- | --- | --- | --- |
| `--background` | `--mg-bg` | `#0a090d` | `#ffffff` |
| `--rail` | `--mg-bg-rail` | `#0c0b10` | `#f2f0f5` |
| `--card` (panels, headers) | `--mg-bg-panel` | `#121117` | `#f7f5fb` |
| `--surface` (cards, fields) | `--mg-bg-card` | `#16141c` | `#ffffff` |
| `--surface-raised` (incoming bubble, hover) | `--mg-bubble-in` | `#1b1824` | `#f2f0f5` |
| `--selected` | `--mg-bg-selected` | `#221d30` | `#ede9fe` |
| `--primary` / `--primary-foreground` | `--mg-primary` / `--mg-on-primary` | `#7c3aed` / `#ffffff` | `#6d28d9` / `#ffffff` |
| `--link`, `--accent-tint` | `--mg-link` | `#a78bfa` | `#6d28d9` |
| `--foreground` | `--mg-text` | `#ece9f2` | `#0a090d` |
| `--muted-foreground` | `--mg-text-2` | `#9a94a8` | `#5c566b` |
| `--placeholder` | `--mg-text-3`, 12% towards `--mg-text` | | |
| `--border`, `--border-subtle`, `--border-strong` | `--mg-border`, `-subtle`, `-strong` | `#2a2635` `#1c1a24` `#3a3546` | `#d6d0e2` `#e4e0ec` `#b9b2c9` |
| `--danger`, `--warn`, `--ok`, `--info` | status tokens | `#f87171` `#fbbf24` `#34d399` `#60a5fa` | `#b91c1c` `#92400e` `#047857` `#1d4ed8` |
| `--hover`, `--hover-strong` | `--mg-text` at 5% / 9% | | |

Roles the design code does not name, set per theme beside the verbatim layer: `--mg-danger-strong`
(text on a danger panel), `--mg-danger-text` and `--mg-warning-text` (the status colours as *text*:
equal to the design values in dark, one step darker in light, because the design's light values are
4.8:1 and 5:1 on pure white only and dip below 4.5:1 on tinted panels and the off-white card),
`--mg-shadow-k` (shadow strength, 1 in dark and 0.4 in light), `--mg-scrim` (modal backdrop) and
`--mg-map-filter` (map tiles are dimmed on dark and untouched on light). `--placeholder` is nudged 12%
towards the text colour because the design's tertiary text is 4.6:1 on the base colour only.

Bubbles: the default own bubble is `--mg-bubble-out` (= primary) with `--mg-on-bubble-out` (white),
5.7:1 in dark and 7.1:1 in light; the incoming one is `--mg-bubble-in`. A user's custom colour and the
`--bubble-own-*` / `--bubble-other-*` set computed from it win over both. The backdrop those colours are
composited over is the active theme's `--mg-bg` when no background is chosen (`ThemeService.backdrop()`),
not a fixed colour.

Kept literal on purpose, because they do not depend on the theme: the safety-number QR card (white, so
the code scans), image overlays and scrims (`rgb(0 0 0 / x)` under white icons and labels), the media
viewer (always black), the video poster, the transparent-image checkerboard, the colour picker's hue and
saturation gradients, avatar monogram colours with white text, and the switch knob.

### Type and shape

Text is Onest (400, 500, 600; one variable-weight file per subset: latin, latin-ext, cyrillic,
cyrillic-ext), then Twemoji for emoji, then the system font; `--font-sans` puts Twemoji first so emoji
look the same everywhere. JetBrains Mono stays for monospace. The stored appearance font key is still
`inter` (it is persisted server-side); its label is "Onest (default)". The root size stays 15px and
inputs stay 16px on touch screens.

Bubbles: 18px corners with a 6px tail corner (`--mg-r-bubble-tail`), bottom-right on your own messages
and bottom-left on incoming ones. The stored default radius is 19px (the server's default), left alone.
The desktop composer field is a pill (24px radius: a pill at one line, tidy at several) and Send is a
40px circle.

## Theme

Three modes in Settings > Appearance (a radiogroup at the top): **Dark**, **Light**, **System**. System,
the default, follows `prefers-color-scheme` and reacts when the device switches. The choice is saved in
`localStorage` under `mg.theme.v1`, per device. It is **not** in the server's appearance document, which
has no theme field; adding one would be a backend change and is deliberately not made here (a theme
belongs to a screen, and is needed before sign-in).

`ThemeService` (`core/services/theme.service.ts`) sets `data-theme` on `<html>` and keeps
`<meta name="color-scheme">` and `<meta name="theme-color">` (`#0a090d` / `#ffffff`) in step. Before the
bundle loads, `public/theme-init.js` (an external, blocking script: the CSP is `script-src 'self'`, so an
inline one is blocked) sets the same attribute, so there is no flash of the wrong theme. It is not
content-hashed, so `nginx.conf` serves it with `Cache-Control: no-cache` instead of the year-long
immutable header the other `.js` files get. Keep its storage key and colours in step with the service.
