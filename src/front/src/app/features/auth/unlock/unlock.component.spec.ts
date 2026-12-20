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
