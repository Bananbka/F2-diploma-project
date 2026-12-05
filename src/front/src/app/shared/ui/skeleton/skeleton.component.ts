import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

export type SkeletonShape = 'line' | 'circle' | 'rect' | 'bubble';

const DEFAULTS: Record<SkeletonShape, { width: string; height: string }> = {
    line: { width: '100%', height: '0.625rem' },
    circle: { width: '2.5rem', height: '2.5rem' },
    rect: { width: '100%', height: '4rem' },
    bubble: { width: '60%', height: '2.5rem' },
};

/** A bare number means px; a string is passed through, so `var(--x)` and `rem` both work. */
function toCss(value: string | number | null | undefined, fallback: string): string {
    if (value === null || value === undefined || value === '') {
        return fallback;
    }
    return typeof value === 'number' ? `${value}px` : value;
}

/**
 * One neutral placeholder shape. Always `aria-hidden`: it carries no information, the surrounding
 * `<app-skeleton-region>` announces the loading state once instead.
 *
 * It is deliberately never text-shaped for message content — a skeleton must not be mistaken for a
 * decrypted message (docs/ui-states.md).
 *
 * `shape="line"` with `lines > 1` stacks lines, the last one shorter, like a paragraph.
 * `align="end"` pushes a bubble to the right for the sent side of a conversation.
 * Dimensions should be the final element's own sizes (reuse its CSS variables) so nothing shifts
 * when the data arrives.
 */
@Component({
    selector: 'app-skeleton',
    template: `
        @for (line of lineIndexes(); track line) {
            <span
                class="bar"
                [style.width]="line === lastLine() && lines() > 1 ? '60%' : null"
            ></span>
        }
    `,
    styleUrl: './skeleton.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: {
        'aria-hidden': 'true',
        '[class]': '"shape-" + shape() + (align() === "end" ? " is-end" : "")',
        '[style.width]': 'cssWidth()',
        '[style.height]': 'cssHeight()',
        '[style.--skeleton-line-height]': 'lineHeight()',
    },
})
export class SkeletonComponent {
    readonly shape = input<SkeletonShape>('line');
    readonly width = input<string | number | null>(null);
    readonly height = input<string | number | null>(null);
    /** Only meaningful for `line`. */
    readonly lines = input(1);
    readonly align = input<'start' | 'end'>('start');

    protected readonly lineIndexes = computed(() => {
        const count = this.shape() === 'line' ? Math.max(1, Math.floor(this.lines())) : 1;
        return Array.from({ length: count }, (_, i) => i);
    });
    protected readonly lastLine = computed(() => this.lineIndexes().length - 1);

    protected readonly cssWidth = computed(() => toCss(this.width(), DEFAULTS[this.shape()].width));
    /** A multi-line block sizes itself from its lines, so only a single shape pins a host height. */
    protected readonly cssHeight = computed(() =>
        this.shape() === 'line' ? null : toCss(this.height(), DEFAULTS[this.shape()].height)
    );
    /** Line thickness, applied through a variable the bars read. */
    protected readonly lineHeight = computed(() => toCss(this.height(), DEFAULTS.line.height));
}
