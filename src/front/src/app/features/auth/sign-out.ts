import { Router } from '@angular/router';

import { SessionService } from '../../core/services/session.service';

/**
 * Leave the account from a screen that sits before the chat (unlock, email verification).
 *
 * `SessionService.logout` clears the in-memory keys, retained plaintext, the socket, the cached
 * appearance and the `mg.session-hint.v1` hint even when the server call fails, but it rethrows that
 * failure. Here the user has asked to get out, and a dead network must not trap them on the screen,
 * so the error is swallowed after the local state is gone. The target carries no `returnUrl`: a
 * return path belonging to the account being left must not follow the next person to sign in.
 */
export async function signOutTo(session: SessionService, router: Router, url = '/login'): Promise<void> {
    try {
        await session.logout();
    } catch {
        // Local state is already cleared by `logout`'s own `finally`.
    }
    await router.navigateByUrl(url);
}
