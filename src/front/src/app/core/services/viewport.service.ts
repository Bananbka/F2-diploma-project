import { DOCUMENT } from '@angular/common';
import { DestroyRef, inject, Injectable, signal } from '@angular/core';

/** An inset smaller than this is browser chrome (an address bar sliding away), not a keyboard. */
export const KEYBOARD_MIN_INSET_PX = 120;

export interface ViewportMetrics {
    /** Height of the part of the page the user can actually see, in px. */
    height: number;
    /** Height of the on-screen keyboard (or anything else covering the bottom of the layout), in px. */
    keyboardInset: number;
    keyboardOpen: boolean;
}

/**
 * Derives the metrics from `visualViewport`.
 *
 * The visual viewport shrinks when the keyboard opens even where the layout viewport does not
 * (iOS Safari, and Chromium without `interactive-widget=resizes-content`); where the layout viewport
 * shrinks too the inset comes out as zero and only `height` is used. Returns null while the user is
 * pinch-zooming, because zoom also shrinks the visual viewport and is not a reason to resize the app.
 */
export function measureViewport(
    visual: { height: number; offsetTop: number; scale: number },
    layoutHeight: number
): ViewportMetrics | null {
    if (visual.scale > 1.01) {
        return null;
    }
    const inset = Math.max(0, Math.round(layoutHeight - visual.height - visual.offsetTop));
    const keyboardOpen = inset >= KEYBOARD_MIN_INSET_PX;
    return {
        height: Math.round(visual.height),
        keyboardInset: keyboardOpen ? inset : 0,
        keyboardOpen,
    };
}

/**
 * Publishes the visible viewport as CSS custom properties on the document element:
 *
 *  - `--app-height`: the visible height, which the app's root uses instead of `100vh` (that is the
 *    height *behind* the keyboard on iOS);
 *  - `--keyboard-inset`: how much of the layout the keyboard covers;
 *  - `--keyboard-open`: 0 or 1, for `calc()` (the home-indicator safe area is not wanted above a keyboard).
 *
 * Nothing is set until `visualViewport` reports something usable, so the `100dvh` fallbacks in the
 * stylesheets apply in browsers and test runners without it.
 */
@Injectable({ providedIn: 'root' })
export class ViewportService {
    private readonly document = inject(DOCUMENT);
    private readonly destroyRef = inject(DestroyRef);

    private started = false;

    readonly keyboardOpen = signal(false);
    readonly keyboardInset = signal(0);

    start(): void {
        const view = this.document.defaultView;
        const visual = view?.visualViewport;
        if (this.started || !view || !visual) {
            return;
        }
        this.started = true;

        const update = () => {
            const metrics = measureViewport(visual, this.document.documentElement.clientHeight);
            if (metrics) {
                this.apply(metrics);
            }
        };
        visual.addEventListener('resize', update);
        visual.addEventListener('scroll', update);
        update();
        this.destroyRef.onDestroy(() => {
            visual.removeEventListener('resize', update);
            visual.removeEventListener('scroll', update);
            for (const name of ['--app-height', '--keyboard-inset', '--keyboard-open']) {
                this.document.documentElement.style.removeProperty(name);
            }
        });
    }

    private apply(metrics: ViewportMetrics): void {
        const style = this.document.documentElement.style;
        style.setProperty('--app-height', `${metrics.height}px`);
        style.setProperty('--keyboard-inset', `${metrics.keyboardInset}px`);
        style.setProperty('--keyboard-open', metrics.keyboardOpen ? '1' : '0');
        this.keyboardOpen.set(metrics.keyboardOpen);
        this.keyboardInset.set(metrics.keyboardInset);
        // iOS scrolls the (non-scrollable) page to bring a focused field above the keyboard; the app is
        // sized to the visible area instead, so put the page back where the layout expects it.
        if (metrics.keyboardOpen && this.document.defaultView && this.document.defaultView.scrollY !== 0) {
            this.document.defaultView.scrollTo(0, 0);
        }
    }
}
