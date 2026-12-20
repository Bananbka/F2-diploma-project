import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

/**
 * The Mess&Gags mark (variant 19a, transparent). Decorative by default — next to a heading or a
 * wordmark the image adds nothing for a screen reader; pass `[decorative]="false"` when it stands
 * alone, and it becomes `role="img"` labelled "Mess&Gags".
 */
@Component({
    selector: 'app-brand-mark',
    template: `
        <img
            src="/logo/mark.svg"
            [attr.width]="size()"
            [attr.height]="size()"
            [attr.alt]="isDecorative() ? '' : label()"
            [attr.role]="isDecorative() ? 'presentation' : 'img'"
            [attr.aria-hidden]="isDecorative() ? 'true' : null"
            draggable="false"
        />
        @if (wordmark()) {
            <span class="wordmark">Mess&amp;Gags</span>
        }
    `,
    styles: `
        :host {
            display: inline-flex;
            flex-shrink: 0;
            align-items: center;
            line-height: 0;
        }

        /* Kit .mg-logo: the mark and the Unbounded wordmark side by side. */
        .wordmark {
            margin-left: 0.625rem;
            color: var(--foreground);
            font-family: var(--font-brand);
            font-size: 1.125rem;
            font-weight: 600;
            letter-spacing: -0.01em;
            line-height: 1.2;
        }

        img {
            display: block;
            user-select: none;
        }
    `,
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BrandMarkComponent {
    /** Edge length in CSS pixels. The mark's canvas is square; below 16px it stops reading. */
    readonly size = input(36);
    /**
     * `decorative` and `label` only matter when `wordmark` is false: with the wordmark shown the name is
     * already real text beside the mark, so the image is always hidden from assistive tech to avoid
     * announcing it twice.
     */
    readonly decorative = input(true);
    /** Shows the "Mess&Gags" wordmark beside the mark (auth screens). The mark itself stays decorative. */
    readonly wordmark = input(false);
    readonly label = input('Mess&Gags');

    /** With the wordmark shown the name is already text beside the mark, so the image is always decorative. */
    protected readonly isDecorative = computed(() => this.decorative() || this.wordmark());
}
