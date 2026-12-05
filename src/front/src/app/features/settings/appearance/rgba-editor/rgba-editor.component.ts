import { ChangeDetectionStrategy, Component, computed, DestroyRef, inject, input, output, signal } from '@angular/core';

import { formatColor, parseColor, Rgba, rgbToHex } from '../../../../core/models/rgba-color';
import { clamp01, hexToHsv, Hsv, hsvToHex } from '../../../../shared/ui/color-picker/color-utils';

let nextId = 0;

type DragKind = 'square' | 'hue';

/**
 * A colour picker with one opacity control, for one bubble colour: a saturation/brightness square,
 * a hue slider, an opacity slider over a checkerboard with its percentage, and the eight-digit hex
 * field, all kept in step. There are deliberately no red/green/blue controls.
 *
 * Opacity is shown as a percentage but kept as a byte, so the hex round-trips exactly. The editor
 * emits the whole colour (`#rrggbb` when opaque, `#rrggbbaa` otherwise); the parent owns the value.
 * The hue and saturation the user dragged to are remembered locally, because a grey or a fully
 * transparent colour cannot be turned back into them.
 */
@Component({
    selector: 'app-rgba-editor',
    templateUrl: './rgba-editor.component.html',
    styleUrl: './rgba-editor.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RgbaEditorComponent {
    /** Names the group and every control in it, e.g. "Your bubble". */
    readonly label = input.required<string>();
    /** The colour in use, or null while the default applies. */
    readonly color = input<string | null>(null);
    /** What the picker shows while the default is in use. */
    readonly fallback = input.required<string>();
    /** A readability warning from the parent, which knows the chat background. */
    readonly warning = input<string | null>(null);

    readonly colorChange = output<string>();
    readonly reset = output<void>();

    readonly uid = `rgba-${nextId++}`;
    private readonly draft = signal<string | null>(null);
    readonly hexInvalid = signal(false);

    /** What the user last set here, so a hue survives a colour that no longer encodes it. */
    private readonly local = signal<{ hsv: Hsv; color: string } | null>(null);
    private dragTarget: { element: HTMLElement; pointerId: number; kind: DragKind } | null = null;

    readonly rgba = computed<Rgba>(
        () => parseColor(this.color()) ?? parseColor(this.fallback()) ?? { r: 0, g: 0, b: 0, a: 255 }
    );
    readonly shown = computed(() => formatColor(this.rgba()));
    readonly hex = computed(() => this.draft() ?? this.shown());
    readonly isDefault = computed(() => this.color() === null);
    readonly alpha = computed(() => this.rgba().a);
    readonly percent = computed(() => Math.round((this.alpha() / 255) * 100));

    readonly hsv = computed<Hsv>(() => {
        const mine = this.local();
        return mine && mine.color === this.shown() ? mine.hsv : hexToHsv(rgbToHex(this.rgba()));
    });
    /** The opaque colour the square and hue currently describe. */
    readonly opaque = computed(() => hsvToHex(this.hsv()));
    readonly hueDeg = computed(() => Math.round(this.hsv().h));
    readonly hueColor =computed(() => `hsl(${this.hsv().h} 100% 50%)`);
    readonly alphaTrack = computed(() => `linear-gradient(to right, transparent, ${this.opaque()})`);

    constructor() {
        inject(DestroyRef).onDestroy(() => this.endDrag());
    }

    private apply(hsv: Hsv, a: number): void {
        const rgb = parseColor(hsvToHex(hsv))!;
        const next = formatColor({ ...rgb, a });
        this.local.set({ hsv, color: next });
        this.draft.set(null);
        this.hexInvalid.set(false);
        this.colorChange.emit(next);
    }

    startDrag(event: PointerEvent, kind: DragKind): void {
        const element = event.currentTarget as HTMLElement;
        this.endDrag();
        try {
            element.setPointerCapture(event.pointerId);
        } catch {
            // A synthetic event or a pointer already gone: dragging still works without capture.
        }
        this.dragTarget = { element, pointerId: event.pointerId, kind };
        element.focus();
        this.dragTo(event);
    }

    dragTo(event: PointerEvent): void {
        const drag = this.dragTarget;
        if (!drag || event.pointerId !== drag.pointerId) {
            return;
        }
        const rect = drag.element.getBoundingClientRect();
        const x = clamp01(rect.width ? (event.clientX - rect.left) / rect.width : 0);
        const y = clamp01(rect.height ? (event.clientY - rect.top) / rect.height : 0);
        const current = this.hsv();
        this.apply(drag.kind === 'square' ? { ...current, s: x, v: 1 - y } : { ...current, h: x * 360 }, this.alpha());
    }

    /** The single exit for a drag: up, cancel, lost capture and destroy all land here. */
    endDrag(): void {
        const drag = this.dragTarget;
        this.dragTarget = null;
        if (drag) {
            try {
                drag.element.releasePointerCapture(drag.pointerId);
            } catch {
                // Already released.
            }
        }
    }

    squareKey(event: KeyboardEvent): void {
        const step = event.shiftKey ? 0.1 : 0.02;
        const { s, v } = this.hsv();
        let next: Partial<Hsv> | null = null;
        switch (event.key) {
            case 'ArrowLeft':
                next = { s: clamp01(s - step) };
                break;
            case 'ArrowRight':
                next = { s: clamp01(s + step) };
                break;
            case 'ArrowUp':
                next = { v: clamp01(v + step) };
                break;
            case 'ArrowDown':
                next = { v: clamp01(v - step) };
                break;
        }
        if (next) {
            event.preventDefault();
            this.apply({ ...this.hsv(), ...next }, this.alpha());
        }
    }

    hueKey(event: KeyboardEvent): void {
        const step = event.shiftKey ? 10 : 1;
        let delta = 0;
        if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
            delta = -step;
        } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
            delta = step;
        }
        if (delta) {
            event.preventDefault();
            const h = Math.min(360, Math.max(0, this.hsv().h + delta));
            this.apply({ ...this.hsv(), h }, this.alpha());
        }
    }

    /** Opacity in percent, from the slider or the number field. */
    setOpacity(raw: string | number): void {
        const n = Number(raw);
        if (raw === '' || !Number.isFinite(n)) {
            return;
        }
        this.apply(this.hsv(), Math.round((Math.min(100, Math.max(0, n)) / 100) * 255));
    }

    onHexInput(raw: string): void {
        this.draft.set(raw);
        const text = raw.trim();
        const parsed = parseColor(text.startsWith('#') ? text : `#${text}`);
        this.hexInvalid.set(!parsed);
        if (parsed) {
            this.local.set({ hsv: hexToHsv(rgbToHex(parsed)), color: formatColor(parsed) });
            this.colorChange.emit(formatColor(parsed));
        }
    }

    /** Leaving the field settles on the real value, so a half-typed code never lingers. */
    onHexBlur(): void {
        this.draft.set(null);
        this.hexInvalid.set(false);
    }

    pct(n: number): number {
        return Math.round(n * 100);
    }

    clear(): void {
        this.draft.set(null);
        this.hexInvalid.set(false);
        this.local.set(null);
        this.reset.emit();
    }
}
