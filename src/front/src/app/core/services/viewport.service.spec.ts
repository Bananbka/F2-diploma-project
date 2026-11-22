import { TestBed } from '@angular/core/testing';

import { KEYBOARD_MIN_INSET_PX, measureViewport, ViewportService } from './viewport.service';

describe('measureViewport', () => {
    it('reports no keyboard when the visual viewport fills the layout', () => {
        expect(measureViewport({ height: 800, offsetTop: 0, scale: 1 }, 800)).toEqual({
            height: 800,
            keyboardInset: 0,
            keyboardOpen: false,
        });
    });

    it('measures the keyboard as the part of the layout the visual viewport no longer covers', () => {
        const metrics = measureViewport({ height: 500, offsetTop: 0, scale: 1 }, 800);
        expect(metrics).toEqual({ height: 500, keyboardInset: 300, keyboardOpen: true });
    });

    it('does not count an offset page (iOS scrolls it above the keyboard) as extra keyboard', () => {
        const metrics = measureViewport({ height: 500, offsetTop: 100, scale: 1 }, 800);
        expect(metrics?.keyboardInset).toBe(200);
    });

    it('treats a small difference as browser chrome, not a keyboard', () => {
        const metrics = measureViewport({ height: 800 - (KEYBOARD_MIN_INSET_PX - 1), offsetTop: 0, scale: 1 }, 800);
        expect(metrics?.keyboardOpen).toBeFalse();
        expect(metrics?.keyboardInset).toBe(0);
    });

    it('ignores pinch-zoom, which also shrinks the visual viewport', () => {
        expect(measureViewport({ height: 300, offsetTop: 0, scale: 2 }, 800)).toBeNull();
    });
});

describe('ViewportService', () => {
    class FakeVisualViewport extends EventTarget {
        height = 800;
        offsetTop = 0;
        scale = 1;
    }

    const original = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    let fake: FakeVisualViewport;
    const root = document.documentElement;

    beforeEach(() => {
        // Other specs create the app root, which starts the real service on this same document.
        for (const name of ['--app-height', '--keyboard-inset', '--keyboard-open']) {
            root.style.removeProperty(name);
        }
        fake = new FakeVisualViewport();
        Object.defineProperty(window, 'visualViewport', { configurable: true, value: fake });
    });

    afterEach(() => {
        if (original) {
            Object.defineProperty(window, 'visualViewport', original);
        } else {
            delete (window as unknown as { visualViewport?: unknown }).visualViewport;
        }
        for (const name of ['--app-height', '--keyboard-inset', '--keyboard-open']) {
            root.style.removeProperty(name);
        }
    });

    it('publishes the visible height and follows the keyboard opening and closing', () => {
        fake.height = root.clientHeight;
        const service = TestBed.inject(ViewportService);
        service.start();

        expect(root.style.getPropertyValue('--app-height')).toBe(`${root.clientHeight}px`);
        expect(root.style.getPropertyValue('--keyboard-open')).toBe('0');
        expect(service.keyboardOpen()).toBeFalse();

        fake.height = root.clientHeight - 280;
        fake.dispatchEvent(new Event('resize'));
        expect(root.style.getPropertyValue('--app-height')).toBe(`${root.clientHeight - 280}px`);
        expect(root.style.getPropertyValue('--keyboard-inset')).toBe('280px');
        expect(root.style.getPropertyValue('--keyboard-open')).toBe('1');
        expect(service.keyboardOpen()).toBeTrue();
        expect(service.keyboardInset()).toBe(280);

        fake.height = root.clientHeight;
        fake.dispatchEvent(new Event('resize'));
        expect(root.style.getPropertyValue('--keyboard-open')).toBe('0');
        expect(service.keyboardOpen()).toBeFalse();
    });

    it('leaves the CSS fallbacks alone while the user is zoomed in', () => {
        fake.height = root.clientHeight;
        TestBed.inject(ViewportService).start();
        const before = root.style.getPropertyValue('--app-height');

        fake.scale = 2.5;
        fake.height = 200;
        fake.dispatchEvent(new Event('resize'));

        expect(root.style.getPropertyValue('--app-height')).toBe(before);
    });

    it('does nothing in a browser without visualViewport', () => {
        Object.defineProperty(window, 'visualViewport', { configurable: true, value: null });
        TestBed.inject(ViewportService).start();
        expect(root.style.getPropertyValue('--app-height')).toBe('');
    });
});
