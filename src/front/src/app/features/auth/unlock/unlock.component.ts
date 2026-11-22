import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { Eye, EyeOff, LucideAngularModule } from 'lucide-angular';

import { ARGON2_MEMORY_KIB } from '../../../core/crypto/identity';
import { safeReturnUrl } from '../../../core/guards/session.guards';
import { IdentityMismatchError } from '../../../core/services/crypto-errors';
import { UnlockStage } from '../../../core/services/key-store.service';
import { SessionService } from '../../../core/services/session.service';
import { BrandMarkComponent } from '../../../shared/ui/brand-mark/brand-mark.component';
import { HelpTipComponent } from '../../../shared/ui/help-tip/help-tip.component';
import { signOutTo } from '../sign-out';
import { SignOutActionComponent } from '../sign-out-action/sign-out-action.component';

/** Failed unlock attempts after which the "Forgot your password?" hint appears. */
const FORGOT_HINT_AFTER = 3;

type Phase = 'input' | 'working' | 'done';

interface StageView {
    label: string;
    /** Where the bar sits *entering* this stage. Never interpolated — see the comment on `run`. */
    progress: number;
}

const STAGES: Record<UnlockStage, StageView> = {
    fetching: { label: 'Fetching your encrypted key bundle…', progress: 10 },
    deriving: { label: `Deriving key with Argon2id (${ARGON2_MEMORY_KIB / 1024} MiB)…`, progress: 35 },
    opening: { label: 'Opening the private bundle…', progress: 85 },
};

@Component({
    selector: 'app-unlock',
    imports: [HelpTipComponent, BrandMarkComponent, ReactiveFormsModule, LucideAngularModule, SignOutActionComponent],
    templateUrl: './unlock.component.html',
    styleUrl: './unlock.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UnlockComponent {
    private readonly session = inject(SessionService);
    private readonly router = inject(Router);
    private readonly route = inject(ActivatedRoute);
    private readonly fb = inject(FormBuilder);

    readonly phase = signal<Phase>('input');
    readonly showPassword = signal(false);
    readonly error = signal<string | null>(null);
    readonly provisioned = signal(false);

    /** Wrong-password attempts on this screen; a connection failure is not an attempt. */
    private readonly failures = signal(0);
    readonly showForgotHint = computed(() => this.failures() >= FORGOT_HINT_AFTER);

    private readonly stage = signal<UnlockStage>('fetching');

    readonly stageLabel = computed(() => (this.phase() === 'done' ? 'Keys ready' : STAGES[this.stage()].label));
    readonly progress = computed(() => (this.phase() === 'done' ? 100 : STAGES[this.stage()].progress));

    readonly form = this.fb.nonNullable.group({
        password: ['', Validators.required],
    });

    readonly eyeIcon = Eye;
    readonly eyeOffIcon = EyeOff;

    /**
     * Progress advances between real milestones only.
     *
     * Argon2id exposes no progress callback and runs synchronously on the main thread, so any
     * smoothly-animating bar here would be fabricated — and a fabricated bar on the one screen whose
     * slowness *is* the security property teaches the user to distrust it. Each stage is painted
     * before its work starts, which is what the double frame yield below buys.
     */
    async run(): Promise<void> {
        if (this.form.invalid || this.phase() === 'working') {
            this.form.markAllAsTouched();
            return;
        }

        const { password } = this.form.getRawValue();

        this.phase.set('working');
        this.error.set(null);
        this.stage.set('fetching');

        try {
            const outcome = await this.session.unlock(password, async (stage) => {
                this.stage.set(stage);
                await this.nextFrame();
            });

            if (outcome === 'wrong-password') {
                this.phase.set('input');
                this.failures.update((n) => n + 1);
                this.error.set('That password did not open your keys.');
                this.form.reset();
                return;
            }

            this.provisioned.set(outcome === 'provisioned');
            this.phase.set('done');
            await this.nextFrame();
            await this.router.navigateByUrl(safeReturnUrl(this.route.snapshot.queryParamMap.get('returnUrl')) ?? '/chats');
        } catch (error) {
            this.phase.set('input');
            // Not a connection problem and not a wrong password: say what it is.
            this.error.set(
                error instanceof IdentityMismatchError
                    ? error.message
                    : 'Could not reach your keys. Check your connection and try again.'
            );
        }
    }

    /**
     * The reset screen is for signed-out visitors (a signed-in one is bounced back here), so the
     * session is ended first. The reset destroys the identity, which is why the hint warns about it.
     */
    async forgotPassword(): Promise<void> {
        await signOutTo(this.session, this.router, '/forgot-password');
    }

    /** Two frames: one to flush the render, one to let the browser actually paint it. */
    private nextFrame(): Promise<void> {
        return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }
}
