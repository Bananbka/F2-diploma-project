import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { RouterLink } from '@angular/router';

import { LEGAL_EFFECTIVE_DATE, LEGAL_VERSION, MINIMUM_AGE } from '../../core/legal/legal-version';
import { LegalShellComponent } from './legal-shell.component';

/**
 * The public Terms of Use (`/terms`). Plain and short on purpose, and written against what the
 * service can actually do: where it cannot see something (the content of an encrypted chat), the
 * text says so rather than promising moderation it cannot perform. Names and the governing law are
 * visible placeholders until the operator fills them in.
 */
@Component({
    selector: 'app-terms',
    imports: [RouterLink, LegalShellComponent],
    templateUrl: './terms.component.html',
    styleUrl: './terms.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TermsComponent {
    readonly version = LEGAL_VERSION;
    readonly effective = LEGAL_EFFECTIVE_DATE;
    readonly minimumAge = MINIMUM_AGE;

    constructor() {
        inject(Title).setTitle('Terms of Use · Mess&Gags');
    }
}
