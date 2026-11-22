import { DEFAULT_APPEARANCE, normalizeAppearance, restoreBubbleAlpha, toWireAppearance } from './appearance.model';
import {
    alphaOf,
    compositeOver,
    contrast,
    formatColor,
    luminance,
    normalizeBubbleColor,
    parseColor,
    stripAlpha,
    textContrastOnBubble,
} from './rgba-color';

describe('rgba-color', () => {
    describe('normalizeBubbleColor', () => {
        it('keeps an old #RRGGBB as it is, which means alpha 1', () => {
            expect(normalizeBubbleColor('#A358F9')).toBe('#a358f9');
            expect(alphaOf('#a358f9')).toBe(255);
        });

        it('accepts #RRGGBBAA and keeps the alpha byte', () => {
            expect(normalizeBubbleColor('#A358F980')).toBe('#a358f980');
            expect(alphaOf('#a358f980')).toBe(128);
        });

        it('writes a fully opaque eight-digit colour in the short form', () => {
            expect(normalizeBubbleColor('#a358f9ff')).toBe('#a358f9');
        });

        it('rejects garbage so the default applies', () => {
            for (const bad of [
                '',
                'red',
                '#fff',
                '#12345',
                '#1234567',
                '#12345678a',
                '#gggggg',
                'rgb(1,2,3)',
                42,
                {},
                undefined,
            ]) {
                expect(normalizeBubbleColor(bad)).withContext(String(bad)).toBeNull();
            }
            expect(normalizeBubbleColor(null)).toBeNull();
        });

        it('round-trips every colour through parse and format', () => {
            for (const c of ['#000000', '#ffffff', '#0a0b0c', '#0a0b0c01', '#ffffff00', '#12345680']) {
                expect(formatColor(parseColor(c)!)).toBe(c);
            }
        });

        it('strips alpha for the six-digit form the server accepts', () => {
            expect(stripAlpha('#a358f980')).toBe('#a358f9');
            expect(stripAlpha('#a358f9')).toBe('#a358f9');
            expect(stripAlpha('nope')).toBeNull();
            expect(stripAlpha(null)).toBeNull();
        });
    });

    describe('contrast', () => {
        const white = { r: 255, g: 255, b: 255 };
        const black = { r: 0, g: 0, b: 0 };

        it('is 21:1 for black on white and 1:1 for a colour on itself', () => {
            expect(contrast(black, white)).toBeCloseTo(21, 5);
            expect(contrast(white, black)).toBeCloseTo(21, 5);
            expect(contrast({ r: 90, g: 10, b: 200 }, { r: 90, g: 10, b: 200 })).toBeCloseTo(1, 5);
        });

        it('matches the published figures for #767676 and #777777 on white', () => {
            expect(contrast({ r: 0x76, g: 0x76, b: 0x76 }, white)).toBeCloseTo(4.54, 2);
            expect(contrast({ r: 0x77, g: 0x77, b: 0x77 }, white)).toBeCloseTo(4.48, 2);
        });

        it('has the expected luminance at the extremes', () => {
            expect(luminance(black)).toBe(0);
            expect(luminance(white)).toBeCloseTo(1, 5);
        });
    });

    describe('compositeOver', () => {
        it('is the top colour when opaque and the backdrop when fully transparent', () => {
            const under = { r: 10, g: 20, b: 30 };
            expect(compositeOver({ r: 200, g: 100, b: 50, a: 255 }, under)).toEqual({ r: 200, g: 100, b: 50 });
            expect(compositeOver({ r: 200, g: 100, b: 50, a: 0 }, under)).toEqual(under);
        });

        it('blends linearly at half opacity', () => {
            expect(compositeOver({ r: 255, g: 255, b: 255, a: 128 }, { r: 0, g: 0, b: 0 })).toEqual({
                r: 128,
                g: 128,
                b: 128,
            });
        });

        it('judges contrast on the composited colour, not the raw one', () => {
            // Opaque white-ish yellow on black is dark text territory; at 30% over black it is a dark olive.
            const opaque = textContrastOnBubble('#ffff00', '#000000')!;
            const faint = textContrastOnBubble('#ffff004d', '#000000')!;
            expect(opaque).toBeGreaterThanOrEqual(4.5);
            expect(faint).toBeGreaterThanOrEqual(4.5);
            expect(textContrastOnBubble('junk', '#000000')).toBeNull();
        });
    });

    describe('appearance document', () => {
        it('loads an old six-digit document unchanged, with alpha 1', () => {
            const a = normalizeAppearance({ ...DEFAULT_APPEARANCE, own_bubble_color: '#3B82F6' });
            expect(a.own_bubble_color).toBe('#3b82f6');
            expect(alphaOf(a.own_bubble_color)).toBe(255);
        });

        it('drops a garbage stored colour back to the default', () => {
            const a = normalizeAppearance({
                ...DEFAULT_APPEARANCE,
                own_bubble_color: 'purple',
                other_bubble_color: '#12',
            });
            expect(a.own_bubble_color).toBeNull();
            expect(a.other_bubble_color).toBeNull();
        });

        it('keeps eight digits locally but sends six', () => {
            const a = normalizeAppearance({ ...DEFAULT_APPEARANCE, own_bubble_color: '#3b82f680' });
            expect(a.own_bubble_color).toBe('#3b82f680');
            expect(toWireAppearance(a).own_bubble_color).toBe('#3b82f6');
            expect(a.own_bubble_color).toBe('#3b82f680');
        });

        it('restores local alpha onto a server copy only while the colour still matches', () => {
            const local = { ...DEFAULT_APPEARANCE, own_bubble_color: '#3b82f680', other_bubble_color: '#10b98140' };
            const remote = { ...DEFAULT_APPEARANCE, own_bubble_color: '#3b82f6', other_bubble_color: '#ef4444' };
            const merged = restoreBubbleAlpha(remote, local);
            expect(merged.own_bubble_color).toBe('#3b82f680');
            expect(merged.other_bubble_color).toBe('#ef4444');
        });

        it('does not invent a colour the server does not have', () => {
            const local = { ...DEFAULT_APPEARANCE, own_bubble_color: '#3b82f680' };
            expect(restoreBubbleAlpha(DEFAULT_APPEARANCE, local).own_bubble_color).toBeNull();
        });
    });
});
