import { compositeOver, contrast, Rgb, Rgba } from '../models/rgba-color';
import { bubbleTheme, TEXT_CONTRAST } from './bubble-theme';
import { THEME_BACKGROUND } from './theme.service';

/**
 * The real stylesheet is part of the test build (angular.json), so these read the tokens the app
 * ships, resolved by the browser for each theme, rather than a copy that could drift from it.
 */
describe('design tokens', () => {
    const root = document.documentElement;
    let previous: string | null;

    beforeEach(() => {
        previous = root.getAttribute('data-theme');
    });

    afterEach(() => {
        if (previous === null) {
            root.removeAttribute('data-theme');
        } else {
            root.setAttribute('data-theme', previous);
        }
    });

    /** The computed colour of a custom property; handles the `rgb()` and `color(srgb ...)` serialisations. */
    function resolve(token: string): Rgba {
        const probe = document.createElement('div');
        probe.style.color = `var(${token})`;
        document.body.appendChild(probe);
        const value = getComputedStyle(probe).color;
        probe.remove();
        const nums = value.match(/-?\d*\.?\d+(?:e-?\d+)?/g)?.map(Number) ?? [];
        if (value.startsWith('color(')) {
            // color(srgb r g b) or color(srgb r g b / a), channels 0..1
            const [r, g, b, a = 1] = nums;
            return { r: r * 255, g: g * 255, b: b * 255, a: Math.round(a * 255) };
        }
        const [r, g, b, a = 1] = nums;
        return { r, g, b, a: Math.round(a * 255) };
    }

    const opaque = (token: string): Rgb => {
        const c = resolve(token);
        return { r: c.r, g: c.g, b: c.b };
    };

    const atLeast = (fg: string, bg: string, label = `${fg} on ${bg}`): void => {
        expect(contrast(opaque(fg), opaque(bg)))
            .withContext(label)
            .toBeGreaterThanOrEqual(TEXT_CONTRAST);
    };

    for (const theme of ['dark', 'light'] as const) {
        describe(`${theme} theme`, () => {
            beforeEach(() => root.setAttribute('data-theme', theme));

            const surfaces = ['--background', '--card', '--surface', '--surface-raised', '--selected', '--rail'];

            it('keeps primary text at 4.5:1 or better on every surface', () => {
                surfaces.forEach((s) => atLeast('--foreground', s));
            });

            it('keeps secondary text at 4.5:1 or better on every surface', () => {
                surfaces.forEach((s) => atLeast('--muted-foreground', s));
            });

            it('keeps placeholders readable on the chat and panel backgrounds', () => {
                ['--background', '--card'].forEach((s) => atLeast('--placeholder', s));
            });

            it('puts readable text on primary buttons, resting or pressed', () => {
                ['--primary', '--primary-pressed'].forEach((p) => atLeast('--primary-foreground', p));
            });

            it('keeps links readable on every surface', () => {
                surfaces.forEach((s) => atLeast('--link', s));
            });

            it('keeps the status colours readable as text on the main surfaces', () => {
                for (const status of ['--danger', '--warn', '--ok', '--info']) {
                    ['--background', '--card', '--surface'].forEach((s) => atLeast(status, s));
                }
            });

            it('keeps text readable on the tinted status panels', () => {
                for (const [fg, tint] of [
                    ['--danger-strong', '--danger-surface'],
                    ['--danger', '--danger-surface'],
                    ['--warn', '--warn-surface'],
                ]) {
                    for (const s of ['--background', '--card']) {
                        const panel = compositeOver(resolve(tint), opaque(s));
                        expect(contrast(opaque(fg), panel))
                            .withContext(`${fg} on ${tint} over ${s}`)
                            .toBeGreaterThanOrEqual(TEXT_CONTRAST);
                    }
                }
            });

            it('keeps warning and error text readable on the washed bubble of an incoming message', () => {
                for (const status of ['--warn', '--danger']) {
                    const bubble = compositeOver({ ...opaque(status), a: 31 }, opaque('--surface-raised'));
                    expect(contrast(opaque(status), bubble))
                        .withContext(`${status} on a toned bubble`)
                        .toBeGreaterThanOrEqual(TEXT_CONTRAST);
                }
            });

            it('gives the default bubbles at least 4.5:1 text', () => {
                atLeast('--mg-on-bubble-out', '--mg-bubble-out', 'own bubble');
                atLeast('--foreground', '--mg-bubble-in', 'incoming bubble');
                atLeast('--muted-foreground', '--mg-bubble-in', 'incoming bubble, secondary text');
            });

            it('uses the same backdrop for custom bubble colours as the real chat background', () => {
                const bg = opaque('--background');
                const hex = `#${[bg.r, bg.g, bg.b].map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')}`;
                expect(hex).toBe(THEME_BACKGROUND[theme]);
            });

            it('derives readable custom bubble text on this theme backdrop, opaque or translucent', () => {
                for (const colour of [
                    '#7c3aed',
                    '#ffff00',
                    '#ffffff',
                    '#000000',
                    '#10b981',
                    '#ffffff4d',
                    '#7c3aed66',
                ]) {
                    const t = bubbleTheme(colour, THEME_BACKGROUND[theme])!;
                    for (const part of ['fg', 'muted', 'warn', 'danger'] as const) {
                        expect(contrast(t[part], t.surface))
                            .withContext(`${colour} ${part}`)
                            .toBeGreaterThanOrEqual(TEXT_CONTRAST);
                    }
                }
            });
        });
    }

    it('follows the design for the default own bubble', () => {
        root.setAttribute('data-theme', 'dark');
        expect(resolve('--mg-bubble-out')).toEqual(jasmine.objectContaining({ r: 0x7c, g: 0x3a, b: 0xed }));
        root.setAttribute('data-theme', 'light');
        expect(resolve('--mg-bubble-out')).toEqual(jasmine.objectContaining({ r: 0x6d, g: 0x28, b: 0xd9 }));
    });
});
