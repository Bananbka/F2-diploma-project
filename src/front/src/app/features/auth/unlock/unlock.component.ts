import { ChangeDetectionStrategy, Component, computed, DestroyRef, inject, signal } from '@angular/core';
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
import { SHARDS } from './unlock-shards';

/** Failed unlock attempts after which the "Forgot your password?" hint appears. */
const FORGOT_HINT_AFTER = 3;

/** Longest wait for a painted frame before carrying on regardless. */
const FRAME_TIMEOUT_MS = 100;

/** How long the success burst plays before leaving for the chat list. */
const BURST_MS = 900;

type Phase = 'input' | 'working' | 'done';

interface StageView {
    label: string;
}

const STAGES: Record<UnlockStage, StageView> = {
    fetching: { label: 'Fetching your encrypted key bundle…' },
    deriving: { label: `Deriving key with Argon2id (${ARGON2_MEMORY_KIB / 1024} MiB)…` },
    opening: { label: 'Opening the private bundle…' },
};

@Component({
    selector: 'app-unlock',
    imports: [HelpTipComponent, BrandMarkComponent, ReactiveFormsModule, LucideAngularModule, SignOutActionComponent],
    templateUrl: './unlock.component.html',
    styleUrl: './unlock.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { '[class.done]': "phase() === 'done'" },
})
export class UnlockComponent {
    private readonly session = inject(SessionService);
    private readonly router = inject(Router);
    private readonly route = inject(ActivatedRoute);
    private readonly fb = inject(FormBuilder);
    private destroyed = false;
    private burstTimer: ReturnType<typeof setTimeout> | null = null;
    private burstDone: (() => void) | null = null;

    constructor() {
        // Leaving during the burst must not navigate afterwards: drop the timer and let run() end.
        inject(DestroyRef).onDestroy(() => {
            this.destroyed = true;
            if (this.burstTimer !== null) {
                clearTimeout(this.burstTimer);
            }
            this.burstDone?.();
        });
    }

    readonly phase = signal<Phase>('input');
    readonly showPassword = signal(false);
    readonly error = signal<string | null>(null);
    readonly provisioned = signal(false);

    /** Wrong-password attempts on this screen; a connection failure is not an attempt. */
    private readonly failures = signal(0);
    readonly showForgotHint = computed(() => this.failures() >= FORGOT_HINT_AFTER);

    private readonly stage = signal<UnlockStage>('fetching');

    readonly stageText = computed(() => {
        if (this.phase() !== 'done') {
            return STAGES[this.stage()].label;
        }
        return this.provisioned() ? 'A new identity key was created for this device.' : 'Opening your chats…';
    });
    readonly shards = SHARDS;

    readonly form = this.fb.nonNullable.group({
        password: ['', Validators.required],
    });

    readonly eyeIcon = Eye;
    readonly eyeOffIcon = EyeOff;

    /**
     * The stage text advances between real milestones only; there is deliberately no progress bar.
     *
     * Argon2id exposes no progress callback and runs synchronously on the main thread, so any
     * filling bar here would be fabricated — and a fabricated bar on the one screen whose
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

        // Paint the working state (and start its animation) before Argon2id takes the main thread.
        await this.nextFrame();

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
            await this.burst();
            if (this.destroyed) {
                return;
            }
        } catch (error) {
            this.phase.set('input');
            // Not a connection problem and not a wrong password: say what it is.
            this.error.set(
                error instanceof IdentityMismatchError
                    ? error.message
                    : 'Could not reach your keys. Check your connection and try again.'
            );
            return;
        }

        // The keys are open by now. A failed navigation is not a failed unlock, so it must not send the
        // user back to the password form; they stay on the done screen and can reload.
        try {
            await this.router.navigateByUrl(
                safeReturnUrl(this.route.snapshot.queryParamMap.get('returnUrl')) ?? '/chats'
            );
        } catch {
            // Deliberately swallowed: see above.
        }
    }

    /**
     * The reset screen is for signed-out visitors (a signed-in one is bounced back here), so the
     * session is ended first. The reset destroys the identity, which is why the hint warns about it.
     */
    async forgotPassword(): Promise<void> {
        await signOutTo(this.session, this.router, '/forgot-password');
    }

    /** Lets the success burst play; skipped under prefers-reduced-motion, where it is static anyway. */
    private burst(): Promise<void> {
        if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            this.burstDone = resolve;
            this.burstTimer = setTimeout(resolve, BURST_MS);
        });
    }

    /** Two frames: one to flush the render, one to let the browser actually paint it. */
    private nextFrame(): Promise<void> {
        // A hidden tab or an automated browser may never deliver a frame; do not wait on one forever.
        if (document.hidden) {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, FRAME_TIMEOUT_MS);
            requestAnimationFrame(() =>
                requestAnimationFrame(() => {
                    clearTimeout(timer);
                    resolve();
                })
            );
        });
    }
}
