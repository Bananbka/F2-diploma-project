import {
    ChangeDetectionStrategy,
    Component,
    computed,
    effect,
    ElementRef,
    inject,
    signal,
    untracked,
    viewChild,
} from '@angular/core';
import { ChevronLeft, ChevronRight, Download, LucideAngularModule, Minus, Plus, X } from 'lucide-angular';

import { DismissOnEscapeDirective } from '../../../shared/ui/dismiss/dismiss-on-escape.directive';
import { trapTab } from '../../../shared/ui/focus-trap';
import { canHaveAlpha, MediaViewerService } from './media-viewer.service';

export const ZOOM_MIN = 1;
export const ZOOM_MAX = 5;
/** A press that travels further than this is a drag, not a click. */
export const CLICK_SLOP_PX = 5;
/** Horizontal travel of a one-finger swipe that turns to the next or previous picture. */
export const SWIPE_NAVIGATE_PX = 60;
/** Downward travel of a one-finger swipe that closes the viewer. */
export const SWIPE_CLOSE_PX = 90;
/** Two taps this close in time and place are a double tap. */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP_PX = 40;
const ZOOM_STEP = 0.5;

const clampZoom = (z: number): number => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));

/**
 * Full-screen viewer for the pictures in a chat. Shows the blob a bubble already decrypted, with
 * zoom (wheel, double-click, +/- and keys), drag-to-pan while zoomed, previous/next through the
 * chat's media, and a download of the original file. Escape goes through the dismiss stack.
 *
 * Touch: pinch to zoom, double-tap to zoom in and out, drag to pan while zoomed, and at rest a swipe
 * left or right steps through the pictures and a swipe down closes. The picture follows the finger
 * during a swipe and snaps back when it is not far enough.
 */
@Component({
    selector: 'app-media-viewer',
    imports: [LucideAngularModule, DismissOnEscapeDirective],
    templateUrl: './media-viewer.component.html',
    styleUrl: './media-viewer.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MediaViewerComponent {
    protected readonly viewer = inject(MediaViewerService);
    private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

    readonly item = this.viewer.item;
    readonly count = computed(() => this.viewer.items().length);
    readonly position = computed(() => this.viewer.index() + 1);
    readonly hasPrev = computed(() => this.viewer.index() > 0);
    readonly hasNext = computed(() => this.viewer.index() < this.count() - 1);
    readonly alpha = computed(() => canHaveAlpha(this.item()?.contentType ?? ''));

    readonly zoom = signal(1);
    readonly panX = signal(0);
    readonly panY = signal(0);
    readonly transform = computed(() => `translate(${this.panX()}px, ${this.panY()}px) scale(${this.zoom()})`);

    readonly closeIcon = X;
    readonly prevIcon = ChevronLeft;
    readonly nextIcon = ChevronRight;
    readonly plusIcon = Plus;
    readonly minusIcon = Minus;
    readonly downloadIcon = Download;

    private readonly dialog = viewChild<ElementRef<HTMLElement>>('dialog');
    private opener: HTMLElement | null = null;
    private press: { target: EventTarget | null; x: number; y: number; moved: boolean } | null = null;
    private drag: { id: number; x: number; y: number; px: number; py: number } | null = null;

    /** Every finger currently down on the stage, for pinch. */
    private readonly pointers = new Map<number, { x: number; y: number }>();
    private pinch: { distance: number; zoom: number } | null = null;
    private swipe: { id: number; x: number; y: number } | null = null;
    private lastTap: { at: number; x: number; y: number } | null = null;
    private lastDoubleTapAt = -Infinity;
    /** True while a one-finger swipe at rest is moving the picture, so it follows without easing. */
    readonly swiping = signal(false);

    constructor() {
        // The viewer is always mounted but its dialog only exists while a picture is open, so the
        // element is optional: a required query read before the first open threw NG0951 on every
        // entry to the chat shell. Focus follows the dialog appearing.
        // and returns to whatever opened the viewer when the dialog goes away.
        effect(() => {
            const element = this.dialog()?.nativeElement;
            untracked(() => {
                if (element) {
                    const active = document.activeElement;
                    this.opener = active instanceof HTMLElement && active !== document.body ? active : null;
                    element.focus();
                } else if (this.opener) {
                    const target = this.opener;
                    this.opener = null;
                    if (target.isConnected) {
                        target.focus();
                    }
                }
            });
        });
        // A different picture starts fitted.
        effect(() => {
            this.item();
            this.resetView();
        });
    }

    resetView(): void {
        this.zoom.set(1);
        this.panX.set(0);
        this.panY.set(0);
    }

    setZoom(value: number): void {
        const next = clampZoom(value);
        this.zoom.set(next);
        if (next === 1) {
            this.panX.set(0);
            this.panY.set(0);
        }
    }

    zoomIn(): void {
        this.setZoom(this.zoom() + ZOOM_STEP);
    }

    zoomOut(): void {
        this.setZoom(this.zoom() - ZOOM_STEP);
    }

    onWheel(event: WheelEvent): void {
        event.preventDefault();
        this.setZoom(this.zoom() + (event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP));
    }

    toggleZoom(): void {
        this.setZoom(this.zoom() > 1 ? 1 : 2.5);
    }

    /** The mouse's double-click. A touch double tap is handled below and also raises one on some browsers. */
    onDoubleClick(): void {
        if (Date.now() - this.lastDoubleTapAt < 600) {
            return;
        }
        this.toggleZoom();
    }

    prev(): void {
        this.viewer.step(-1);
    }

    next(): void {
        this.viewer.step(1);
    }

    close(): void {
        this.endDrag();
        this.pointers.clear();
        this.pinch = null;
        this.swipe = null;
        this.swiping.set(false);
        this.viewer.close();
    }

    onKeydown(event: KeyboardEvent): void {
        switch (event.key) {
            case 'ArrowLeft':
                event.preventDefault();
                this.prev();
                return;
            case 'ArrowRight':
                event.preventDefault();
                this.next();
                return;
            case '+':
            case '=':
                event.preventDefault();
                this.zoomIn();
                return;
            case '-':
                event.preventDefault();
                this.zoomOut();
                return;
            case '0':
                event.preventDefault();
                this.resetView();
                return;
        }
        trapTab(event, this.host.nativeElement);
    }

    // --- pan while zoomed -------------------------------------------------------------------------

    /** A click on the backdrop closes only if it is a genuine one: it began there and did not drag. */
    onStageClick(event: MouseEvent): void {
        const press = this.press;
        this.press = null;
        if (event.target !== event.currentTarget) {
            return;
        }
        // No recorded press (keyboard or synthetic click) counts as genuine.
        if (press && (press.target !== event.currentTarget || press.moved)) {
            return;
        }
        this.close();
    }

    startPan(event: PointerEvent): void {
        this.press = { target: event.target, x: event.clientX, y: event.clientY, moved: false };
        this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

        if (this.pointers.size === 2) {
            // A second finger turns whatever the first was doing into a pinch.
            this.endDrag();
            this.swipe = null;
            this.swiping.set(false);
            if (this.zoom() <= 1) {
                this.panX.set(0);
                this.panY.set(0);
            }
            this.pinch = { distance: this.fingerDistance(), zoom: this.zoom() };
            this.press.moved = true;
            return;
        }
        if (this.zoom() <= 1) {
            if (event.pointerType === 'touch' || event.pointerType === 'pen') {
                this.swipe = { id: event.pointerId, x: event.clientX, y: event.clientY };
            }
            return;
        }
        const stage = event.currentTarget as HTMLElement;
        this.endDrag();
        try {
            stage.setPointerCapture(event.pointerId);
        } catch {
            // Synthetic pointer: panning still works without capture.
        }
        this.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, px: this.panX(), py: this.panY() };
    }

    pan(event: PointerEvent): void {
        const press = this.press;
        if (this.pointers.has(event.pointerId)) {
            this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        }
        if (this.pinch) {
            if (this.pinch.distance > 0) {
                this.setZoom((this.pinch.zoom * this.fingerDistance()) / this.pinch.distance);
            }
            return;
        }
        if (press && !press.moved && Math.hypot(event.clientX - press.x, event.clientY - press.y) > CLICK_SLOP_PX) {
            press.moved = true;
        }
        const swipe = this.swipe;
        if (swipe && swipe.id === event.pointerId && press?.moved) {
            this.swiping.set(true);
            this.panX.set(event.clientX - swipe.x);
            this.panY.set(event.clientY - swipe.y);
            return;
        }
        const drag = this.drag;
        if (!drag || event.pointerId !== drag.id) {
            return;
        }
        this.panX.set(drag.px + event.clientX - drag.x);
        this.panY.set(drag.py + event.clientY - drag.y);
    }

    /** A finger lifted or the gesture was cancelled: finish a pinch, a swipe or a tap. */
    release(event: PointerEvent): void {
        const lifted = event.type === 'pointerup';
        const press = this.press;
        const wasPinch = this.pinch !== null;
        this.pointers.delete(event.pointerId);

        if (this.pinch && this.pointers.size < 2) {
            this.pinch = null;
            // Pinched out to nothing: land exactly on the fitted picture.
            if (this.zoom() < 1.05) {
                this.setZoom(1);
            }
        }

        const swipe = this.swipe;
        if (swipe && swipe.id === event.pointerId) {
            this.swipe = null;
            if (this.swiping()) {
                this.swiping.set(false);
                this.panX.set(0);
                this.panY.set(0);
                if (lifted) {
                    this.completeSwipe(event.clientX - swipe.x, event.clientY - swipe.y);
                }
                this.endDrag();
                return;
            }
        }

        if (lifted && !wasPinch && press && !press.moved && (event.pointerType === 'touch' || event.pointerType === 'pen')) {
            this.registerTap(event);
        }
        this.endDrag();
    }

    private completeSwipe(dx: number, dy: number): void {
        if (Math.abs(dx) >= SWIPE_NAVIGATE_PX && Math.abs(dx) > Math.abs(dy) * 1.5) {
            if (dx < 0) {
                this.next();
            } else {
                this.prev();
            }
        } else if (dy >= SWIPE_CLOSE_PX && dy > Math.abs(dx) * 1.5) {
            this.close();
        }
    }

    /** Two quick taps in the same place toggle the zoom; browsers do not raise `dblclick` for touch reliably. */
    private registerTap(event: PointerEvent): void {
        const now = Date.now();
        const last = this.lastTap;
        if (
            last &&
            now - last.at < DOUBLE_TAP_MS &&
            Math.hypot(event.clientX - last.x, event.clientY - last.y) < DOUBLE_TAP_SLOP_PX
        ) {
            this.lastTap = null;
            this.lastDoubleTapAt = now;
            this.toggleZoom();
            return;
        }
        this.lastTap = { at: now, x: event.clientX, y: event.clientY };
    }

    private fingerDistance(): number {
        const [a, b] = [...this.pointers.values()];
        return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
    }

    /** The one exit for a drag: up, cancel, lost capture, close and destroy all end here. */
    endDrag(): void {
        this.drag = null;
    }
}
