import { HttpErrorResponse } from '@angular/common/http';
import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    computed,
    DestroyRef,
    ElementRef,
    inject,
    Injector,
    output,
    signal,
    viewChild,
} from '@angular/core';
import { FormControl, ReactiveFormsModule, Validators } from '@angular/forms';
import { firstValueFrom } from 'rxjs';

import { httpErrorCode } from '../../../../core/services/crypto-errors';
import { PrivacyApiService } from '../../../../core/services/privacy-api.service';
import { SessionService } from '../../../../core/services/session.service';

/** How long before another code may be requested, matching the server's per-user rate limit in spirit. */
export const RESEND_SECONDS = 60;
const CODE_LENGTH = 6;

/**
 * Change the account's email address: new address and current password, then the 6-digit code that was
 * sent to the new address. The old address stays in use until the code is accepted, which the dialog
 * says plainly, because a typo in the new address must not lock anyone out of recovery.
 */
@Component({
    selector: 'app-email-change-dialog',
    imports: [ReactiveFormsModule],
    templateUrl: './email-change-dialog.component.html',
    styleUrl: './email-change-dialog.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class EmailChangeDialogComponent {
    private readonly api = inject(PrivacyApiService);
    private readonly session = inject(SessionService);
    private readonly injector = inject(Injector);

    private readonly firstField = viewChild<ElementRef<HTMLInputElement>>('newEmailInput');
    private readonly codeField = viewChild<ElementRef<HTMLInputElement>>('codeInput');

    readonly closed = output<void>();

    readonly step = signal<1 | 2>(1);
    readonly busy = signal(false);
    readonly error = signal<string | null>(null);
    readonly cooldown = signal(0);

    readonly newEmail = new FormControl('', {
        nonNullable: true,
        validators: [Validators.required, Validators.email],
    });
    readonly password = new FormControl('', { nonNullable: true, validators: [Validators.required] });
    readonly code = new FormControl('', {
        nonNullable: true,
        validators: [Validators.required, Validators.pattern(/^\d{6}$/)],
    });

    /** The six boxes: each digit typed so far, and which box is next. */
    readonly boxes = signal<{ digit: string; active: boolean }[]>(this.boxesFor(''));
    readonly codeComplete = signal(false);
    readonly resendLabel = computed(() => {
        const left = this.cooldown();
        return left > 0 ? `Send again (${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')})` : 'Send again';
    });

    private timer: ReturnType<typeof setInterval> | null = null;

    constructor() {
        afterNextRender(() => this.firstField()?.nativeElement.focus(), { injector: this.injector });
        inject(DestroyRef).onDestroy(() => this.stopTimer());
        this.code.valueChanges.subscribe((value) => {
            const digits = value.replace(/\D/g, '').slice(0, CODE_LENGTH);
            if (digits !== value) {
                this.code.setValue(digits, { emitEvent: false });
            }
            this.boxes.set(this.boxesFor(digits));
            this.codeComplete.set(digits.length === CODE_LENGTH);
        });
    }

    private boxesFor(value: string): { digit: string; active: boolean }[] {
        return Array.from({ length: CODE_LENGTH }, (_, i) => ({
            digit: value[i] ?? '',
            active: i === Math.min(value.length, CODE_LENGTH - 1),
        }));
    }

    close(): void {
        if (this.busy()) {
            return;
        }
        this.password.reset('');
        this.code.reset('');
        this.closed.emit();
    }

    onKeydown(event: KeyboardEvent): void {
        if (event.key === 'Escape') {
            // This dialog only; the settings dialog around it stays open.
            event.preventDefault();
            event.stopPropagation();
            this.close();
        }
    }

    back(): void {
        this.error.set(null);
        this.step.set(1);
        afterNextRender(() => this.firstField()?.nativeElement.focus(), { injector: this.injector });
    }

    async sendCode(): Promise<void> {
        if (this.newEmail.invalid || this.password.invalid || this.busy()) {
            this.newEmail.markAsTouched();
            this.password.markAsTouched();
            return;
        }
        if (this.newEmail.value.trim().toLowerCase() === (this.session.user()?.email ?? '').toLowerCase()) {
            this.error.set('That is already your email address.');
            return;
        }
        await this.request(true);
    }

    async resend(): Promise<void> {
        if (this.cooldown() > 0 || this.busy()) {
            return;
        }
        await this.request(false);
    }

    private async request(moveOn: boolean): Promise<void> {
        this.busy.set(true);
        this.error.set(null);
        try {
            await firstValueFrom(this.api.requestEmailChange(this.newEmail.value.trim(), this.password.value));
        } catch (error) {
            this.error.set(this.requestErrorText(error));
            this.busy.set(false);
            return;
        }
        this.busy.set(false);
        this.startCooldown();
        if (moveOn) {
            this.step.set(2);
            afterNextRender(() => this.codeField()?.nativeElement.focus(), { injector: this.injector });
        }
    }

    async confirm(): Promise<void> {
        if (this.code.invalid || this.busy()) {
            this.code.markAsTouched();
            return;
        }
        this.busy.set(true);
        this.error.set(null);
        try {
            await firstValueFrom(this.api.confirmEmailChange(this.code.value));
            await this.session.refreshUser();
        } catch (error) {
            this.busy.set(false);
            this.error.set(this.confirmErrorText(error));
            return;
        }
        this.busy.set(false);
        this.password.reset('');
        this.code.reset('');
        this.closed.emit();
    }

    private startCooldown(): void {
        this.stopTimer();
        this.cooldown.set(RESEND_SECONDS);
        this.timer = setInterval(() => {
            this.cooldown.update((left) => Math.max(0, left - 1));
            if (this.cooldown() === 0) {
                this.stopTimer();
            }
        }, 1000);
    }

    private stopTimer(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    private requestErrorText(error: unknown): string {
        if (error instanceof HttpErrorResponse) {
            if (error.status === 429) {
                return 'Too many attempts. Wait a few minutes and try again.';
            }
            if (error.status === 401 || httpErrorCode(error) === 'INVALID_PASSWORD') {
                return 'That is not your current password.';
            }
            if (error.status === 409 || httpErrorCode(error) === 'EMAIL_TAKEN') {
                return 'That email address is already in use.';
            }
            if (error.status === 422) {
                return 'That does not look like an email address.';
            }
        }
        return 'Could not send the code. Your email address has not been changed.';
    }

    private confirmErrorText(error: unknown): string {
        if (error instanceof HttpErrorResponse) {
            if (error.status === 429) {
                return 'Too many attempts. Wait a few minutes and try again.';
            }
            if (error.status === 400 || httpErrorCode(error) === 'INVALID_OTP') {
                return 'That code is wrong or has expired. Check it, or send a new one.';
            }
        }
        return 'Could not confirm the code. Your email address has not been changed.';
    }
}
