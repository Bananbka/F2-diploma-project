import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { LucideAngularModule, X } from 'lucide-angular';

import { ToastService } from '../../../core/services/toast.service';

@Component({
    selector: 'app-toast-host',
    imports: [LucideAngularModule],
    template: `
        <div
            class="stack"
            aria-live="polite"
        >
            @for (toast of toasts(); track toast.id) {
                <div
                    class="toast"
                    [class.is-error]="toast.tone === 'error'"
                    [attr.role]="toast.tone === 'error' ? 'alert' : 'status'"
                    [style.--sl-duration.ms]="toast.durationMs"
                    (mouseenter)="pause(toast.id)"
                    (mouseleave)="resume(toast.id)"
                    (focusin)="pause(toast.id)"
                    (focusout)="resume(toast.id)"
                >
                    <span class="sl-label">{{ toast.tone === 'error' ? 'Failed' : 'Notice' }}</span>
                    <span class="sl-text">{{ toast.message }}</span>
                    @if (toast.action; as action) {
                        <button
                            type="button"
                            class="sl-link"
                            (click)="act(toast.id)"
                        >
                            {{ action.label }}
                        </button>
                    }
                    <button
                        type="button"
                        class="sl-dismiss"
                        aria-label="Dismiss"
                        (click)="dismiss(toast.id)"
                    >
                        <lucide-icon [img]="closeIcon" />
                    </button>
                    <span
                        class="sl-sweep"
                        aria-hidden="true"
                    ></span>
                </div>
            }
        </div>
    `,
    styles: `
        @use 'ui';

        .stack {
            position: fixed;
            right: 1rem;
            bottom: 1rem;
            z-index: 80;
            display: flex;
            flex-direction: column;
            gap: 0.5rem;
            max-width: min(24rem, calc(100vw - 2rem));
        }

        .toast {
            @include ui.system-line(pill);

            &.is-error {
                @include ui.system-line-danger(pill);
            }
        }
    `,
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ToastHostComponent {
    private readonly toastService = inject(ToastService);

    readonly toasts = this.toastService.toasts;
    readonly closeIcon = X;

    dismiss(id: number): void {
        this.toastService.dismiss(id);
    }

    act(id: number): void {
        this.toastService.act(id);
    }

    pause(id: number): void {
        this.toastService.pause(id);
    }

    resume(id: number): void {
        this.toastService.resume(id);
    }
}
