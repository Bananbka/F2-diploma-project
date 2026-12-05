import { inject, Injectable, signal } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';

/** Where the dialog may simply appear over the page the user is already on. */
const SHELL_URL = /^\/(chats(\/|\?|#|$)|\?|#|$)/;

/**
 * Whether the "Discover sticker packs" dialog is open. It is a dialog over the chat shell (like
 * Settings), mounted once in the app root, not a page of its own.
 */
@Injectable({ providedIn: 'root' })
export class StickerDiscoveryService {
    readonly isOpen = signal(false);

    private opener: HTMLElement | null = null;

    open(): void {
        if (this.isOpen()) {
            return;
        }
        const active = document.activeElement;
        this.opener = active instanceof HTMLElement && active !== document.body ? active : null;
        this.isOpen.set(true);
    }

    close(): void {
        if (!this.isOpen()) {
            return;
        }
        this.isOpen.set(false);
        const opener = this.opener;
        this.opener = null;
        if (opener?.isConnected) {
            // After the dialog has left the DOM, so the trap cannot pull focus back.
            queueMicrotask(() => opener.focus({ preventScroll: true }));
        }
    }
}

/**
 * `/stickers/discover` opens the dialog instead of rendering a page: from inside the chat shell the
 * navigation is cancelled so the open conversation stays put; anywhere else (a cold load) the user
 * is sent to `/chats` for the dialog to sit on.
 */
export const stickerDiscoveryDeepLinkGuard: CanActivateFn = () => {
    const router = inject(Router);
    inject(StickerDiscoveryService).open();
    return router.navigated && SHELL_URL.test(router.url) ? false : router.parseUrl('/chats');
};
