import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import { BrandMarkComponent } from '../brand-mark/brand-mark.component';

/**
 * Mark plus the "Mess&Gags" wordmark, as in the design's lockup: Unbounded 600, the ampersand in
 * the accent violet. The text is real text, so it is what a screen reader announces; the mark
 * beside it is decorative.
 */
@Component({
    selector: 'app-brand-logo',
    imports: [BrandMarkComponent],
    template: `
        <app-brand-mark [size]="size()" />
        <span class="wordmark">Mess<span class="amp">&amp;</span>Gags</span>
    `,
    styles: `
        :host {
            display: inline-flex;
            align-items: center;
            gap: 0.625rem;
        }

        .wordmark {
            color: var(--foreground);
            font-family: var(--font-brand);
            font-size: 1.125rem;
            font-weight: 600;
            letter-spacing: -0.01em;
            white-space: nowrap;
        }

        .amp {
            color: var(--brand-accent);
        }
    `,
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BrandLogoComponent {
    readonly size = input(36);
}
