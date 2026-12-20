import { computed, inject, Injectable, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { BlockApiService, BlockedUser } from './block-api.service';
import { PrivacyApiService, PrivacySettings } from './privacy-api.service';
import { SessionService } from './session.service';

export type PrivacySwitch = keyof PrivacySettings;

/**
 * The signed-in user's privacy switches and block list.
 *
 * Both are held per account: they are re-read when the account changes, so a second account in the
 * same tab never sees the first one's list. A switch is applied at once and put back if the server
 * refuses it, because a toggle that silently did not take is worse than one that flickers.
 */
@Injectable({ providedIn: 'root' })
export class PrivacyStoreService {
    private readonly privacyApi = inject(PrivacyApiService);
    private readonly blockApi = inject(BlockApiService);
    private readonly session = inject(SessionService);

    readonly settings = signal<PrivacySettings | null>(null);
    readonly blocked = signal<BlockedUser[]>([]);
    readonly loading = signal(false);
    readonly loadFailed = signal(false);
    /** The blocked list itself was fetched (it is read on its own by chat info). */
    readonly blockedLoaded = signal(false);

    readonly blockedIds = computed(() => new Set(this.blocked().map((user) => user.id)));

    private loadedFor: string | null = null;
    private blockedFor: string | null = null;

    /** Fetch the switches and the block list. Quiet on repeat calls for the same account unless `force`. */
    async load(force = false): Promise<void> {
        const me = this.session.user()?.id ?? null;
        if (!me) {
            this.clear();
            return;
        }
        if (!force && this.loadedFor === me && this.blockedFor === me) {
            return;
        }
        this.loading.set(true);
        this.loadFailed.set(false);
        try {
            const [settings, blocked] = await Promise.all([
                firstValueFrom(this.privacyApi.getPrivacy()),
                firstValueFrom(this.blockApi.list()),
            ]);
            this.settings.set(settings);
            this.blocked.set(blocked);
            this.loadedFor = me;
            this.blockedFor = me;
            this.blockedLoaded.set(true);
        } catch {
            this.loadFailed.set(true);
        } finally {
            this.loading.set(false);
        }
    }

    /** Just the block list, for screens that only need to know who is blocked. */
    async loadBlocked(): Promise<void> {
        const me = this.session.user()?.id ?? null;
        if (!me) {
            this.clear();
            return;
        }
        if (this.blockedFor === me) {
            return;
        }
        try {
            this.blocked.set(await firstValueFrom(this.blockApi.list()));
            this.blockedFor = me;
            this.blockedLoaded.set(true);
        } catch {
            // The caller shows the action as unavailable rather than guessing who is blocked.
        }
    }

    /** Change one switch. Resolves to whether the server accepted it; on refusal the old value is restored. */
    async setSwitch(key: PrivacySwitch, value: boolean): Promise<boolean> {
        const before = this.settings();
        if (!before) {
            return false;
        }
        this.settings.set({ ...before, [key]: value });
        try {
            this.settings.set(await firstValueFrom(this.privacyApi.patchPrivacy({ [key]: value })));
            return true;
        } catch {
            this.settings.set(before);
            return false;
        }
    }

    async block(user: { id: string; full_name: string; username: string; avatar_url?: string | null }): Promise<boolean> {
        try {
            await firstValueFrom(this.blockApi.block(user.id));
        } catch {
            return false;
        }
        this.blocked.update((list) =>
            list.some((entry) => entry.id === user.id)
                ? list
                : [
                      ...list,
                      {
                          id: user.id,
                          full_name: user.full_name,
                          username: user.username,
                          avatar_url: user.avatar_url ?? null,
                      },
                  ]
        );
        return true;
    }

    async unblock(userId: string): Promise<boolean> {
        try {
            await firstValueFrom(this.blockApi.unblock(userId));
        } catch {
            return false;
        }
        this.blocked.update((list) => list.filter((entry) => entry.id !== userId));
        return true;
    }

    clear(): void {
        this.settings.set(null);
        this.blocked.set([]);
        this.blockedLoaded.set(false);
        this.loadedFor = null;
        this.blockedFor = null;
    }
}
