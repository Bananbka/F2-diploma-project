import { HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable, signal } from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import { LEGAL_VERSION } from '../legal/legal-version';
import { UserProfile } from '../models/chat.model';
import { AppearanceStore } from './appearance-store.service';
import { AuthApiService, RegisterRequest, RewrappedIdentity } from './auth-api.service';
import { forgetAccountData, forgetBrowserData } from './browser-data.service';
import { CryptoApiService } from './crypto-api.service';
import { KeyStoreService, UnlockStageReporter } from './key-store.service';
import { MessageService } from './message.service';
import { ProfileApiService } from './profile-api.service';
import { WebSocketService } from './websocket.service';

/**
 * The v1 protocol does not use RSA, but `POST /auth/register` still requires the pre-migration
 * `public_key` / `encrypted_private_key` columns. Real key material is published separately to
 * `POST /crypto/identity` once the account can authenticate, so sending a marker here is more
 * honest than minting an RSA pair nothing will ever use.
 */
const LEGACY_KEY_PLACEHOLDER = 'legacy-rsa-unused-v1';

/**
 * "A session probably exists in this browser." Not a credential and not trusted for anything: the
 * httpOnly cookies remain the only authority, and a wrong hint costs one failed probe. Its only job
 * is to let a signed-out visitor skip `GET /profile/me` and `POST /auth/refresh`, which could only
 * ever answer 401 and showed in the console as failures.
 */
export const SESSION_HINT_KEY = 'mg.session-hint.v1';

function readHint(): boolean {
    try {
        return localStorage.getItem(SESSION_HINT_KEY) === '1';
    } catch {
        // Storage blocked: probe as before rather than assume there is no session.
        return true;
    }
}

function writeHint(present: boolean): void {
    try {
        if (present) {
            localStorage.setItem(SESSION_HINT_KEY, '1');
        } else {
            localStorage.removeItem(SESSION_HINT_KEY);
        }
    } catch {
        // Nothing to do; the hint is an optimisation.
    }
}

export interface RegisterInput {
    fullName: string;
    username: string;
    email: string;
    /** Optional: an empty string means none, and nothing is sent. */
    phoneNumber: string;
    password: string;
    /** The two checkboxes. Registration is refused without them, here and on the server. */
    confirmAge: boolean;
    acceptedTerms: boolean;
}

/**
 * Why an unlock did or did not succeed.
 *
 * `provisioned` is the first-login-after-registration case: the account exists but has no identity
 * for this device yet, so one is generated and published. It is not an error, and it must not be
 * reported as a bad password.
 */
export type UnlockOutcome = 'unlocked' | 'provisioned' | 'wrong-password';

/**
 * Who is signed in, and whether their keys are open.
 *
 * These are two separate facts and the UI depends on the distinction: a valid session cookie with a
 * locked key store can read the chat list but cannot decrypt a single message. Collapsing them
 * would let the app render an empty conversation as though there were nothing to read.
 */
@Injectable({ providedIn: 'root' })
export class SessionService {
    private readonly authApi = inject(AuthApiService);
    private readonly cryptoApi = inject(CryptoApiService);
    private readonly keyStore = inject(KeyStoreService);
    private readonly messages = inject(MessageService);
    private readonly ws = inject(WebSocketService);
    private readonly appearance = inject(AppearanceStore);
    private readonly profileApi = inject(ProfileApiService);
    private readonly router = inject(Router);

    private socketEndBound = false;
    private lastSocketRefresh = 0;
    private lastStallRefresh = 0;
    private socketRefreshing = false;

    readonly user = signal<UserProfile | null>(null);
    /** False until the initial `me()` probe settles, so guards do not redirect on a cold reload. */
    readonly isRestored = signal(false);

    readonly isUnlocked = this.keyStore.isUnlocked;

    /**
     * Probe the cookie session once at startup.
     *
     * The key store is memory-only by design, so a surviving cookie lands the user on the unlock
     * screen rather than straight into their chats. That prompt is the security measure working.
     */
    async restore(): Promise<void> {
        try {
            this.user.set(await firstValueFrom(this.authApi.me()));
            writeHint(true);
        } catch {
            this.user.set(null);
            writeHint(false);
        } finally {
            this.isRestored.set(true);
        }
    }

    /**
     * The app-start probe: `restore`, unless nothing suggests a session exists. A visitor who never
     * signed in here (or signed out) is a guest without asking the server, so no 401 is provoked.
     */
    async bootstrap(): Promise<void> {
        if (readHint()) {
            await this.restore();
            return;
        }
        this.user.set(null);
        this.isRestored.set(true);
    }

    async register(input: RegisterInput): Promise<void> {
        // The form already blocks this; a caller that skips the form must not skip the consent.
        if (!input.confirmAge || !input.acceptedTerms) {
            throw new Error('age and terms must be confirmed');
        }
        const payload: RegisterRequest = {
            full_name: input.fullName,
            username: input.username,
            password: input.password,
            email: input.email,
            phone_number: input.phoneNumber.trim() || null,
            confirm_age: input.confirmAge,
            accepted_terms_version: LEGAL_VERSION,
            public_key: LEGACY_KEY_PLACEHOLDER,
            encrypted_private_key: LEGACY_KEY_PLACEHOLDER,
        };

        await firstValueFrom(this.authApi.register(payload));
        // Registration set the cookies; the verify screen reloads against them.
        writeHint(true);
    }

    /**
     * `POST /auth/register` already set the token cookies, so verifying promotes that same session
     * rather than starting a new one. The account is signed in from here — only its keys are missing.
     */
    async verifyEmail(email: string, otp: string): Promise<void> {
        this.user.set(await firstValueFrom(this.authApi.verifyEmail(email, otp)));
        writeHint(true);
    }

    async resendVerificationEmail(): Promise<void> {
        await firstValueFrom(this.authApi.resendVerificationEmail());
    }

    async login(username: string, password: string): Promise<void> {
        this.user.set(await firstValueFrom(this.authApi.login({ username, password })));
        writeHint(true);
    }

    /**
     * Open the key store, provisioning a first identity if this account has none.
     *
     * A brand-new account reaches here with nothing published, because registration happens before
     * the user can authenticate to `POST /crypto/identity`. Asking the server for the identity list
     * first is what separates "no keys yet" from "wrong password" — `KeyStoreService.unlock`
     * reports both as `false`.
     */
    async unlock(password: string, onStage?: UnlockStageReporter): Promise<UnlockOutcome> {
        const user = this.user();
        if (!user) {
            throw new Error('not signed in');
        }

        const identities = await firstValueFrom(this.cryptoApi.getOwnIdentities());

        if (identities.length === 0) {
            await onStage?.('deriving');
            await this.keyStore.createAndPublishIdentity(user.id, password);
            this.bindSocketEnd();
            this.ws.connect();
            return 'provisioned';
        }

        const opened = await this.keyStore.unlock(user.id, password, onStage);
        if (!opened) {
            return 'wrong-password';
        }

        this.bindSocketEnd();
        this.ws.connect();
        return 'unlocked';
    }

    /** React to the server ending the socket's session (close code 4401). Bound once. */
    private bindSocketEnd(): void {
        if (this.socketEndBound) {
            return;
        }
        this.socketEndBound = true;
        this.ws.sessionEnded.subscribe(() => void this.onSocketSessionEnded());
        this.ws.stalled.subscribe(() => void this.onSocketStalled());
    }

    /**
     * Reconnects keep failing before opening: the access cookie may have expired (laptop sleep) and
     * the handshake refusal is invisible to the browser. Try one silent refresh, at most once a
     * minute and never two at a time. Only a 401 from the refresh ends the session; a network error
     * leaves the backoff to keep trying.
     */
    private async onSocketStalled(): Promise<void> {
        const now = Date.now();
        if (this.socketRefreshing || now - this.lastStallRefresh < 60_000) {
            return;
        }
        this.lastStallRefresh = now;
        this.socketRefreshing = true;
        try {
            await firstValueFrom(this.authApi.refresh());
        } catch (error) {
            if (error instanceof HttpErrorResponse && error.status === 401) {
                await this.endSession();
            }
            return;
        } finally {
            this.socketRefreshing = false;
        }
        this.ws.connect();
    }

    /**
     * The same outcomes as an HTTP 401: try one token refresh and reconnect; if that fails, or the
     * socket is refused again straight after a refresh, the session is over. Never reconnect
     * blindly, which would loop forever against a revoked session.
     */
    private async onSocketSessionEnded(): Promise<void> {
        const now = Date.now();
        if (now - this.lastSocketRefresh > 10_000) {
            this.lastSocketRefresh = now;
            try {
                await firstValueFrom(this.authApi.refresh());
                this.ws.connect();
                return;
            } catch {
                // fall through to ending the session
            }
        }

        await this.endSession();
    }

    private async endSession(): Promise<void> {
        this.ws.disconnect();
        await this.keyStore.lock();
        this.messages.forgetOpened();
        this.appearance.clear();
        this.user.set(null);
        writeHint(false);
        void this.router.navigate(['/login']);
    }

    /** Request a reset OTP. The account is matched on username **and** email together. */
    async forgotPassword(username: string, email: string): Promise<void> {
        await firstValueFrom(this.authApi.forgotPassword({ username, email }));
    }

    /**
     * Reset a forgotten password, destroying the identity.
     *
     * There is nothing to re-wrap: the bundle was sealed under the password the user no longer has,
     * so the server revokes every device and identity key. The legacy RSA columns still have to be
     * supplied, hence the placeholder.
     *
     * The caller's tokens die with it — the server sets `force_logout` and issues no new cookies — so
     * local state is cleared here and the user must sign in again. On that login they will have no
     * identity, and `unlock` provisions a fresh one.
     */
    async resetPassword(username: string, otp: string, newPassword: string): Promise<void> {
        await firstValueFrom(
            this.authApi.resetPassword({
                username,
                otp,
                new_password: newPassword,
                new_public_key: LEGACY_KEY_PLACEHOLDER,
                new_encrypted_private_key: LEGACY_KEY_PLACEHOLDER,
            })
        );

        this.ws.disconnect();
        await this.keyStore.lock();
        this.messages.forgetOpened();
        this.appearance.clear();
        this.user.set(null);
        writeHint(false);
    }

    /**
     * Change a known password, keeping the identity.
     *
     * The bundle is re-sealed under the new password and sent in the same request. Two things make
     * that non-negotiable: the field is optional to the server, and the server cannot check that the
     * bundle actually opens — so omitting or mis-wrapping it locks the account out with a 200 OK.
     *
     * The re-wrap is therefore verified locally first, by unwrapping it with the new password before
     * anything is sent. A failure here is recoverable; the same failure server-side is not.
     */
    async changePassword(oldPassword: string, newPassword: string): Promise<void> {
        const identity = this.keyStore.currentIdentity;
        if (!identity) {
            throw new Error('key store is locked');
        }

        const identities = await firstValueFrom(this.cryptoApi.getOwnIdentities());
        const rewrapped: RewrappedIdentity[] = [];
        let thisDevice: Awaited<ReturnType<KeyStoreService['rewrapBundleFor']>> | null = null;

        for (const published of identities) {
            const bundle = await this.keyStore.rewrapBundleFor(published, oldPassword, newPassword);
            if (published.device_id === identity.deviceId) {
                thisDevice = bundle;
            }
            rewrapped.push({
                device_id: published.device_id,
                encrypted_private_bundle: bundle.encryptedPrivateBundle,
                kdf_params: bundle.kdfParams as unknown as Record<string, unknown>,
            });
        }

        await firstValueFrom(
            this.authApi.changePassword({
                old_password: oldPassword,
                new_password: newPassword,
                rewrapped_identities: rewrapped,
            })
        );

        // Only after the server accepted it: until then the old KEK is still the right one.
        if (thisDevice) {
            await this.keyStore.completePasswordChange(thisDevice);
        }
    }

    /**
     * Permanently delete the account, then drop every trace of it from this tab.
     *
     * Local state is cleared only after the server confirms: a wrong password (401) or a rate limit
     * (429) leaves the account fully intact and the user still signed in, so tearing the keys down
     * early would strand a live account. Once it succeeds the unwrapped keys, retained plaintext and
     * socket go, exactly as on logout, plus the device id — the server keeps the deleted account's
     * public keys under it.
     *
     * This browser's local record for the account (`forgetAccountData`) goes with it. Those records are
     * keyed by the account's own id, so they can never apply to a later account, and what they hold is
     * about the deleted account's contacts. The only thing this costs is a safety number the user
     * confirmed under an account that no longer exists. `forgetBrowser` (the dialog's checkbox) clears
     * the whole local record instead (`forgetBrowserData`).
     */
    async deleteAccount(password: string, deleteMessages = false, forgetBrowser = true): Promise<void> {
        const accountId = this.user()?.id ?? '';
        await firstValueFrom(this.profileApi.deleteAccount(password, deleteMessages));

        this.ws.disconnect();
        await this.keyStore.lock();
        this.keyStore.forgetDeviceId();
        this.messages.forgetOpened();
        this.appearance.clear();
        this.user.set(null);
        writeHint(false);
        // What this browser remembers for the account (confirmed safety numbers, pinned peers, recents)
        // is always removed: it is about the account's own contacts and means nothing once it is gone.
        // "Also forget this browser" widens that to everything, other accounts included. Callers that
        // want an in-memory-clean start follow this with a page load.
        forgetAccountData(accountId);
        if (forgetBrowser) {
            forgetBrowserData();
        }
    }

    /** Re-read the signed-in profile after something that changes it (email, phone, terms). */
    async refreshUser(): Promise<void> {
        this.user.set(await firstValueFrom(this.authApi.me()));
    }

    /** Record acceptance of the current terms for an account that has none on file. */
    async acceptTerms(): Promise<void> {
        await firstValueFrom(this.profileApi.acceptTerms(LEGAL_VERSION));
        await this.refreshUser();
    }

    /**
     * `forgetBrowser` is the unchecked-by-default box on the sign-out menu: also clear this browser's
     * local record (confirmed safety numbers and the rest). Done in the same `finally` as the rest of
     * the local clean-up, so a dead network cannot leave it undone.
     */
    async logout(forgetBrowser = false): Promise<void> {
        try {
            await firstValueFrom(this.authApi.logout());
        } finally {
            // Local state is cleared even if the server call fails: leaving unwrapped private keys
            // in memory after the user asked to leave is the worse outcome. Retained plaintext goes
            // too — it would otherwise outlive the keys that produced it.
            this.ws.disconnect();
            await this.keyStore.lock();
            this.messages.forgetOpened();
            this.appearance.clear();
            this.user.set(null);
            writeHint(false);
            if (forgetBrowser) {
                forgetBrowserData();
            }
        }
    }
}
