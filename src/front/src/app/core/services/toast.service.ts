import { Injectable, signal } from '@angular/core';

/** A single button on a toast ("Undo"). The toast is dismissed when it is pressed. */
export interface ToastAction {
    label: string;
    run: () => void;
}

export interface Toast {
    id: number;
    message: string;
    tone: 'error' | 'info';
    action?: ToastAction;
    /** The real auto-dismiss duration, so the host can draw the timer against it. */
    durationMs: number;
}

export const DISMISS_AFTER_MS = 6000;

interface Timer {
    handle: ReturnType<typeof setTimeout>;
    /** When it fires, or 0 while paused. */
    due: number;
    /** Milliseconds remaining at the moment it was paused. */
    left: number;
}

/**
 * Transient notices for failures that happen outside a form.
 *
 * A form can put an error next to the field that caused it; a background action — a role change, a
 * folder update, a socket rejection — has nowhere to put one, and until now those failed silently.
 *
 * Deliberately not used for the security states. A member-set failure or a decrypt failure is a
 * property of the conversation, not an event: it must persist in place until it is resolved, not
 * scroll away after six seconds.
 */
@Injectable({ providedIn: 'root' })
export class ToastService {
    private nextId = 0;
    private readonly timers = new Map<number, Timer>();

    readonly toasts = signal<Toast[]>([]);

    error(message: string): void {
        this.push(message, 'error');
    }

    info(message: string, action?: ToastAction): void {
        this.push(message, 'info', action);
    }

    dismiss(id: number): void {
        const timer = this.timers.get(id);
        if (timer) {
            clearTimeout(timer.handle);
            this.timers.delete(id);
        }
        this.toasts.update((list) => list.filter((toast) => toast.id !== id));
    }

    /** Run a toast's action once and take the toast away. */
    act(id: number): void {
        const toast = this.toasts().find((t) => t.id === id);
        this.dismiss(id);
        toast?.action?.run();
    }

    /** Hold the auto-dismiss timer while the pointer is over the toast or focus is inside it. */
    pause(id: number): void {
        const timer = this.timers.get(id);
        if (!timer || timer.due === 0) return;
        clearTimeout(timer.handle);
        timer.left = Math.max(0, timer.due - Date.now());
        timer.due = 0;
    }

    /** Let whatever time remains run out again. */
    resume(id: number): void {
        const timer = this.timers.get(id);
        if (!timer || timer.due !== 0) return;
        this.arm(id, timer.left);
    }

    private push(message: string, tone: Toast['tone'], action?: ToastAction): void {
        const id = this.nextId++;
        this.toasts.update((list) => [...list, { id, message, tone, action, durationMs: DISMISS_AFTER_MS }]);
        this.arm(id, DISMISS_AFTER_MS);
    }

    private arm(id: number, ms: number): void {
        const handle = setTimeout(() => this.dismiss(id), ms);
        this.timers.set(id, { handle, due: Date.now() + ms, left: ms });
    }
}
