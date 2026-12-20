import { DatePipe } from '@angular/common';
import {
    ChangeDetectionStrategy,
    Component,
    computed,
    inject,
    OnInit,
    signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import {
    Ban,
    CheckCheck,
    Download,
    Eye,
    FileText,
    LucideAngularModule,
    Mail,
    MapPin,
    Monitor,
    Pencil,
    Search,
    Smartphone,
    Trash2,
} from 'lucide-angular';

import { LEGAL_EFFECTIVE_DATE, LEGAL_VERSION } from '../../../core/legal/legal-version';
import { MapPreferenceService } from '../../../core/maps/map-preference.service';
import { BlockedUser } from '../../../core/services/block-api.service';
import { BrowserDataService } from '../../../core/services/browser-data.service';
import { PrivacyStoreService,PrivacySwitch } from '../../../core/services/privacy-store.service';
import { SessionService } from '../../../core/services/session.service';
import { AvatarComponent } from '../../../shared/ui/avatar/avatar.component';
import { ConfirmService } from '../../../shared/ui/confirm-dialog/confirm.service';
import { DeleteAccountDialogComponent } from './delete-dialog/delete-account-dialog.component';
import { EmailChangeDialogComponent } from './email-dialog/email-change-dialog.component';
import { DataExportDialogComponent } from './export-dialog/data-export-dialog.component';
import { PhoneDialogComponent } from './phone-dialog/phone-dialog.component';

type DialogName = 'export' | 'email' | 'phone' | 'delete';

interface SwitchRow {
    key: PrivacySwitch;
    title: string;
    sub: string;
    icon: typeof Eye;
}

/** `name@example.com` shown as `n***e@example.com`: enough to recognise, not enough to copy. */
export function maskEmail(email: string): string {
    const at = email.lastIndexOf('@');
    if (at < 1) {
        return email;
    }
    const local = email.slice(0, at);
    const masked = local.length <= 2 ? `${local[0]}***` : `${local[0]}***${local[local.length - 1]}`;
    return `${masked}${email.slice(at)}`;
}

/**
 * The Privacy & data tab.
 *
 * Everything on it is backed by something real: the four switches by `GET/PATCH /profile/privacy`,
 * blocking by `/users/block`, contact details by the email and phone endpoints, the archive by
 * `POST /profile/export` plus local decryption, deletion by `DELETE /profile`. The maps switch and
 * "Forget this browser" are local to this device and say so.
 */
@Component({
    selector: 'app-privacy',
    imports: [
        DatePipe,
        RouterLink,
        LucideAngularModule,
        AvatarComponent,
        DataExportDialogComponent,
        EmailChangeDialogComponent,
        PhoneDialogComponent,
        DeleteAccountDialogComponent,
    ],
    templateUrl: './privacy.component.html',
    styleUrl: './privacy.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PrivacyComponent implements OnInit {
    private readonly session = inject(SessionService);
    private readonly store = inject(PrivacyStoreService);
    private readonly maps = inject(MapPreferenceService);
    private readonly browserData = inject(BrowserDataService);
    private readonly confirm = inject(ConfirmService);

    private lastTrigger: HTMLElement | null = null;

    readonly user = this.session.user;
    readonly settings = this.store.settings;
    readonly blocked = this.store.blocked;
    readonly loading = this.store.loading;
    readonly loadFailed = this.store.loadFailed;
    readonly mapsAuto = this.maps.autoLoad;

    readonly dialog = signal<DialogName | null>(null);
    /** A switch or an unblock the server refused. */
    readonly actionError = signal<string | null>(null);
    readonly busyKeys = signal<ReadonlySet<string>>(new Set());
    readonly termsDismissed = signal(false);
    readonly acceptingTerms = signal(false);
    readonly termsError = signal<string | null>(null);

    readonly legalVersion = LEGAL_VERSION;
    readonly legalDate = LEGAL_EFFECTIVE_DATE;

    /** An account that registered before the terms existed has no acceptance on file. */
    readonly needsTerms = computed(() => {
        const user = this.user();
        return !!user && user.terms_version !== LEGAL_VERSION && !this.termsDismissed();
    });
    readonly acceptedLabel = computed(() => {
        const user = this.user();
        return user?.terms_version === LEGAL_VERSION && user.terms_accepted_at ? user.terms_accepted_at : null;
    });

    readonly maskedEmail = computed(() => maskEmail(this.user()?.email ?? ''));

    readonly visibility: SwitchRow[] = [
        {
            key: 'show_online',
            title: 'Show when I am online',
            sub: 'People you share a chat with see an online dot.',
            icon: Eye,
        },
        {
            key: 'show_typing',
            title: 'Show when I am typing',
            sub: 'The “typing…” indicator in chats.',
            icon: Pencil,
        },
        {
            key: 'send_read_receipts',
            title: 'Send read receipts',
            sub: 'The sender sees that you have read up to a message.',
            icon: CheckCheck,
        },
    ];
    readonly discovery: SwitchRow[] = [
        {
            key: 'find_by_phone',
            title: 'Find me by phone number',
            sub: 'Exact match only. Off by default.',
            icon: Search,
        },
    ];

    readonly downloadIcon = Download;
    readonly documentIcon = FileText;
    readonly mailIcon = Mail;
    readonly phoneIcon = Smartphone;
    readonly pinIcon = MapPin;
    readonly banIcon = Ban;
    readonly monitorIcon = Monitor;
    readonly trashIcon = Trash2;

    ngOnInit(): void {
        void this.store.load(true);
    }

    isOn(key: PrivacySwitch): boolean {
        return this.settings()?.[key] ?? false;
    }

    async toggle(key: PrivacySwitch): Promise<void> {
        const current = this.settings();
        if (!current || this.busyKeys().has(key)) {
            return;
        }
        this.setBusy(key, true);
        this.actionError.set(null);
        const ok = await this.store.setSwitch(key, !current[key]);
        this.setBusy(key, false);
        if (!ok) {
            this.actionError.set('Could not save that setting. It has been put back.');
        }
    }

    toggleMaps(): void {
        this.maps.set(!this.mapsAuto());
    }

    async unblock(user: BlockedUser): Promise<void> {
        this.setBusy(user.id, true);
        this.actionError.set(null);
        const ok = await this.store.unblock(user.id);
        this.setBusy(user.id, false);
        if (!ok) {
            this.actionError.set(`Could not unblock ${user.full_name}.`);
        }
    }

    isBusy(key: string): boolean {
        return this.busyKeys().has(key);
    }

    open(name: DialogName, event?: Event): void {
        if (event?.currentTarget instanceof HTMLElement) {
            this.lastTrigger = event.currentTarget;
        }
        this.dialog.set(name);
    }

    /** From inside the delete dialog: swap to the archive, then the user can come back to deleting. */
    switchTo(name: DialogName): void {
        this.dialog.set(name);
    }

    closeDialog(): void {
        this.dialog.set(null);
        const trigger = this.lastTrigger;
        queueMicrotask(() => {
            if (trigger?.isConnected) {
                trigger.focus({ preventScroll: true });
            }
        });
    }

    async acceptTerms(): Promise<void> {
        if (this.acceptingTerms()) {
            return;
        }
        this.acceptingTerms.set(true);
        this.termsError.set(null);
        try {
            await this.session.acceptTerms();
        } catch {
            this.termsError.set('Could not record that. Please try again.');
        } finally {
            this.acceptingTerms.set(false);
        }
    }

    async forgetBrowser(): Promise<void> {
        const confirmed = await this.confirm.ask({
            title: 'Forget this browser?',
            message:
                'This removes the safety numbers you confirmed, what this browser remembers about who your private chats are with, and your recently used emoji and stickers. ' +
                'You will need to confirm safety numbers again, and unlock with your password after the page reloads. ' +
                'Your account, messages and theme are not affected.',
            confirmLabel: 'Forget',
            danger: true,
        });
        if (confirmed) {
            this.browserData.forgetAndReload('/chats');
        }
    }

    private setBusy(key: string, busy: boolean): void {
        this.busyKeys.update((keys) => {
            const next = new Set(keys);
            if (busy) {
                next.add(key);
            } else {
                next.delete(key);
            }
            return next;
        });
    }
}
