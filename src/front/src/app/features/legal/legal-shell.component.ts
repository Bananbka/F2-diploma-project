import { ChangeDetectionStrategy, Component, computed, ElementRef, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { SessionService } from '../../core/services/session.service';
import { BrandLogoComponent } from '../../shared/ui/brand-logo/brand-logo.component';
import { SectionNavComponent } from './section-nav.component';

/**
 * The frame both legal pages share: the wordmark, a link to the other page, and the way back into
 * the app. Public on purpose. A person deciding whether to sign up must be able to read it first, and
 * a signed-in user reads it without losing their place (the links open it in the same tab).
 */
@Component({
    selector: 'app-legal-shell',
    imports: [RouterLink, BrandLogoComponent, SectionNavComponent],
    templateUrl: './legal-shell.component.html',
    styleUrl: './legal-shell.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LegalShellComponent {
    private readonly session = inject(SessionService);
    protected readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

    /** The page being shown, which decides which sibling link the header offers. */
    readonly page = input.required<'privacy' | 'terms'>();

    readonly signedIn = computed(() => this.session.user() !== null);
    readonly otherLink = computed(() =>
        this.page() === 'privacy' ? { path: '/terms', label: 'Terms of Use' } : { path: '/privacy', label: 'Privacy Notice' }
    );
}
