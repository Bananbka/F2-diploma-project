import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, DestroyRef, inject, signal } from '@angular/core';
import { AbstractControl, FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Eye, EyeOff, LucideAngularModule, ShieldCheck } from 'lucide-angular';

import { httpErrorCode, WrongPasswordError } from '../../../core/services/crypto-errors';
import { SessionService } from '../../../core/services/session.service';
import { formSnapshot } from '../../../shared/forms/form-signal';
import { applyServerErrors, errorTextFor, setServerError } from '../../../shared/forms/server-errors';
import { HelpTipComponent } from '../../../shared/ui/help-tip/help-tip.component';
import { SettingsService } from '../settings.service';

type Phase = 'input' | 'rewrapping' | 'done';

@Component({
    selector: 'app-change-password',
    imports: [HelpTipComponent, ReactiveFormsModule, LucideAngularModule],
    templateUrl: './change-password.component.html',
    styleUrl: './change-password.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChangePasswordComponent {
    private readonly session = inject(SessionService);
    private readonly fb = inject(FormBuilder);
    private readonly settings = inject(SettingsService);

    readonly phase = signal<Phase>('input');
    readonly showPassword = signal(false);
    readonly error = signal<string | null>(null);
    /**
     * Set only by a genuine user edit. A password manager fills the Current password field without the
     * user touching anything, and that must not count as unsaved work: Angular marks the control dirty
     * either way, so dirtiness alone cannot tell the two apart.
     */
    private readonly userEdited = signal(false);
    readonly username = computed(() => this.session.user()?.username ?? '');

    readonly form = this.fb.nonNullable.group({
        oldPassword: ['', Validators.required],
        newPassword: ['', [Validators.required, Validators.minLength(12), Validators.maxLength(72)]],
        confirm: ['', Validators.required],
    });

    private readonly snapshot = formSnapshot(this.form);

    readonly passwordsMatch = computed(() => this.snapshot().value.confirm === this.snapshot().value.newPassword);

    readonly eyeIcon = Eye;
    readonly eyeOffIcon = EyeOff;
    readonly shieldCheckIcon = ShieldCheck;

    constructor() {
        // Typed passwords are lost if the dialog closes; a re-seal in flight must not be walked away from.
        const unregister = this.settings.registerDirtyCheck(
            () => this.phase() === 'rewrapping' || (this.userEdited() && this.form.dirty)
        );
        inject(DestroyRef).onDestroy(unregister);
    }

    /**
     * Typing and pasting arrive as InputEvents carrying an `inputType`. Browser autofill dispatches a
     * plain `input` Event (or an `insertReplacementText` one), so it is deliberately not counted.
     */
    onInput(event: Event): void {
        if (event instanceof InputEvent && event.inputType && event.inputType !== 'insertReplacementText') {
            this.userEdited.set(true);
        }
    }

    messageFor(name: keyof typeof this.form.controls): string | null {
        return errorTextFor(this.form.controls[name], {
            required: 'This is required.',
            minlength: 'Use at least 12 characters.',
            maxlength: 'Keep this to 72 characters or fewer.',
        });
    }

    isInvalid(control: AbstractControl): boolean {
        return control.touched && control.invalid;
    }

    /**
     * Change the password, re-sealing the key bundle in the same request.
     *
     * The visible pause is two Argon2id derivations per device — one to open the bundle under the old
     * password, one to seal it under the new — plus a third to verify the result opens before it is
     * sent. That verification is why this is worth waiting for: the server accepts whatever bundle it
     * is handed without being able to check it, so a silent mis-wrap would lock the account out.
     */
    async submit(): Promise<void> {
        if (this.form.invalid || !this.passwordsMatch() || this.phase() !== 'input') {
            this.form.markAllAsTouched();
            return;
        }

        this.phase.set('rewrapping');
        this.error.set(null);

        const { oldPassword, newPassword } = this.form.getRawValue();

        try {
            await this.session.changePassword(oldPassword, newPassword);
            // The typed passwords are spent: drop them, so they are not held in the form and the
            // done state does not count as unsaved changes when Settings is closed.
            this.form.reset();
            this.userEdited.set(false);
            this.phase.set('done');
        } catch (error) {
            this.phase.set('input');

            if (
                error instanceof WrongPasswordError ||
                (error instanceof HttpErrorResponse && httpErrorCode(error) === 'INVALID_PASSWORD')
            ) {
                setServerError(this.form.controls.oldPassword, 'That is not your current password.');
                return;
            }

            this.error.set(
                applyServerErrors(this.form, error) ?? 'Could not change the password. Your keys are unchanged.'
            );
        }
    }

    /** Back to a blank form once the success message has been read. */
    reset(): void {
        this.form.reset();
        this.userEdited.set(false);
        this.showPassword.set(false);
        this.error.set(null);
        this.phase.set('input');
    }
}
