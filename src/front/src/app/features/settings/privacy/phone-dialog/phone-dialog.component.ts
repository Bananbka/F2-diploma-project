import { HttpErrorResponse } from '@angular/common/http';
import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    ElementRef,
    inject,
    Injector,
    input,
    output,
    signal,
    viewChild,
} from '@angular/core';
import { FormControl, ReactiveFormsModule, Validators } from '@angular/forms';
import { firstValueFrom } from 'rxjs';

import { httpErrorCode } from '../../../../core/services/crypto-errors';
import { PrivacyApiService } from '../../../../core/services/privacy-api.service';
import { SessionService } from '../../../../core/services/session.service';

/** The same shape registration accepts; the server has the final say on whether the number exists. */
export const PHONE_PATTERN = /^\+[1-9]\d{7,14}$/;

/**
 * Add, change or remove the optional phone number. All three are one request
 * (`PUT /profile/phone`) with the current password, so the dialog is one form: a number to set, or
 * the "Remove number" button when there is one to remove.
 */
@Component({
    selector: 'app-phone-dialog',
    imports: [ReactiveFormsModule],
    templateUrl: './phone-dialog.component.html',
    styleUrl: './phone-dialog.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PhoneDialogComponent {
    private readonly api = inject(PrivacyApiService);
    private readonly session = inject(SessionService);
    private readonly injector = inject(Injector);

    private readonly firstField = viewChild<ElementRef<HTMLInputElement>>('phoneInput');

    /** The number on the account now, if any. */
    readonly current = input<string | null>(null);
    readonly closed = output<void>();

    readonly busy = signal(false);
    readonly error = signal<string | null>(null);

    readonly phone = new FormControl('', {
        nonNullable: true,
        validators: [Validators.required, Validators.pattern(PHONE_PATTERN)],
    });
    readonly password = new FormControl('', { nonNullable: true, validators: [Validators.required] });

    constructor() {
        afterNextRender(() => this.firstField()?.nativeElement.focus(), { injector: this.injector });
    }

    close(): void {
        if (this.busy()) {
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

    async save(): Promise<void> {
        if (this.phone.invalid || this.password.invalid) {
            this.phone.markAsTouched();
            this.password.markAsTouched();
            return;
        }
        await this.send(this.phone.value.trim());
    }

    async remove(): Promise<void> {
        this.password.markAsTouched();
        if (this.password.invalid) {
            this.error.set('Enter your password to remove the number.');
            return;
        }
        await this.send(null);
    }

    private async send(number: string | null): Promise<void> {
        if (this.busy()) {
            return;
        }
        this.busy.set(true);
        this.error.set(null);
        try {
            await firstValueFrom(this.api.setPhone(number, this.password.value));
            await this.session.refreshUser();
        } catch (error) {
            this.busy.set(false);
            this.error.set(this.errorText(error));
            return;
        }
        this.busy.set(false);
        this.password.reset('');
        this.closed.emit();
    }

    private errorText(error: unknown): string {
        if (error instanceof HttpErrorResponse) {
            if (error.status === 429) {
                return 'Too many attempts. Wait a few minutes and try again.';
            }
            if (error.status === 401 || httpErrorCode(error) === 'INVALID_PASSWORD') {
                return 'That is not your current password.';
            }
            if (error.status === 409 || httpErrorCode(error) === 'PHONE_TAKEN') {
                return 'That phone number is already in use.';
            }
            if (error.status === 422 || error.status === 400) {
                return 'That does not look like a valid phone number.';
            }
        }
        return 'Could not save the phone number. Nothing was changed.';
    }
}
