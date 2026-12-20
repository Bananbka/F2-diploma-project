import { compositeOver, contrast, mixRgb, parseColor, Rgb, rgbToHex, stripAlpha } from '../models/rgba-color';

/** WCAG AA for normal text. */
export const TEXT_CONTRAST = 4.5;

const WHITE: Rgb = { r: 255, g: 255, b: 255 };
const NEAR_BLACK: Rgb = { r: 17, g: 17, b: 17 };
const BLACK: Rgb = { r: 0, g: 0, b: 0 };

/** The default chat background of the dark theme (`--mg-bg`); the light one is `THEME_BACKGROUND.light`. */
export const DEFAULT_BACKDROP = '#0a090d';

const WARN: Rgb = { r: 251, g: 191, b: 36 };
const DANGER: Rgb = { r: 248, g: 113, b: 113 };

/**
 * Text colour for an opaque surface: white or near-black, whichever reads better. Near-black is
 * softer, but across the mid-greys it falls just under 4.5:1 where pure black does not, so pure
 * black takes over exactly there and the guarantee holds for every possible surface.
 */
export function readableOn(surface: Rgb): Rgb {
    const best = contrast(surface, WHITE) >= contrast(surface, NEAR_BLACK) ? WHITE : NEAR_BLACK;
    if (contrast(surface, best) >= TEXT_CONTRAST) {
        return best;
    }
    return contrast(surface, WHITE) >= contrast(surface, BLACK) ? WHITE : BLACK;
}

/** `tint` moved towards `fg` just far enough to reach `min` against `surface`; its hue is kept as long as it can be. */
export function ensureContrast(tint: Rgb, surface: Rgb, fg: Rgb, min = TEXT_CONTRAST): Rgb {
    for (let t = 0; t <= 1.0001; t += 0.1) {
        const candidate = mixRgb(tint, fg, t);
        if (contrast(candidate, surface) >= min) {
            return candidate;
        }
    }
    return fg;
}

/** `fg` softened towards `surface` while it still reaches `min`. Secondary text and ticks. */
export function softened(fg: Rgb, surface: Rgb, min = TEXT_CONTRAST): Rgb {
    let best = fg;
    for (let t = 0.1; t <= 0.5; t += 0.1) {
        const candidate = mixRgb(fg, surface, t);
        if (contrast(candidate, surface) < min) {
            break;
        }
        best = candidate;
    }
    return best;
}

export interface BubbleTheme {
    /** The stored colour, alpha and all: what the bubble is painted with. */
    bg: string;
    /** The bubble as it actually looks: its colour over the chat background, opaque. */
    surface: Rgb;
    fg: Rgb;
    muted: Rgb;
    accent: Rgb;
    accentFg: Rgb;
    warn: Rgb;
    danger: Rgb;
}

/**
 * Every colour a bubble's contents may use, derived from the bubble colour laid over `backdrop`.
 * Text is chosen against the composited colour, never the raw one: at 30% alpha the bubble is mostly
 * the chat background, and white on `rgb(255 255 0 / 30%)` over black is a different problem from
 * white on yellow.
 */
export function bubbleTheme(color: string, backdrop: string): BubbleTheme | null {
    const top = parseColor(color);
    const under = parseColor(stripAlpha(backdrop) ?? DEFAULT_BACKDROP);
    if (!top || !under) {
        return null;
    }
    const surface = compositeOver(top, under);
    const fg = readableOn(surface);
    return {
        bg: color,
        surface,
        fg,
        muted: softened(fg, surface),
        accent: fg,
        accentFg: surface,
        warn: ensureContrast(WARN, surface, fg),
        danger: ensureContrast(DANGER, surface, fg),
    };
}

const css = (c: Rgb, alpha?: number): string =>
    alpha === undefined ? rgbToHex(c) : `rgb(${c.r} ${c.g} ${c.b} / ${Math.round(alpha * 100)}%)`;

/**
 * The CSS custom properties for one bubble kind. `prefix` is `--bubble-own` or `--bubble-other`;
 * `message-bubble` maps them onto the unprefixed `--bubble-*` set its contents read.
 */
export function bubbleVars(prefix: string, color: string, backdrop: string): Record<string, string> {
    const theme = bubbleTheme(color, backdrop);
    if (!theme) {
        return {};
    }
    return {
        [`${prefix}-bg`]: theme.bg,
        [`${prefix}-fg`]: css(theme.fg),
        [`${prefix}-fg-muted`]: css(theme.muted),
        [`${prefix}-accent`]: css(theme.accent),
        [`${prefix}-accent-fg`]: css(theme.accentFg),
        [`${prefix}-surface`]: css(theme.fg, 0.1),
        [`${prefix}-border`]: css(theme.fg, 0.28),
        [`${prefix}-warn`]: css(theme.warn),
        [`${prefix}-danger`]: css(theme.danger),
    };
}

/**
 * How readable the text on a bubble is across everything that may sit behind it. A solid chat
 * background gives one answer; a gradient gives several, and a translucent bubble over one that runs
 * from light to dark cannot suit both ends with a single text colour. The text colour is the one
 * `bubbleTheme` picks against the average, and the figure returned is its worst contrast.
 */
export function bubbleReadability(color: string, backdrops: readonly string[]): number | null {
    const top = parseColor(color);
    const unders = backdrops.map((b) => parseColor(stripAlpha(b))).filter((c): c is NonNullable<typeof c> => !!c);
    if (!top || !unders.length) {
        return null;
    }
    const mean: Rgb = {
        r: unders.reduce((s, c) => s + c.r, 0) / unders.length,
        g: unders.reduce((s, c) => s + c.g, 0) / unders.length,
        b: unders.reduce((s, c) => s + c.b, 0) / unders.length,
    };
    const fg = readableOn(compositeOver(top, mean));
    return Math.min(...unders.map((u) => contrast(fg, compositeOver(top, u))));
}
