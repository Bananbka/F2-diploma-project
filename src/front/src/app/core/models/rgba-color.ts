/**
 * Colours with an alpha channel, kept as `#rrggbb` (opaque) or `#rrggbbaa` strings.
 *
 * The strings are what the appearance document and its cache carry. The server accepts both forms
 * for the bubble colours (lowercase), so alpha is stored server-side too; an old `#rrggbb` reads as
 * fully opaque.
 */

export interface Rgb {
    r: number;
    g: number;
    b: number;
}

/** Channels are integers 0..255; alpha is also a byte (255 = opaque) so a round trip is exact. */
export interface Rgba extends Rgb {
    a: number;
}

const HEX_RE = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i;

/** Parses `#rrggbb` or `#rrggbbaa`. Anything else is null, never a guess. */
export function parseColor(raw: unknown): Rgba | null {
    if (typeof raw !== 'string') {
        return null;
    }
    const m = HEX_RE.exec(raw.trim());
    if (!m) {
        return null;
    }
    const n = parseInt(m[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: m[2] ? parseInt(m[2], 16) : 255 };
}

function byte(n: number): number {
    return Math.min(255, Math.max(0, Math.round(Number.isFinite(n) ? n : 0)));
}

const hex2 = (n: number): string => byte(n).toString(16).padStart(2, '0');

export function rgbToHex(c: Rgb): string {
    return `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}`;
}

/** Lowercase canonical form: `#rrggbb` when opaque, `#rrggbbaa` otherwise. */
export function formatColor(c: Rgba): string {
    return c.a >= 255 ? rgbToHex(c) : `${rgbToHex(c)}${hex2(c.a)}`;
}

/**
 * A stored bubble colour, cleaned. An old `#rrggbb` stays as it is (alpha 1); garbage becomes null,
 * which the rest of the app reads as "use the default".
 */
export function normalizeBubbleColor(raw: unknown): string | null {
    const parsed = parseColor(raw);
    return parsed ? formatColor(parsed) : null;
}

/** The colour without its alpha, as the six-digit form the server accepts. */
export function stripAlpha(raw: string | null): string | null {
    const parsed = parseColor(raw);
    return parsed ? rgbToHex(parsed) : null;
}

export function alphaOf(raw: string | null): number {
    return parseColor(raw)?.a ?? 255;
}

/** `top` painted over an opaque `under`. */
export function compositeOver(top: Rgba, under: Rgb): Rgb {
    const t = top.a / 255;
    return {
        r: byte(top.r * t + under.r * (1 - t)),
        g: byte(top.g * t + under.g * (1 - t)),
        b: byte(top.b * t + under.b * (1 - t)),
    };
}

function channel(value: number): number {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** WCAG relative luminance of an opaque colour. */
export function luminance(c: Rgb): number {
    return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

/** WCAG contrast ratio between two opaque colours (1 to 21). */
export function contrast(a: Rgb, b: Rgb): number {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
}

export function mixRgb(from: Rgb, to: Rgb, t: number): Rgb {
    return {
        r: byte(from.r + (to.r - from.r) * t),
        g: byte(from.g + (to.g - from.g) * t),
        b: byte(from.b + (to.b - from.b) * t),
    };
}

/** Contrast of normal text drawn in the best of white and black on a bubble over `backdrop`. */
export function textContrastOnBubble(bubble: string, backdrop: string): number | null {
    const top = parseColor(bubble);
    const under = parseColor(backdrop);
    if (!top || !under) {
        return null;
    }
    const surface = compositeOver(top, under);
    return Math.max(contrast(surface, { r: 255, g: 255, b: 255 }), contrast(surface, { r: 0, g: 0, b: 0 }));
}
