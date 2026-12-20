import { compositeOver, contrast, parseColor, Rgb } from '../models/rgba-color';
import {
    bubbleReadability,
    bubbleTheme,
    bubbleVars,
    DEFAULT_BACKDROP,
    ensureContrast,
    readableOn,
    TEXT_CONTRAST,
} from './bubble-theme';

const rgb = (hex: string): Rgb => {
    const { r, g, b } = parseColor(hex)!;
    return { r, g, b };
};

describe('bubble-theme', () => {
    describe('readableOn', () => {
        it('chooses white on dark and near-black on light', () => {
            expect(readableOn(rgb('#000000'))).toEqual(rgb('#ffffff'));
            expect(readableOn(rgb('#ffffff'))).toEqual(rgb('#111111'));
            expect(readableOn(rgb('#1e1e26'))).toEqual(rgb('#ffffff'));
        });

        it('falls back to pure black across the mid-greys, where near-black dips under 4.5:1', () => {
            const mid = rgb('#777777');
            expect(contrast(mid, rgb('#111111'))).toBeLessThan(TEXT_CONTRAST);
            expect(readableOn(mid)).toEqual(rgb('#000000'));
        });

        it('reaches 4.5:1 on every grey', () => {
            for (let v = 0; v <= 255; v++) {
                const surface = { r: v, g: v, b: v };
                expect(contrast(surface, readableOn(surface)))
                    .withContext(`grey ${v}`)
                    .toBeGreaterThanOrEqual(4.5);
            }
        });
    });

    describe('alpha', () => {
        it('picks the text colour from the colour over the backdrop, not from the colour alone', () => {
            // The same yellow: dark text when it sits over white, light text when it is 30% over black.
            const faintYellow = '#ffff004d';
            expect(bubbleTheme(faintYellow, '#000000')!.fg).toEqual(rgb('#ffffff'));
            expect(bubbleTheme(faintYellow, '#ffffff')!.fg).toEqual(rgb('#111111'));
            // Opaque, the backdrop does not matter.
            expect(bubbleTheme('#ffff00', '#000000')!.fg).toEqual(rgb('#111111'));
        });

        it('composites the surface over the backdrop', () => {
            const theme = bubbleTheme('#ffffff80', '#000000')!;
            expect(theme.surface).toEqual({ r: 128, g: 128, b: 128 });
        });

        it('returns nothing for an unusable colour rather than a guess', () => {
            expect(bubbleTheme('red', '#000000')).toBeNull();
            expect(bubbleVars('--bubble-own', 'red', '#000000')).toEqual({});
        });
    });

    describe('extreme themes', () => {
        const colours: Record<string, string> = {
            white: '#ffffff',
            black: '#000000',
            'saturated red': '#ff0000',
            'saturated green': '#00ff00',
            'saturated blue': '#0000ff',
            'saturated yellow': '#ffff00',
            'saturated magenta': '#ff00ff',
            'mid grey': '#808080',
            'default purple': '#a358f9',
            'white at 30%': '#ffffff4d',
            'black at 30%': '#0000004d',
            'yellow at 30%': '#ffff004d',
            'blue at 30%': '#0000ff4d',
            'grey at 30%': '#8080804d',
            'red at 1%': '#ff000003',
            'fully transparent': '#ffffff00',
        };
        const backdrops: Record<string, string> = {
            default: DEFAULT_BACKDROP,
            white: '#ffffff',
            black: '#000000',
            'mid grey': '#808080',
            'light blue': '#a0c4ff',
        };

        for (const [colourName, colour] of Object.entries(colours)) {
            for (const [backdropName, backdrop] of Object.entries(backdrops)) {
                it(`keeps every text colour at 4.5:1 or better: ${colourName} over ${backdropName}`, () => {
                    const t = bubbleTheme(colour, backdrop)!;
                    expect(contrast(t.fg, t.surface)).withContext('text').toBeGreaterThanOrEqual(4.5);
                    expect(contrast(t.muted, t.surface)).withContext('muted text').toBeGreaterThanOrEqual(4.5);
                    expect(contrast(t.accent, t.surface)).withContext('accent / links').toBeGreaterThanOrEqual(4.5);
                    expect(contrast(t.accentFg, t.accent)).withContext('text on accent').toBeGreaterThanOrEqual(4.5);
                    expect(contrast(t.warn, t.surface)).withContext('warn tone').toBeGreaterThanOrEqual(4.5);
                    expect(contrast(t.danger, t.surface)).withContext('danger tone').toBeGreaterThanOrEqual(4.5);
                });
            }
        }

        it('sweeps alpha across a grey ramp over a dark, light and mid backdrop', () => {
            for (const backdrop of ['#000000', '#ffffff', '#777777']) {
                for (let v = 0; v <= 255; v += 15) {
                    for (const a of [0, 40, 77, 128, 200, 255]) {
                        const color = `#${[v, v, v, a].map((n) => n.toString(16).padStart(2, '0')).join('')}`;
                        const t = bubbleTheme(color, backdrop)!;
                        expect(contrast(t.fg, t.surface))
                            .withContext(`${color} over ${backdrop}`)
                            .toBeGreaterThanOrEqual(4.5);
                    }
                }
            }
        });

        it('keeps warn and danger distinct from each other and from the text where the surface allows', () => {
            const t = bubbleTheme('#1e1e26', '#0a0a0c')!;
            expect(t.warn).not.toEqual(t.danger);
            expect(t.warn).not.toEqual(t.fg);
        });
    });

    describe('ensureContrast', () => {
        it('leaves a colour that already passes and otherwise pulls it towards the text colour', () => {
            const surface = rgb('#1e1e26');
            const fg = rgb('#ffffff');
            expect(ensureContrast(rgb('#fbbf24'), surface, fg)).toEqual(rgb('#fbbf24'));
            const pulled = ensureContrast(rgb('#fbbf24'), rgb('#ffff00'), rgb('#111111'));
            expect(contrast(pulled, rgb('#ffff00'))).toBeGreaterThanOrEqual(4.5);
        });
    });

    describe('bubbleVars', () => {
        it('emits the full token set for a bubble kind', () => {
            const vars = bubbleVars('--bubble-own', '#3b82f680', '#0a0a0c');
            expect(Object.keys(vars).sort()).toEqual(
                [
                    '--bubble-own-accent',
                    '--bubble-own-accent-fg',
                    '--bubble-own-bg',
                    '--bubble-own-border',
                    '--bubble-own-danger',
                    '--bubble-own-fg',
                    '--bubble-own-fg-muted',
                    '--bubble-own-surface',
                    '--bubble-own-warn',
                ].sort()
            );
            expect(vars['--bubble-own-bg']).toBe('#3b82f680');
            expect(vars['--bubble-own-surface']).toMatch(/^rgb\(\d+ \d+ \d+ \/ 10%\)$/);
        });
    });

    describe('bubbleReadability', () => {
        it('is comfortable on a solid backdrop whatever the alpha', () => {
            expect(bubbleReadability('#ffffff4d', ['#000000'])!).toBeGreaterThanOrEqual(4.5);
            expect(bubbleReadability('#808080', ['#808080'])!).toBeGreaterThanOrEqual(4.5);
        });

        it('drops below 4.5 for a translucent bubble over a gradient that runs from dark to light', () => {
            const ratio = bubbleReadability('#80808040', ['#000000', '#ffffff'])!;
            expect(ratio).toBeLessThan(4.5);
        });

        it('is fine over the same gradient once the bubble is opaque', () => {
            expect(bubbleReadability('#202020', ['#000000', '#ffffff'])!).toBeGreaterThanOrEqual(4.5);
        });

        it('has no answer for garbage', () => {
            expect(bubbleReadability('nope', ['#000000'])).toBeNull();
            expect(bubbleReadability('#ffffff', [])).toBeNull();
        });

        it('agrees with plain compositing', () => {
            const under = rgb('#336699');
            const top = parseColor('#ffffff80')!;
            const t = bubbleTheme('#ffffff80', '#336699')!;
            expect(t.surface).toEqual(compositeOver(top, under));
        });
    });
});
