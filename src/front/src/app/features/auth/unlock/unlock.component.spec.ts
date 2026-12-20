import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';

import { SessionService } from '../../../core/services/session.service';
import { UnlockComponent } from './unlock.component';

describe('UnlockComponent', () => {
    let fixture: ComponentFixture<UnlockComponent>;
    let root: HTMLElement;
    let session: { user: ReturnType<typeof signal>; unlock: jasmine.Spy; logout: jasmine.Spy };
    let router: jasmine.SpyObj<Router>;

    beforeEach(() => {
        session = {
            user: signal({ id: 'u1', full_name: 'Ada Lovelace', username: 'ada' }),
            unlock: jasmine.createSpy('unlock').and.resolveTo('wrong-password'),
            logout: jasmine.createSpy('logout').and.resolveTo(),
        };
        router = jasmine.createSpyObj<Router>('Router', ['navigateByUrl']);
        router.navigateByUrl.and.resolveTo(true);
        TestBed.configureTestingModule({
            providers: [
                { provide: SessionService, useValue: session },
                { provide: Router, useValue: router },
                { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: new Map() } } },
            ],
        });
        fixture = TestBed.createComponent(UnlockComponent);
        fixture.detectChanges();
        root = fixture.nativeElement as HTMLElement;
        // Skip the double animation frame of the real flow; only the outcome matters here.
        spyOn(fixture.componentInstance as unknown as { nextFrame: () => Promise<void> }, 'nextFrame').and.resolveTo();
    });

    const signOutButton = () => root.querySelector<HTMLButtonElement>('app-sign-out-action .sign-out')!;

    async function failAttempt(): Promise<void> {
        fixture.componentInstance.form.setValue({ password: 'nope' });
        await fixture.componentInstance.run();
        fixture.detectChanges();
    }

    it('always offers Sign out and names the account', () => {
        expect(signOutButton()).not.toBeNull();
        expect(signOutButton().disabled).toBeFalse();
        expect(root.textContent).toContain('Signed in as');
        expect(root.textContent).toContain('Ada Lovelace');
        expect(root.textContent).toContain('@ada');
    });

    it('Sign out ends the session and goes to /login with no returnUrl', async () => {
        signOutButton().click();
        await fixture.whenStable();
        expect(session.logout).toHaveBeenCalledTimes(1);
        expect(router.navigateByUrl).toHaveBeenCalledOnceWith('/login');
    });

    it('still leaves when the server call fails', async () => {
        session.logout.and.rejectWith(new Error('offline'));
        signOutButton().click();
        await fixture.whenStable();
        expect(router.navigateByUrl).toHaveBeenCalledOnceWith('/login');
    });

    it('is not tied to whether keys are unlocked: it does not consult the key state', async () => {
        expect(session.unlock).not.toHaveBeenCalled();
        signOutButton().click();
        await fixture.whenStable();
        expect(session.logout).toHaveBeenCalled();
    });

    it('names the real stage while working and never shows a progress bar', async () => {
        let release!: () => void;
        session.unlock.and.callFake(async (_pw: string, onStage: (s: string) => Promise<void>) => {
            await onStage('deriving');
            await new Promise<void>((resolve) => (release = resolve));
            return 'wrong-password';
        });
        fixture.componentInstance.form.setValue({ password: 'pw' });
        const run = fixture.componentInstance.run();
        for (let i = 0; i < 5; i++) await Promise.resolve();
        fixture.detectChanges();
        expect(root.querySelector('[data-testid="stage"]')!.textContent).toContain('Argon2id');
        expect(root.querySelector('.mark .facet')).not.toBeNull();
        // Each facet has its own idle-loop layer between the exit wrapper and the fold, so nothing shares a transform.
        expect(root.querySelectorAll('.leaf > .sway > .facet').length).toBe(3);
        expect(root.querySelector('[role="progressbar"]')).toBeNull();
        expect(root.querySelector('[aria-live="polite"]')).not.toBeNull();
        release();
        await run;
        fixture.detectChanges();
        expect(root.querySelector('.mark')).toBeNull();
        expect(root.querySelector('#password')).not.toBeNull();
    });

    it('plays the shard burst on success, then navigates', async () => {
        let markWhileWorking: Element | null = null;
        session.unlock.and.callFake(async (_pw: string, onStage: (s: string) => Promise<void>) => {
            await onStage('opening');
            fixture.detectChanges();
            markWhileWorking = root.querySelector('.mark');
            return 'unlocked';
        });
        spyOn(fixture.componentInstance as unknown as { burst: () => Promise<void> }, 'burst').and.callFake(() => {
            fixture.detectChanges();
            expect(root.querySelectorAll('.shard').length).toBeGreaterThan(30);
            expect(root.textContent).toContain('Unlocked');
            // Same logo element as in the working state: nothing was re-created, so nothing restarts.
            expect(markWhileWorking).not.toBeNull();
            expect(root.querySelector('.mark')).toBe(markWhileWorking);
            expect(root.querySelectorAll('.leaf.out').length).toBe(3);
            expect(router.navigateByUrl).not.toHaveBeenCalled();
            return Promise.resolve();
        });
        fixture.componentInstance.form.setValue({ password: 'pw' });
        await fixture.componentInstance.run();
        expect(router.navigateByUrl).toHaveBeenCalledOnceWith('/chats');
    });

    it('does not navigate if the screen is left during the burst', async () => {
        session.unlock.and.resolveTo('unlocked');
        fixture.componentInstance.form.setValue({ password: 'pw' });
        const run = fixture.componentInstance.run();
        await new Promise((r) => setTimeout(r, 20));
        fixture.destroy();
        await run;
        expect(router.navigateByUrl).not.toHaveBeenCalled();
    });

    it('does not fall back to the password form when navigation fails after a successful unlock', async () => {
        session.unlock.and.resolveTo('unlocked');
        router.navigateByUrl.and.rejectWith(new Error('nav'));
        spyOn(fixture.componentInstance as unknown as { burst: () => Promise<void> }, 'burst').and.resolveTo();
        fixture.componentInstance.form.setValue({ password: 'pw' });
        await fixture.componentInstance.run();
        expect(fixture.componentInstance.phase()).toBe('done');
        expect(fixture.componentInstance.error()).toBeNull();
    });

    it('shows the forgot-password hint only after three wrong passwords', async () => {
        await failAttempt();
        await failAttempt();
        expect(root.querySelector('[data-testid="forgot-hint"]')).toBeNull();
        await failAttempt();
        const hint = root.querySelector('[data-testid="forgot-hint"]')!;
        expect(hint).not.toBeNull();
        expect(hint.textContent).toContain('Forgot your password?');
        expect(hint.textContent).toContain('past messages unreadable');
    });

    it('the hint signs out first, then opens the reset flow', async () => {
        await failAttempt();
        await failAttempt();
        await failAttempt();
        root.querySelector<HTMLButtonElement>('.forgot-link')!.click();
        await fixture.whenStable();
        expect(session.logout).toHaveBeenCalled();
        expect(router.navigateByUrl).toHaveBeenCalledWith('/forgot-password');
    });
});
