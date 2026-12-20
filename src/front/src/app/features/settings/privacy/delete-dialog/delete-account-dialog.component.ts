import { HttpErrorResponse } from '@angular/common/http';
import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    ElementRef,
    inject,
    Injector,
    output,
    signal,
    viewChild,
} from '@angular/core';
import { FormControl, ReactiveFormsModule, Validators } from '@angular/forms';

import { BrowserDataService } from '../../../../core/services/browser-data.service';
import { SessionService } from '../../../../core/services/session.service';
import { SettingsService } from '../../settings.service';

export type MessageChoice = 'keep' | 'delete';

/**
 * Delete the account, with the user's choice about their messages.
 *
 * Irreversible, so it states the consequences first and the server asks for the password again. The
 * message choice is sent as `delete_messages`: "keep" leaves them in other people's chats as "Deleted
 * user"; "delete" has the server remove every message the user sent, in the background. A failure
 * keeps the dialog open with the account untouched.
 */
@Component({
    selector: 'app-delete-account-dialog',
    imports: [ReactiveFormsModule],
    templateUrl: './delete-account-dialog.component.html',
    styleUrl: './delete-account-dialog.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DeleteAccountDialogComponent {
    private readonly session = inject(SessionService);
    private readonly settings = inject(SettingsService);
    private readonly browserData = inject(BrowserDataService);
    private readonly injector = inject(Injector);

    private readonly passwordField = viewChild<ElementRef<HTMLInputElement>>('passwordInput');

    readonly closed = output<void>();
    /** The user chose "Download my data" from inside this dialog. */
    readonly exportRequested = output<void>();

    readonly choice = signal<MessageChoice>('keep');
    readonly forgetBrowser = signal(true);
    readonly deleting = signal(false);
    readonly error = signal<string | null>(null);
    readonly password = new FormControl('', { nonNullable: true, validators: [Validators.required] });

    constructor() {
        afterNextRender(() => this.passwordField()?.nativeElement.focus(), { injector: this.injector });
    }

    close(): void {
        // Not dismissible mid-request: the account may already be gone by the time it answers.
        if (this.deleting()) {
            return;
        }
        this.password.reset('');
        this.closed.emit();
    }

    onKeydown(event: KeyboardEvent): void {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            this.close();
        }
    }

    async confirm(): Promise<void> {
        if (this.password.invalid || this.deleting()) {
            this.password.markAsTouched();
            return;
        }

        this.deleting.set(true);
        this.error.set(null);

        try {
            await this.session.deleteAccount(this.password.value, this.choice() === 'delete', this.forgetBrowser());
        } catch (error) {
            this.deleting.set(false);
            this.error.set(this.errorText(error));
            return;
        }

        this.deleting.set(false);
        this.settings.close();
        // A page load rather than a route change: the trust store, pins and key-change state keep what
        // they read at start-up in memory and would write it back on their next change.
        this.browserData.reloadTo('/login');
    }

    private errorText(error: unknown): string {
        if (error instanceof HttpErrorResponse) {
            if (error.status === 401) {
                return 'That is not your password. Your account has not been deleted.';
            }
            if (error.status === 429) {
                return 'Too many attempts. Wait a few minutes and try again. Your account has not been deleted.';
            }
        }
        return 'Could not delete your account. Nothing was changed — please try again.';
    }
}
