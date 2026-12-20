import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, RouterStateSnapshot, UrlTree } from '@angular/router';

import { SessionService } from '../services/session.service';
import { authGuard, guestGuard, safeReturnUrl, unlockGuard } from './session.guards';

describe('session guards', () => {
    let user: ReturnType<typeof signal<{ id: string } | null>>;
    let unlocked: ReturnType<typeof signal<boolean>>;
    let restore: jasmine.Spy;
    let router: Router;

    const state = (url: string) => ({ url }) as RouterStateSnapshot;
    const run = (guard: typeof authGuard, url = '/chats') =>
        TestBed.runInInjectionContext(() => guard({} as never, state(url))) as Promise<boolean | UrlTree>;

    beforeEach(() => {
        user = signal<{ id: string } | null>(null);
        unlocked = signal(false);
        restore = jasmine.createSpy('restore').and.resolveTo(undefined);
        TestBed.configureTestingModule({
            providers: [
                provideRouter([]),
                {
                    provide: SessionService,
                    useValue: { user, isUnlocked: unlocked, isRestored: signal(true), restore },
                },
            ],
        });
        router = TestBed.inject(Router);
    });

    describe('safeReturnUrl', () => {
        it('keeps an in-app path with its query', () => {
            expect(safeReturnUrl('/chats/abc?x=1')).toBe('/chats/abc?x=1');
        });

        it('drops anything that could leave the app', () => {
            for (const bad of ['https://evil.test', '//evil.test', '/\\evil', 'chats', '', null, undefined, 3]) {
                expect(safeReturnUrl(bad)).withContext(String(bad)).toBeNull();
            }
        });

        it('treats the bare root and /chats as no returnUrl', () => {
            for (const v of ['/', '/?a=1', '/chats', '/chats/', '/#x']) {
                expect(safeReturnUrl(v)).withContext(v).toBeNull();
            }
            expect(safeReturnUrl('/chats/abc')).toBe('/chats/abc');
        });

        it('never returns to an auth screen', () => {
            for (const path of [
                '/login',
                '/login/',
                '/Login',
                '/unlock?x=1',
                '/register',
                '/forgot-password?u=1',
                '/%2f%2fevil',
            ]) {
                expect(safeReturnUrl(path)).withContext(path).toBeNull();
            }
        });
    });

    describe('guestGuard', () => {
        it('lets a signed-out visitor open a guest page such as /register', async () => {
            expect(await run(guestGuard, '/register')).toBeTrue();
        });

        it('still sends a signed-in user on to the app, or the unlock screen', async () => {
            user.set({ id: 'u' });
            expect(router.serializeUrl((await run(guestGuard, '/register')) as UrlTree)).toBe('/unlock');
            unlocked.set(true);
            expect(router.serializeUrl((await run(guestGuard, '/register')) as UrlTree)).toBe('/chats');
        });
    });

    describe('authGuard', () => {
        it('remembers the requested page when sending a sealed session to unlock', async () => {
            user.set({ id: 'u' });

            const tree = (await run(authGuard, '/chats/abc')) as UrlTree;

            expect(router.serializeUrl(tree)).toBe('/unlock?returnUrl=%2Fchats%2Fabc');
        });

        it('remembers it for a signed-out visitor too', async () => {
            expect(router.serializeUrl((await run(authGuard, '/chats/abc')) as UrlTree)).toBe(
                '/login?returnUrl=%2Fchats%2Fabc'
            );
        });

        it('lets an unlocked session through', async () => {
            user.set({ id: 'u' });
            unlocked.set(true);
            expect(await run(authGuard)).toBeTrue();
        });
    });

    describe('unlockGuard', () => {
        it('lets a signed-in, sealed session see the unlock screen', async () => {
            user.set({ id: 'u' });
            expect(await run(unlockGuard, '/unlock?returnUrl=%2Fchats%2Fabc')).toBeTrue();
        });
    });
});
