import { computed, DestroyRef, inject, Injectable, signal } from '@angular/core';

import { bindStorageKey } from './storage-sync';

export type ThemeMode = 'system' | 'dark' | 'light';
export type ResolvedTheme = 'dark' | 'light';

export const THEME_STORAGE_KEY = 'mg.theme.v1';
export const THEME_MODES: readonly ThemeMode[] = ['dark', 'light', 'system'];

/** `--mg-bg` per theme: the browser chrome (`theme-color`) and the backdrop bubble colours are checked against. */
export const THEME_BACKGROUND: Record<ResolvedTheme, string> = { dark: '#0a090d', light: '#ffffff' };

const DARK_QUERY = '(prefers-color-scheme: dark)';

export function parseThemeMode(raw: string | null | undefined): ThemeMode {
    return raw === 'dark' || raw === 'light' || raw === 'system' ? raw : 'system';
}

/**
 * Colour theme of this device: Dark, Light, or System (follows `prefers-color-scheme` and reacts when
 * the OS switches). The choice lives in localStorage only. The server's appearance document has no
 * theme field and this is deliberately not added to it: a theme is a property of a screen, not of an
 * account, and it must be known before sign-in and before the first paint.
 *
 * The `data-theme` attribute on <html> is what the stylesheet reads. `/theme-init.js` sets it before
 * the bundle loads (an inline script is blocked by the CSP); this service keeps it, `color-scheme`
 * and `theme-color` in step afterwards.
 */
@Injectable({ providedIn: 'root' })
export class ThemeService {
    private readonly query: MediaQueryList | null =
        typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(DARK_QUERY) : null;

    private readonly _mode = signal<ThemeMode>(this.read());
    readonly mode = this._mode.asReadonly();

    private readonly systemDark = signal(this.query ? this.query.matches : true);

    /** The theme actually shown. */
    readonly resolved = computed<ResolvedTheme>(() =>
        this._mode() === 'system' ? (this.systemDark() ? 'dark' : 'light') : (this._mode() as ResolvedTheme)
    );

    /** The default chat background of the active theme: what a translucent bubble is composited over. */
    readonly backdrop = computed(() => THEME_BACKGROUND[this.resolved()]);

    constructor() {
        const onSystem = (): void => {
            this.systemDark.set(this.query?.matches ?? true);
            this.apply();
        };
        this.query?.addEventListener('change', onSystem);
        try {
            inject(DestroyRef).onDestroy(() => this.query?.removeEventListener('change', onSystem));
        } catch {
            /* constructed outside an injection context (a spec): nothing owns the listener */
        }
        // Another tab changed the theme.
        bindStorageKey(THEME_STORAGE_KEY, () => {
            this._mode.set(this.read());
            this.apply();
        });
        this.apply();
    }

    setMode(mode: ThemeMode): void {
        this._mode.set(mode);
        try {
            localStorage.setItem(THEME_STORAGE_KEY, mode);
        } catch {
            /* storage unavailable: the choice holds for this session only */
        }
        this.apply();
    }

    private read(): ThemeMode {
        try {
            return parseThemeMode(localStorage.getItem(THEME_STORAGE_KEY));
        } catch {
            return 'system';
        }
    }

    private apply(): void {
        if (typeof document === 'undefined') {
            return;
        }
        const theme = this.resolved();
        const root = document.documentElement;
        root.setAttribute('data-theme', theme);
        this.meta('color-scheme', theme);
        this.meta('theme-color', THEME_BACKGROUND[theme]);
    }

    private meta(name: string, content: string): void {
        let el = document.head.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
        if (!el) {
            el = document.createElement('meta');
            el.name = name;
            document.head.appendChild(el);
        }
        el.content = content;
    }
}
