import { TestBed } from '@angular/core/testing';

import { parseThemeMode, THEME_STORAGE_KEY, ThemeService } from './theme.service';

class FakeQuery {
    private listeners = new Set<() => void>();
    constructor(public matches: boolean) {}
    addEventListener(_: string, fn: () => void): void {
        this.listeners.add(fn);
    }
    removeEventListener(_: string, fn: () => void): void {
        this.listeners.delete(fn);
    }
    flip(matches: boolean): void {
        this.matches = matches;
        this.listeners.forEach((fn) => fn());
    }
}

describe('ThemeService', () => {
    let query: FakeQuery;

    function create(systemDark: boolean, stored?: string): ThemeService {
        query = new FakeQuery(systemDark);
        spyOn(window, 'matchMedia').and.returnValue(query as unknown as MediaQueryList);
        if (stored !== undefined) {
            localStorage.setItem(THEME_STORAGE_KEY, stored);
        }
        return TestBed.inject(ThemeService);
    }

    const meta = (name: string) => document.head.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content;
    const attr = () => document.documentElement.getAttribute('data-theme');

    beforeEach(() => localStorage.removeItem(THEME_STORAGE_KEY));

    afterEach(() => {
        localStorage.removeItem(THEME_STORAGE_KEY);
        document.documentElement.removeAttribute('data-theme');
    });

    it('defaults to System and follows a dark device', () => {
        const theme = create(true);
        expect(theme.mode()).toBe('system');
        expect(theme.resolved()).toBe('dark');
        expect(attr()).toBe('dark');
    });

    it('follows a light device', () => {
        const theme = create(false);
        expect(theme.resolved()).toBe('light');
        expect(theme.backdrop()).toBe('#ffffff');
        expect(attr()).toBe('light');
    });

    it('reacts when the device switches while in System mode', () => {
        const theme = create(true);
        query.flip(false);
        expect(theme.resolved()).toBe('light');
        expect(attr()).toBe('light');
        expect(meta('theme-color')).toBe('#ffffff');
        expect(meta('color-scheme')).toBe('light');
    });

    it('ignores a device switch once a theme is chosen explicitly', () => {
        const theme = create(true);
        theme.setMode('dark');
        query.flip(false);
        expect(theme.resolved()).toBe('dark');
        expect(attr()).toBe('dark');
    });

    it('persists the choice per device and applies it', () => {
        const theme = create(true);
        theme.setMode('light');
        expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
        expect(theme.resolved()).toBe('light');
        expect(meta('theme-color')).toBe('#ffffff');
        theme.setMode('dark');
        expect(meta('theme-color')).toBe('#0a090d');
        expect(meta('color-scheme')).toBe('dark');
        expect(theme.backdrop()).toBe('#0a090d');
    });

    it('reads the saved choice on start', () => {
        const theme = create(false, 'dark');
        expect(theme.mode()).toBe('dark');
        expect(theme.resolved()).toBe('dark');
    });

    it('treats an unknown stored value as System', () => {
        expect(parseThemeMode('purple')).toBe('system');
        expect(parseThemeMode(null)).toBe('system');
        const theme = create(false, 'neon');
        expect(theme.mode()).toBe('system');
        expect(theme.resolved()).toBe('light');
    });
});
