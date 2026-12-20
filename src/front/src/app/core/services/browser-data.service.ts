import { inject, Injectable, InjectionToken } from '@angular/core';

import { THEME_STORAGE_KEY } from './theme.service';

/**
 * Keys that survive "forget this browser".
 *
 * - the theme is a screen preference, not data about anyone;
 * - `ns.device_id` names this device's published identity. Forgetting it while signed in would make
 *   the next unlock look for a bundle that does not exist and mint a second device. (Account
 *   deletion removes it on its own, through `KeyStoreService.forgetDeviceId`.)
 * - the session hint is the app's own bookkeeping about the cookie, not user data; `logout` and
 *   `deleteAccount` already manage it.
 *
 * Literals rather than imports for the last two: `SessionService` calls into this file, and importing
 * its constants back would be a cycle. `browser-data.service.spec.ts` pins them to the real ones.
 */
export const FORGET_KEEP_KEYS: readonly string[] = [THEME_STORAGE_KEY, 'ns.device_id', 'mg.session-hint.v1'];

/**
 * What counts as this browser's local record: every `ns.*` key (confirmed safety numbers, pinned
 * peers, encrypted-chat memory, key-change refusals), every `mg.*` key (the maps preference and the
 * like) and the per-account "recently used" lists. UI layout preferences such as panel widths are
 * not data about the user and are left alone.
 */
export const FORGET_KEY_PREFIXES: readonly string[] = ['ns.', 'mg.', 'picker-recents:', 'reaction-recents.'];

/**
 * Remove this browser's local record. Returns the keys removed. Storage that is blocked or full of
 * errors is treated as already empty: there is nothing it could still be holding.
 */
export function forgetBrowserData(storage: Storage = localStorage): string[] {
    const removed: string[] = [];
    try {
        const keys: string[] = [];
        for (let index = 0; index < storage.length; index++) {
            const key = storage.key(index);
            if (key !== null) {
                keys.push(key);
            }
        }
        for (const key of keys) {
            if (FORGET_KEEP_KEYS.includes(key) || !FORGET_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
                continue;
            }
            storage.removeItem(key);
            removed.push(key);
        }
    } catch {
        // Storage is unavailable; there is nothing to forget.
    }
    return removed;
}

/** The JSON maps in `FORGET_KEY_PREFIXES` that are keyed by account: `<account>:...`, or `<chat>|<account>:...`. */
const ACCOUNT_KEYED_MAPS = ['ns.trusted_peers', 'ns.private_peers', 'ns.encrypted_chats', 'ns.refusals'];

/**
 * Remove only what this browser remembers for one account: that account's entries in the confirmed
 * numbers, pinned peers, encrypted-chat memory and refusals, and its "recently used" lists. What
 * belongs to other accounts on the same browser, and the maps preference, stay.
 *
 * This is what deleting an account always does, whatever the user ticked: the entries are about the
 * account's own contacts and mean nothing once it is gone. Returns the keys it changed or removed.
 */
export function forgetAccountData(accountId: string, storage: Storage = localStorage): string[] {
    const touched: string[] = [];
    if (!accountId) {
        return touched;
    }
    const mine = (key: string) => key.startsWith(`${accountId}:`) || key.includes(`|${accountId}:`);
    try {
        for (const mapKey of ACCOUNT_KEYED_MAPS) {
            const raw = storage.getItem(mapKey);
            if (raw === null) {
                continue;
            }
            let parsed: unknown;
            try {
                parsed = JSON.parse(raw);
            } catch {
                continue;
            }
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                continue;
            }
            const entries = Object.entries(parsed as Record<string, unknown>);
            const kept = entries.filter(([key]) => !mine(key));
            if (kept.length === entries.length) {
                continue;
            }
            if (kept.length === 0) {
                storage.removeItem(mapKey);
            } else {
                storage.setItem(mapKey, JSON.stringify(Object.fromEntries(kept)));
            }
            touched.push(mapKey);
        }

        const keys: string[] = [];
        for (let index = 0; index < storage.length; index++) {
            const key = storage.key(index);
            if (key !== null) {
                keys.push(key);
            }
        }
        for (const key of keys) {
            if (key.startsWith(`picker-recents:${accountId}:`) || key === `reaction-recents.v1:${accountId}`) {
                storage.removeItem(key);
                touched.push(key);
            }
        }
    } catch {
        // Storage is unavailable; there is nothing to forget.
    }
    return touched;
}

/**
 * How the page is reloaded. A token so specs can observe it: a real reload would end the test run.
 */
export const PAGE_NAVIGATE = new InjectionToken<(url: string) => void>('PAGE_NAVIGATE', {
    providedIn: 'root',
    factory: () => (url) => window.location.assign(url),
});

/**
 * "Forget this browser".
 *
 * Clearing storage alone is not enough: the trust store, the membership pins and the key-change
 * state hold what they read at start-up in memory and merge it back into storage on their next write,
 * which would quietly restore what the user just removed. A full page load starts every one of them
 * from the emptied storage. The key store is memory-only, so the reload also means unlocking again,
 * and the page says so before it is done.
 */
@Injectable({ providedIn: 'root' })
export class BrowserDataService {
    private readonly navigate = inject(PAGE_NAVIGATE);

    /** Clear the local record and load `url` fresh. */
    forgetAndReload(url = '/'): void {
        forgetBrowserData();
        this.navigate(url);
    }

    /** Load `url` with a fresh page, for the sign-out paths that have already cleared storage. */
    reloadTo(url: string): void {
        this.navigate(url);
    }
}
