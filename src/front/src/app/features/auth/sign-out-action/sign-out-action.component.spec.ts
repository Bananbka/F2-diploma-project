import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { SessionService } from '../../../core/services/session.service';
import { SignOutActionComponent } from './sign-out-action.component';

describe('SignOutActionComponent', () => {
    const setup = (user: unknown) => {
        const session = { user: signal(user), logout: jasmine.createSpy('logout').and.resolveTo() };
        const router = jasmine.createSpyObj<Router>('Router', ['navigateByUrl']);
        router.navigateByUrl.and.resolveTo(true);
        TestBed.configureTestingModule({
            providers: [
                { provide: SessionService, useValue: session },
                { provide: Router, useValue: router },
            ],
        });
        const fixture = TestBed.createComponent(SignOutActionComponent);
        fixture.detectChanges();
        return { fixture, session, router, root: fixture.nativeElement as HTMLElement };
    };

    it('shows only a plain Sign out when the account is not known yet (verification)', () => {
        const { root } = setup(null);
        expect(root.textContent).not.toContain('Signed in as');
        expect(root.querySelector('button')!.textContent).toContain('Sign out');
    });

    it('signs out and navigates to /login', async () => {
        const { fixture, session, router, root } = setup({ full_name: 'Ada', username: 'ada' });
        root.querySelector<HTMLButtonElement>('button')!.click();
        await fixture.whenStable();
        expect(session.logout).toHaveBeenCalled();
        expect(router.navigateByUrl).toHaveBeenCalledWith('/login');
    });
});
