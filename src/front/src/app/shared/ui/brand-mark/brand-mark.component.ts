import { ChangeDetectionStrategy, Component, input } from '@angular/core';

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
            [attr.alt]="decorative() ? '' : label()"
            [attr.role]="decorative() ? 'presentation' : 'img'"
            [attr.aria-hidden]="decorative() ? 'true' : null"
            draggable="false"
        />
    `,
    styles: `
        :host {
            display: inline-flex;
            flex-shrink: 0;
            line-height: 0;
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
    readonly decorative = input(true);
    readonly label = input('Mess&Gags');
}
