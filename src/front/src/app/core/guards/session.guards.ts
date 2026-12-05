import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';

import { SessionService } from '../services/session.service';

/** Screens that are never a destination worth returning to after signing in or unlocking. */
const AUTH_PATHS = new Set(['/login', '/unlock', '/register', '/verify', '/forgot-password', '/reset-password']);

/**
 * A `returnUrl` query value that is safe to navigate to, or null.
 *
 * It arrives from the address bar, so it must be an in-app path: anything absolute, protocol-relative
 * (`//host`) or backslashed is an open redirect and is dropped, as are the auth screens themselves.
 */
export function safeReturnUrl(value: unknown): string | null {
    if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
        return null;
    }
    const raw = value.split(/[?#]/)[0];
    let path = raw;
    try {
        path = decodeURIComponent(raw);
    } catch {
        return null;
    }
    // An encoded slash or backslash could turn into a protocol-relative URL once decoded downstream.
    if (path.startsWith('//') || path.includes('\\')) {
        return null;
    }
    const normalised = path.toLowerCase().replace(/\/+$/, '');
    // The bare root and /chats are where the user lands anyway; carrying them is just noise.
    return AUTH_PATHS.has(normalised) || normalised === '' || normalised === '/chats' ? null : value;
}

async function settled(session: SessionService): Promise<void> {
    if (!session.isRestored()) {
        await session.restore();
    }
}

/**
 * Requires a signed-in account **and** an open key store.
 *
 * Both matter. A cookie alone gets you a chat list of undecryptable ciphertext, which would render
 * as a wall of failures rather than as the locked state it actually is.
 */
export const authGuard: CanActivateFn = async (_route, state) => {
    const session = inject(SessionService);
    const router = inject(Router);

    await settled(session);

    // Remembered so a reload on /chats/<id> comes back to that chat after the unlock, instead of
    // the empty /chats.
    const returnUrl = safeReturnUrl(state.url);
    const extras = returnUrl ? { queryParams: { returnUrl } } : {};

    if (!session.user()) {
        return router.createUrlTree(['/login'], extras);
    }

    if (!session.isUnlocked()) {
        return router.createUrlTree(['/unlock'], extras);
    }

    return true;
};

/** The unlock screen itself: signed in, keys still sealed. */
export const unlockGuard: CanActivateFn = async () => {
    const session = inject(SessionService);
    const router = inject(Router);

    await settled(session);

    if (!session.user()) {
        return router.createUrlTree(['/login']);
    }

    if (session.isUnlocked()) {
        return router.createUrlTree(['/chats']);
    }

    return true;
};

/** Keeps an already-signed-in user off the register/login screens. */
export const guestGuard: CanActivateFn = async () => {
    const session = inject(SessionService);
    const router = inject(Router);

    await settled(session);

    if (session.user()) {
        return router.createUrlTree([session.isUnlocked() ? '/chats' : '/unlock']);
    }

    return true;
};
