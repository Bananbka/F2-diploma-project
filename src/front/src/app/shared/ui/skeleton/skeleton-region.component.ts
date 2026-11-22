import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

/**
 * The loading container that wraps a group of `<app-skeleton>` shapes.
 *
 * It owns the accessibility contract (`aria-busy`, one visually hidden announcement) and the
 * grace period: the region is rendered at once but stays fully transparent for `delay` ms, so a
 * response that lands quickly never flashes a skeleton. The delay is a CSS animation delay rather
 * than a timer, which keeps it free of change-detection and test-clock concerns.
 *
 * Use it only for the loading state. Errors and empty results are separate states and must not be
 * rendered as a skeleton.
 */
@Component({
    selector: 'app-skeleton-region',
    template: `
        <ng-content />
        <span class="sr-only">{{ label() }}</span>
    `,
    styleUrl: './skeleton-region.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: {
        role: 'status',
        'aria-busy': 'true',
        '[style.--skeleton-delay]': 'delayCss()',
    },
})
export class SkeletonRegionComponent {
    /** Milliseconds before the skeleton becomes visible. */
    readonly delay = input(150);
    /** The announcement for screen readers. */
    readonly label = input('Loading…');

    protected readonly delayCss = computed(() => `${Math.max(0, this.delay())}ms`);
}
