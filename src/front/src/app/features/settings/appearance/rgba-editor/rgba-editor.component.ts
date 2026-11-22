import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';

import { formatColor, parseColor, Rgba } from '../../../../core/models/rgba-color';

type ChannelKey = 'r' | 'g' | 'b' | 'a';

interface ChannelView {
    key: ChannelKey;
    label: string;
    name: string;
    max: number;
    value: number;
    unit: string;
    /** Track gradient, so a slider shows what moving it does. */
    track: string;
}

let nextId = 0;

/**
 * Red, green, blue and alpha as sliders with number fields, plus the eight-digit hex form, for one
 * bubble colour. Alpha is shown as a percentage but kept as a byte, so the hex round-trips exactly.
 * It emits the whole colour (`#rrggbb` when opaque, `#rrggbbaa` otherwise); the parent owns the value.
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
    /** What the sliders show while the default is in use. */
    readonly fallback = input.required<string>();
    /** A readability warning from the parent, which knows the chat background. */
    readonly warning = input<string | null>(null);

    readonly colorChange = output<string>();
    readonly reset = output<void>();

    readonly uid = `rgba-${nextId++}`;
    private readonly draft = signal<string | null>(null);
    readonly hexInvalid = signal(false);

    readonly rgba = computed<Rgba>(
        () => parseColor(this.color()) ?? parseColor(this.fallback()) ?? { r: 0, g: 0, b: 0, a: 255 }
    );
    readonly hex = computed(() => this.draft() ?? formatColor(this.rgba()));
    readonly shown = computed(() => formatColor(this.rgba()));
    readonly isDefault = computed(() => this.color() === null);

    readonly channels = computed<ChannelView[]>(() => {
        const c = this.rgba();
        const rgb = (r: number, g: number, b: number): string => `rgb(${r} ${g} ${b})`;
        return [
            {
                key: 'r',
                label: 'R',
                name: 'Red',
                max: 255,
                value: c.r,
                unit: '',
                track: `linear-gradient(to right, ${rgb(0, c.g, c.b)}, ${rgb(255, c.g, c.b)})`,
            },
            {
                key: 'g',
                label: 'G',
                name: 'Green',
                max: 255,
                value: c.g,
                unit: '',
                track: `linear-gradient(to right, ${rgb(c.r, 0, c.b)}, ${rgb(c.r, 255, c.b)})`,
            },
            {
                key: 'b',
                label: 'B',
                name: 'Blue',
                max: 255,
                value: c.b,
                unit: '',
                track: `linear-gradient(to right, ${rgb(c.r, c.g, 0)}, ${rgb(c.r, c.g, 255)})`,
            },
            {
                key: 'a',
                label: 'A',
                name: 'Opacity',
                max: 100,
                value: Math.round((c.a / 255) * 100),
                unit: '%',
                track: `linear-gradient(to right, rgb(${c.r} ${c.g} ${c.b} / 0), rgb(${c.r} ${c.g} ${c.b} / 1))`,
            },
        ];
    });

    setChannel(key: ChannelKey, raw: string | number): void {
        const n = Number(raw);
        if (raw === '' || !Number.isFinite(n)) {
            return;
        }
        const next = { ...this.rgba() };
        if (key === 'a') {
            next.a = Math.round((Math.min(100, Math.max(0, n)) / 100) * 255);
        } else {
            next[key] = Math.min(255, Math.max(0, Math.round(n)));
        }
        this.draft.set(null);
        this.hexInvalid.set(false);
        this.colorChange.emit(formatColor(next));
    }

    onHexInput(raw: string): void {
        this.draft.set(raw);
        const text = raw.trim();
        const parsed = parseColor(text.startsWith('#') ? text : `#${text}`);
        this.hexInvalid.set(!parsed);
        if (parsed) {
            this.colorChange.emit(formatColor(parsed));
        }
    }

    /** Leaving the field settles on the real value, so a half-typed code never lingers. */
    onHexBlur(): void {
        this.draft.set(null);
        this.hexInvalid.set(false);
    }

    clear(): void {
        this.draft.set(null);
        this.hexInvalid.set(false);
        this.reset.emit();
    }
}
