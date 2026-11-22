import { DestroyRef, Directive, ElementRef, inject, output } from '@angular/core';

/** How long a finger must stay down before it counts as a press-and-hold. */
export const LONG_PRESS_MS = 450;
/** A finger that travels further than this is scrolling, not pressing. */
export const LONG_PRESS_SLOP_PX = 10;
/** The click that ends a long press is swallowed for at most this long if it never arrives. */
const SWALLOW_CLICK_MS = 1000;

/** Controls whose own press-and-hold (caret, selection, link preview) is the useful one. */
export const NATIVE_PRESS_TARGETS = 'input, textarea, select, a[href], [contenteditable=""], [contenteditable="true"]';

export interface LongPressEvent {
    x: number;
    y: number;
    /** The element the finger went down on, for the handler to look inside (a sticker, a link). */
    target: EventTarget | null;
}

/**
 * Touch press-and-hold, the touch equivalent of right-click and of every hover-only control.
 *
 * Emits `longPress` after {@link LONG_PRESS_MS} of a finger or pen held on the host, and abandons the
 * press when the finger moves more than {@link LONG_PRESS_SLOP_PX} (it is a scroll), lifts, leaves or is
 * cancelled. The click that ends a successful press is swallowed in the capture phase, so the row
 * underneath does not also react to the lift.
 *
 * A mouse never triggers it: that has right-click, and a held mouse button is a drag or a selection.
 * Presses that start on a field or link are left to the browser. The host is marked `data-long-press`,
 * which the global stylesheet uses to switch off the browser's own callout and text selection under the
 * finger on touch screens, and that is the only place that matters: without it iOS and Android would
 * raise their own sheet and start selecting a word alongside the app's.
 *
 * Keyboard users have the Menu key / Shift+F10 and the focusable buttons; this directive adds nothing
 * for them on purpose.
 */
@Directive({
    selector: '[appLongPress]',
    host: {
        'data-long-press': '',
        '(pointerdown)': 'onPointerDown($event)',
        '(pointermove)': 'onPointerMove($event)',
        '(pointerup)': 'cancel()',
        '(pointercancel)': 'cancel()',
        '(pointerleave)': 'cancel()',
    },
})
export class LongPressDirective {
    private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

    readonly longPress = output<LongPressEvent>();

    private timer: ReturnType<typeof setTimeout> | null = null;
    private origin: { x: number; y: number } | null = null;
    private swallowClick = false;
    private swallowTimer: ReturnType<typeof setTimeout> | null = null;

    constructor() {
        const element = this.host.nativeElement;
        const onClick = (event: MouseEvent) => {
            if (this.swallowClick) {
                this.swallowClick = false;
                event.preventDefault();
                event.stopImmediatePropagation();
            }
        };
        element.addEventListener('click', onClick, true);
        inject(DestroyRef).onDestroy(() => {
            this.cancel();
            element.removeEventListener('click', onClick, true);
            if (this.swallowTimer) {
                clearTimeout(this.swallowTimer);
            }
        });
    }

    onPointerDown(event: PointerEvent): void {
        this.cancel();
        const touch = event.pointerType === 'touch' || event.pointerType === 'pen';
        const target = event.target instanceof Element ? event.target : null;
        if (
            !touch ||
            event.defaultPrevented ||
            (target && this.host.nativeElement.contains(target.closest(NATIVE_PRESS_TARGETS)))
        ) {
            return;
        }
        const origin = { x: event.clientX, y: event.clientY };
        this.origin = origin;
        this.timer = setTimeout(() => {
            this.timer = null;
            this.origin = null;
            this.swallowClick = true;
            if (this.swallowTimer) {
                clearTimeout(this.swallowTimer);
            }
            // If the lift never produces a click, do not leave the flag armed for a real one.
            this.swallowTimer = setTimeout(() => (this.swallowClick = false), SWALLOW_CLICK_MS);
            this.longPress.emit({ ...origin, target: event.target });
        }, LONG_PRESS_MS);
    }

    onPointerMove(event: PointerEvent): void {
        const origin = this.origin;
        if (
            this.timer &&
            origin &&
            Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > LONG_PRESS_SLOP_PX
        ) {
            this.cancel();
        }
    }

    cancel(): void {
        if (this.timer) {
            clearTimeout(this.timer);
        }
        this.timer = null;
        this.origin = null;
    }
}
