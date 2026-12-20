import { inject, Injectable, signal } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';

import { ToastService } from '../services/toast.service';
import { HelpArticle, HelpSlug } from './help-article.model';
import { HELP_ARTICLES } from './help-articles';

/** Where a dialog may simply appear over the page the user is already on. */
const SHELL_URL = /^\/(chats(\/|\?|#|$)|\?|#|$)/;

export function findArticle(slug: string | null | undefined): HelpArticle | null {
    return HELP_ARTICLES.find((article) => article.slug === slug) ?? null;
}

/**
 * State of the help centre dialog, which is mounted once in the app root so every "Learn more" can open
 * it over whatever the user is doing (including the sign-in and unlock screens, where it is needed
 * most). `/help` and `/help/:slug` open the same dialog for bookmarks and links.
 */
@Injectable({ providedIn: 'root' })
export class HelpService {
    private readonly toast = inject(ToastService);

    readonly isOpen = signal(false);
    /** The article being read, or null for the index. */
    readonly slug = signal<HelpSlug | null>(null);

    private opener: HTMLElement | null = null;

    /** Open on an article, or on the index when `slug` is absent. An unknown slug shows the index and says so. */
    open(slug?: string | null, opener?: HTMLElement | null): void {
        const article = slug ? findArticle(slug) : null;
        if (slug && !article) {
            this.toast.info('That help article does not exist. Here is the list of articles.');
        }
        if (!this.isOpen()) {
            const active = document.activeElement;
            this.opener = opener ?? (active instanceof HTMLElement && active !== document.body ? active : null);
            this.isOpen.set(true);
        }
        this.slug.set(article?.slug ?? null);
    }

    showIndex(): void {
        this.slug.set(null);
    }

    close(): void {
        if (!this.isOpen()) {
            return;
        }
        this.isOpen.set(false);
        this.slug.set(null);
        const opener = this.opener;
        this.opener = null;
        if (opener?.isConnected) {
            // After the dialog has left the DOM, so the focus trap cannot pull focus back.
            queueMicrotask(() => opener.focus({ preventScroll: true }));
        }
    }
}

/**
 * `/help` and `/help/:slug` open the dialog instead of rendering a page: from inside the chat shell the
 * navigation is cancelled so the open conversation stays put; anywhere else (a cold load) the user is
 * sent to `/chats` for the dialog to sit on.
 */
export const helpDeepLinkGuard: CanActivateFn = (route) => {
    const router = inject(Router);
    inject(HelpService).open(route.params['slug']);
    return router.navigated && SHELL_URL.test(router.url) ? false : router.parseUrl('/chats');
};
