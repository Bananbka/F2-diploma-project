import { DOCUMENT } from '@angular/common';
import {
    ChangeDetectionStrategy,
    Component,
    effect,
    ElementRef,
    inject,
    input,
    signal,
    viewChild,
} from '@angular/core';
import { Router } from '@angular/router';
import { CircleHelp, KeyRound, LogOut, LucideAngularModule, Settings, User } from 'lucide-angular';

import { HelpService } from '../../../core/help/help.service';
import { SessionService } from '../../../core/services/session.service';
import { AvatarComponent, AvatarSize } from '../../../shared/ui/avatar/avatar.component';
import { DismissOnEscapeDirective } from '../../../shared/ui/dismiss/dismiss-on-escape.directive';
import { SettingsService, SettingsTab } from '../../settings/settings.service';

/**
 * The account controls as a dropdown from the avatar: edit profile, change password, Settings and
 * sign out. It stands in for the navigation rail's foot while the rail is hidden (only "All chats"
 * and no folders), so nothing the rail offered becomes unreachable.
 */
@Component({
    selector: 'app-account-menu',
    imports: [LucideAngularModule, AvatarComponent, DismissOnEscapeDirective],
    templateUrl: './account-menu.component.html',
    styleUrl: './account-menu.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AccountMenuComponent {
    /** The header beside the search field asks for `md`, the same 40px as its controls. */
    readonly avatarSize = input<AvatarSize>('sm');
    private readonly session = inject(SessionService);
    private readonly router = inject(Router);
    private readonly settings = inject(SettingsService);
    private readonly helpCentre = inject(HelpService);
    private readonly document = inject(DOCUMENT);

    private readonly root = viewChild.required<ElementRef<HTMLElement>>('root');
    private readonly trigger = viewChild.required<ElementRef<HTMLButtonElement>>('trigger');

    readonly user = this.session.user;
    readonly menuOpen = signal(false);

    readonly userIcon = User;
    readonly keyIcon = KeyRound;
    readonly settingsIcon = Settings;
    readonly logOutIcon = LogOut;
    readonly helpIcon = CircleHelp;

    constructor() {
        // The outside-click listener exists only while the menu is open.
        effect((onCleanup) => {
            if (!this.menuOpen()) {
                return;
            }
            const listener = (event: MouseEvent) => {
                if (!this.root().nativeElement.contains(event.target as Node)) {
                    this.menuOpen.set(false);
                }
            };
            this.document.addEventListener('click', listener);
            onCleanup(() => this.document.removeEventListener('click', listener));
        });
    }

    close(restoreFocus = false): void {
        this.menuOpen.set(false);
        if (restoreFocus) {
            this.trigger().nativeElement.focus();
        }
    }

    /** The trigger is passed as the opener: the menu closing removes the item that was clicked. */
    openSettings(tab: SettingsTab, listFirst = false): void {
        const opener = this.trigger().nativeElement;
        this.menuOpen.set(false);
        if (listFirst) {
            this.settings.open(tab, opener, true);
        } else {
            this.settings.open(tab, opener);
        }
    }

    openHelp(): void {
        const opener = this.trigger().nativeElement;
        this.menuOpen.set(false);
        this.helpCentre.open(null, opener);
    }

    async signOut(): Promise<void> {
        this.menuOpen.set(false);
        await this.session.logout();
        await this.router.navigate(['/login']);
    }
}
