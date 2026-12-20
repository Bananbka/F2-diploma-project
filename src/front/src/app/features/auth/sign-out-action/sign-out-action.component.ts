import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { LogOut, LucideAngularModule } from 'lucide-angular';

import { SessionService } from '../../../core/services/session.service';
import { signOutTo } from '../sign-out';

/**
 * The way out of a screen that otherwise only leads forward: who this session belongs to (when
 * known) and a secondary "Sign out" button. Wrong password, a different account restored by the
 * browser, or a verification that cannot be finished should never leave the user stuck.
 */
@Component({
    selector: 'app-sign-out-action',
    imports: [LucideAngularModule],
    templateUrl: './sign-out-action.component.html',
    styleUrl: './sign-out-action.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SignOutActionComponent {
    private readonly session = inject(SessionService);
    private readonly router = inject(Router);

    readonly user = this.session.user;
    readonly busy = signal(false);
    readonly logOutIcon = LogOut;

    async signOut(): Promise<void> {
        if (this.busy()) {
            return;
        }
        this.busy.set(true);
        try {
            await signOutTo(this.session, this.router);
        } finally {
            this.busy.set(false);
        }
    }
}
