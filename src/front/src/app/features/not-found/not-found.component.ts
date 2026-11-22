import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { Router, RouterLink } from '@angular/router';
import { Compass, LucideAngularModule } from 'lucide-angular';

import { SessionService } from '../../core/services/session.service';

/**
 * The page for any URL no route matches.
 *
 * Deliberately not behind `authGuard`: a guest bounced to /login would lose the fact that the link
 * was wrong. It shows nothing about the account either — the only thing that differs between a
 * guest and a signed-in user is which button is offered. The requested path is interpolated as
 * text, never as HTML.
 */
@Component({
    selector: 'app-not-found',
    changeDetection: ChangeDetectionStrategy.OnPush,
    imports: [LucideAngularModule, RouterLink],
    templateUrl: './not-found.component.html',
    styleUrl: './not-found.component.scss',
})
export class NotFoundComponent {
    private readonly router = inject(Router);
    private readonly session = inject(SessionService);

    readonly compassIcon = Compass;
    readonly signedIn = computed(() => this.session.user() !== null);
    /** Path only: a query string can carry tokens that have no business on screen. */
    readonly path = this.router.url.split(/[?#]/)[0];

    constructor() {
        inject(Title).setTitle('Page not found · Mess&Gags');
    }
}
