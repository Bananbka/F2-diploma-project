import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, Subject, throwError } from 'rxjs';

import { UserProfile } from '../models/chat.model';
import { AuthApiService } from './auth-api.service';
import { CryptoApiService } from './crypto-api.service';
import { IdentityMismatchError } from './crypto-errors';
import { KeyStoreService } from './key-store.service';
import { MessageService } from './message.service';
import { ProfileApiService } from './profile-api.service';
import { SESSION_HINT_KEY, SessionService } from './session.service';
import { WebSocketService } from './websocket.service';

describe('SessionService.deleteAccount', () => {
    let session: SessionService;
    let profileApi: jasmine.SpyObj<ProfileApiService>;
    let keyStore: jasmine.SpyObj<KeyStoreService>;
    let messages: jasmine.SpyObj<MessageService>;
    let ws: jasmine.SpyObj<WebSocketService>;

    beforeEach(() => {
        profileApi = jasmine.createSpyObj<ProfileApiService>('ProfileApiService', ['deleteAccount']);
        keyStore = jasmine.createSpyObj<KeyStoreService>('KeyStoreService', ['lock', 'forgetDeviceId']);
        (keyStore as unknown as { isUnlocked: unknown }).isUnlocked = signal(true);
        messages = jasmine.createSpyObj<MessageService>('MessageService', ['forgetOpened']);
        ws = jasmine.createSpyObj<WebSocketService>('WebSocketService', ['disconnect']);

        TestBed.configureTestingModule({
            providers: [
                SessionService,
                { provide: ProfileApiService, useValue: profileApi },
                { provide: KeyStoreService, useValue: keyStore },
                { provide: MessageService, useValue: messages },
                { provide: WebSocketService, useValue: ws },
                { provide: AuthApiService, useValue: {} },
                { provide: CryptoApiService, useValue: {} },
            ],
        });

        session = TestBed.inject(SessionService);
        session.user.set({ id: 'u1' } as UserProfile);
    });

    it('tears down keys, plaintext, socket and the user once the server confirms', async () => {
        profileApi.deleteAccount.and.returnValue(of({ message: 'Account deleted.' }));

        await session.deleteAccount('pw');

        expect(profileApi.deleteAccount).toHaveBeenCalledWith('pw', false);
        expect(ws.disconnect).toHaveBeenCalled();
        expect(keyStore.lock).toHaveBeenCalled();
        expect(keyStore.forgetDeviceId).toHaveBeenCalled();
        expect(messages.forgetOpened).toHaveBeenCalled();
        expect(session.user()).toBeNull();
    });

    /** A wrong password must leave a live account fully usable: keys stay unlocked, user stays set. */
    it('changes nothing locally when the server refuses', async () => {
        profileApi.deleteAccount.and.returnValue(
            throwError(() => new HttpErrorResponse({ status: 401, error: { error_code: 'INVALID_PASSWORD' } }))
        );

        await expectAsync(session.deleteAccount('wrong')).toBeRejected();

        expect(keyStore.lock).not.toHaveBeenCalled();
        expect(keyStore.forgetDeviceId).not.toHaveBeenCalled();
        expect(ws.disconnect).not.toHaveBeenCalled();
        expect(session.user()).not.toBeNull();
    });
});

describe('SessionService GDPR additions', () => {
    let session: SessionService;
    let profileApi: jasmine.SpyObj<ProfileApiService>;
    let authApi: jasmine.SpyObj<AuthApiService>;

    beforeEach(() => {
        localStorage.setItem('ns.trusted_peers', JSON.stringify({ 'u1:peer': { safetyNumber: '1', verifiedAt: 'x' } }));
        localStorage.setItem('ns.private_peers', JSON.stringify({ 'u2:chat': 'peer' }));
        localStorage.setItem('mg.maps-auto.v1', '1');
        profileApi = jasmine.createSpyObj<ProfileApiService>('ProfileApiService', ['deleteAccount', 'acceptTerms']);
        profileApi.deleteAccount.and.returnValue(of({}));
        profileApi.acceptTerms.and.returnValue(of({}));
        authApi = jasmine.createSpyObj<AuthApiService>('AuthApiService', ['me', 'register', 'logout']);
        authApi.register.and.returnValue(of({ id: 'u1' } as UserProfile));
        authApi.logout.and.returnValue(of(undefined as never));
        authApi.me.and.returnValue(of({ id: 'u1', terms_version: '1.0' } as UserProfile));
        const keyStore = jasmine.createSpyObj<KeyStoreService>('KeyStoreService', ['lock', 'forgetDeviceId']);
        (keyStore as unknown as { isUnlocked: unknown }).isUnlocked = signal(true);

        TestBed.configureTestingModule({
            providers: [
                SessionService,
                { provide: AuthApiService, useValue: authApi },
                { provide: ProfileApiService, useValue: profileApi },
                { provide: KeyStoreService, useValue: keyStore },
                { provide: MessageService, useValue: jasmine.createSpyObj('MessageService', ['forgetOpened']) },
                { provide: WebSocketService, useValue: jasmine.createSpyObj('WebSocketService', ['disconnect']) },
                { provide: CryptoApiService, useValue: {} },
            ],
        });
        session = TestBed.inject(SessionService);
        session.user.set({ id: 'u1' } as UserProfile);
    });

    afterEach(() => {
        for (const key of ['ns.trusted_peers', 'ns.private_peers', 'mg.maps-auto.v1', SESSION_HINT_KEY]) {
            localStorage.removeItem(key);
        }
    });

    const input = { fullName: 'A', username: 'alice_k', email: 'a@b.co', phoneNumber: '', password: 'p'.repeat(12) };

    it('registers with the age confirmation and the terms version, and no phone when none was given', async () => {
        await session.register({ ...input, confirmAge: true, acceptedTerms: true });

        const sent = authApi.register.calls.mostRecent().args[0];
        expect(sent.confirm_age).toBeTrue();
        expect(sent.accepted_terms_version).toBe('1.0');
        expect(sent.phone_number).toBeNull();
    });

    it('sends a phone number when one was given', async () => {
        await session.register({ ...input, phoneNumber: ' +380501234567 ', confirmAge: true, acceptedTerms: true });

        expect(authApi.register.calls.mostRecent().args[0].phone_number).toBe('+380501234567');
    });

    it('refuses to register without both consents, before anything is sent', async () => {
        await expectAsync(session.register({ ...input, confirmAge: true, acceptedTerms: false })).toBeRejected();
        await expectAsync(session.register({ ...input, confirmAge: false, acceptedTerms: true })).toBeRejected();
        expect(authApi.register).not.toHaveBeenCalled();
    });

    it('records acceptance of the terms and re-reads the profile', async () => {
        await session.acceptTerms();

        expect(profileApi.acceptTerms).toHaveBeenCalledWith('1.0');
        expect(session.user()?.terms_version).toBe('1.0');
    });

    it('passes the message choice on, and by default clears everything this browser holds', async () => {
        await session.deleteAccount('pw', true);

        expect(profileApi.deleteAccount).toHaveBeenCalledWith('pw', true);
        expect(localStorage.getItem('ns.trusted_peers')).toBeNull();
        expect(localStorage.getItem('ns.private_peers')).toBeNull();
        expect(localStorage.getItem('mg.maps-auto.v1')).toBeNull();
    });

    it('with the box unticked, still removes the deleted account\'s own records but keeps the rest', async () => {
        await session.deleteAccount('pw', false, false);

        expect(localStorage.getItem('ns.trusted_peers')).toBeNull();
        expect(JSON.parse(localStorage.getItem('ns.private_peers')!)).toEqual({ 'u2:chat': 'peer' });
        expect(localStorage.getItem('mg.maps-auto.v1')).toBe('1');
    });

    it('keeps this browser\'s record on an ordinary sign-out, and clears it when asked', async () => {
        await session.logout();
        expect(localStorage.getItem('ns.trusted_peers')).not.toBeNull();

        await session.logout(true);
        expect(localStorage.getItem('ns.trusted_peers')).toBeNull();
        expect(localStorage.getItem('mg.maps-auto.v1')).toBeNull();
    });
});

describe('SessionService socket session end (close code 4401)', () => {
    let session: SessionService;
    let authApi: { refresh: jasmine.Spy };
    let keyStore: jasmine.SpyObj<KeyStoreService>;
    let ws: {
        connect: jasmine.Spy;
        disconnect: jasmine.Spy;
        sessionEnded: Subject<void>;
        stalled: Subject<void>;
    };
    let router: jasmine.SpyObj<Router>;

    beforeEach(async () => {
        authApi = { refresh: jasmine.createSpy('refresh') };
        keyStore = jasmine.createSpyObj<KeyStoreService>('KeyStoreService', ['lock', 'unlock']);
        (keyStore as unknown as { isUnlocked: unknown }).isUnlocked = signal(true);
        keyStore.lock.and.resolveTo();
        keyStore.unlock.and.resolveTo(true);
        ws = {
            connect: jasmine.createSpy('connect'),
            disconnect: jasmine.createSpy('disconnect'),
            sessionEnded: new Subject<void>(),
            stalled: new Subject<void>(),
        };
        router = jasmine.createSpyObj<Router>('Router', ['navigate']);

        TestBed.configureTestingModule({
            providers: [
                SessionService,
                { provide: AuthApiService, useValue: authApi },
                { provide: CryptoApiService, useValue: { getOwnIdentities: () => of([{}]) } },
                { provide: KeyStoreService, useValue: keyStore },
                { provide: MessageService, useValue: jasmine.createSpyObj('MessageService', ['forgetOpened']) },
                { provide: WebSocketService, useValue: ws },
                { provide: ProfileApiService, useValue: {} },
                { provide: Router, useValue: router },
            ],
        });
        session = TestBed.inject(SessionService);
        session.user.set({ id: 'u1' } as UserProfile);
        await session.unlock('pw'); // binds the socket-end handler and connects once
        ws.connect.calls.reset();
    });

    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

    /** H1: a mismatch between the opened keys and the reported account is not a wrong password. */
    it('lets an identity mismatch through as an error and does not connect', async () => {
        keyStore.unlock.and.rejectWith(new IdentityMismatchError());

        await expectAsync(session.unlock('pw')).toBeRejectedWithError(IdentityMismatchError);

        expect(ws.connect).not.toHaveBeenCalled();
    });

    it('refreshes the token and reconnects once when that works', async () => {
        authApi.refresh.and.returnValue(of({}));

        ws.sessionEnded.next();
        await settle();

        expect(authApi.refresh).toHaveBeenCalledTimes(1);
        expect(ws.connect).toHaveBeenCalled();
        expect(keyStore.lock).not.toHaveBeenCalled();
    });

    it('locks the key store, drops the user and goes to login when the refresh fails', async () => {
        authApi.refresh.and.returnValue(throwError(() => new HttpErrorResponse({ status: 401 })));

        ws.sessionEnded.next();
        await settle();

        expect(keyStore.lock).toHaveBeenCalled();
        expect(session.user()).toBeNull();
        expect(router.navigate).toHaveBeenCalledWith(['/login']);
    });

    it('stalled socket (repeated 1006): one silent refresh, then reconnect', async () => {
        authApi.refresh.and.returnValue(of({}));

        ws.stalled.next();
        await settle();

        expect(authApi.refresh).toHaveBeenCalledTimes(1);
        expect(ws.connect).toHaveBeenCalledTimes(1);
        expect(keyStore.lock).not.toHaveBeenCalled();
    });

    it('stalled socket: a 401 from the refresh ends the session like 4401', async () => {
        authApi.refresh.and.returnValue(throwError(() => new HttpErrorResponse({ status: 401 })));

        ws.stalled.next();
        await settle();

        expect(ws.connect).not.toHaveBeenCalled();
        expect(ws.disconnect).toHaveBeenCalled();
        expect(keyStore.lock).toHaveBeenCalled();
        expect(session.user()).toBeNull();
        expect(router.navigate).toHaveBeenCalledWith(['/login']);
    });

    it('stalled socket: a network failure keeps the session and the backoff', async () => {
        authApi.refresh.and.returnValue(throwError(() => new HttpErrorResponse({ status: 0 })));

        ws.stalled.next();
        await settle();

        expect(keyStore.lock).not.toHaveBeenCalled();
        expect(router.navigate).not.toHaveBeenCalled();
    });

    it('stalled socket does not loop: repeated stalls refresh at most once a minute', async () => {
        authApi.refresh.and.returnValue(of({}));

        ws.stalled.next();
        ws.stalled.next();
        await settle();
        ws.stalled.next();
        await settle();

        expect(authApi.refresh).toHaveBeenCalledTimes(1);
    });

    it('does not loop: a second 4401 straight after a refresh ends the session', async () => {
        authApi.refresh.and.returnValue(of({}));

        ws.sessionEnded.next();
        await settle();
        ws.sessionEnded.next();
        await settle();

        expect(authApi.refresh).toHaveBeenCalledTimes(1);
        expect(keyStore.lock).toHaveBeenCalled();
        expect(router.navigate).toHaveBeenCalledWith(['/login']);
    });
});

describe('SessionService.changePassword', () => {
    it('adopts the new KEK for this device only after the server accepts', async () => {
        const wrapped = { encryptedPrivateBundle: 'b', kdfParams: {}, kek: new Uint8Array(32) };
        const keyStore = jasmine.createSpyObj<KeyStoreService>('KeyStoreService', [
            'rewrapBundleFor',
            'completePasswordChange',
        ]);
        (keyStore as unknown as { isUnlocked: unknown }).isUnlocked = signal(true);
        Object.defineProperty(keyStore, 'currentIdentity', { value: { deviceId: 'd1' } });
        keyStore.rewrapBundleFor.and.resolveTo(wrapped as never);
        const changePassword = jasmine.createSpy('changePassword').and.returnValue(throwError(() => new Error('no')));

        TestBed.configureTestingModule({
            providers: [
                SessionService,
                { provide: AuthApiService, useValue: { changePassword } },
                { provide: CryptoApiService, useValue: { getOwnIdentities: () => of([{ device_id: 'd1' }]) } },
                { provide: KeyStoreService, useValue: keyStore },
                { provide: MessageService, useValue: {} },
                { provide: WebSocketService, useValue: {} },
                { provide: ProfileApiService, useValue: {} },
            ],
        });
        const session = TestBed.inject(SessionService);

        await expectAsync(session.changePassword('old', 'new')).toBeRejected();
        expect(keyStore.completePasswordChange).not.toHaveBeenCalled();

        changePassword.and.returnValue(of({}));
        await session.changePassword('old', 'new');
        expect(keyStore.completePasswordChange).toHaveBeenCalledWith(wrapped as never);
    });
});


describe('SessionService.bootstrap (session hint)', () => {
    let session: SessionService;
    let authApi: jasmine.SpyObj<AuthApiService>;

    beforeEach(() => {
        localStorage.removeItem(SESSION_HINT_KEY);
        authApi = jasmine.createSpyObj<AuthApiService>('AuthApiService', ['me', 'login', 'logout']);
        const keyStore = jasmine.createSpyObj<KeyStoreService>('KeyStoreService', ['lock']);
        (keyStore as unknown as { isUnlocked: unknown }).isUnlocked = signal(false);

        TestBed.configureTestingModule({
            providers: [
                SessionService,
                { provide: AuthApiService, useValue: authApi },
                { provide: KeyStoreService, useValue: keyStore },
                { provide: MessageService, useValue: jasmine.createSpyObj('MessageService', ['forgetOpened']) },
                { provide: WebSocketService, useValue: jasmine.createSpyObj('WebSocketService', ['disconnect']) },
                { provide: CryptoApiService, useValue: {} },
                { provide: ProfileApiService, useValue: {} },
            ],
        });
        session = TestBed.inject(SessionService);
    });

    afterEach(() => localStorage.removeItem(SESSION_HINT_KEY));

    it('treats a visitor with no hint as a guest without calling the server (no 401 noise)', async () => {
        await session.bootstrap();

        expect(authApi.me).not.toHaveBeenCalled();
        expect(session.user()).toBeNull();
        expect(session.isRestored()).toBeTrue();
    });

    it('probes the cookie session when a hint says one may exist, and keeps the hint on success', async () => {
        localStorage.setItem(SESSION_HINT_KEY, '1');
        authApi.me.and.returnValue(of({ id: 'u1' } as UserProfile));

        await session.bootstrap();

        expect(authApi.me).toHaveBeenCalledTimes(1);
        expect(session.user()?.id).toBe('u1');
        expect(localStorage.getItem(SESSION_HINT_KEY)).toBe('1');
    });

    it('drops a stale hint when the probe fails, so the next visit makes no call', async () => {
        localStorage.setItem(SESSION_HINT_KEY, '1');
        authApi.me.and.returnValue(throwError(() => new HttpErrorResponse({ status: 401 })));

        await session.bootstrap();

        expect(session.user()).toBeNull();
        expect(localStorage.getItem(SESSION_HINT_KEY)).toBeNull();
    });

    it('sets the hint on login and clears it on logout', async () => {
        authApi.login.and.returnValue(of({ id: 'u1' } as UserProfile));
        authApi.logout.and.returnValue(of(undefined as never));

        await session.login('a', 'b');
        expect(localStorage.getItem(SESSION_HINT_KEY)).toBe('1');

        await session.logout();
        expect(localStorage.getItem(SESSION_HINT_KEY)).toBeNull();
    });
});
