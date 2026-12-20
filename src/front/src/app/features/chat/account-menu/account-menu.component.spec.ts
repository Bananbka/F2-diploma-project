import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { SessionService } from '../../../core/services/session.service';
import { SettingsService } from '../../settings/settings.service';
import { AccountMenuComponent } from './account-menu.component';

describe('AccountMenuComponent', () => {
    let fixture: ComponentFixture<AccountMenuComponent>;
    let root: HTMLElement;
    let session: { user: ReturnType<typeof signal>; logout: jasmine.Spy };
    let settings: jasmine.SpyObj<SettingsService>;
    let router: jasmine.SpyObj<Router>;

    beforeEach(() => {
        session = {
            user: signal({ id: 'u1', full_name: 'Ada Lovelace', username: 'ada', avatar_url: null }),
            logout: jasmine.createSpy('logout').and.resolveTo(),
        };
        settings = jasmine.createSpyObj<SettingsService>('SettingsService', ['open']);
        router = jasmine.createSpyObj<Router>('Router', ['navigate']);
        router.navigate.and.resolveTo(true);
        TestBed.configureTestingModule({
            providers: [
                { provide: SessionService, useValue: session },
                { provide: SettingsService, useValue: settings },
                { provide: Router, useValue: router },
            ],
        });
        fixture = TestBed.createComponent(AccountMenuComponent);
        fixture.detectChanges();
        root = fixture.nativeElement as HTMLElement;
    });

    const open = () => {
        root.querySelector<HTMLButtonElement>('.account-trigger')!.click();
        fixture.detectChanges();
    };
    const item = (text: string) =>
        [...root.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent!.includes(text))!;

    it('opens a menu naming the account, with profile, password, Settings and Sign out', () => {
        expect(root.querySelector('[role="menu"]')).toBeNull();
        open();
        expect(root.textContent).toContain('Ada Lovelace');
        expect(root.textContent).toContain('@ada');
        for (const label of ['Edit profile', 'Change password', 'Settings', 'Sign out']) {
            expect(item(label)).withContext(label).toBeDefined();
        }
    });

    it('opens Settings on the right tab and closes the menu', () => {
        open();
        item('Change password').click();
        expect(settings.open).toHaveBeenCalledWith('security', jasmine.any(HTMLElement));
        fixture.detectChanges();
        expect(root.querySelector('[role="menu"]')).toBeNull();
    });

    it('Sign out logs out and goes to /login', async () => {
        open();
        item('Sign out').click();
        await fixture.whenStable();
        expect(session.logout).toHaveBeenCalledWith();
        expect(router.navigate).toHaveBeenCalledWith(['/login']);
    });

    it('has no "forget this browser" box; that choice lives in Privacy', () => {
        open();
        expect(root.querySelector('input[type="checkbox"]')).toBeNull();
    });

    it('closes on an outside click', () => {
        open();
        document.body.click();
        fixture.detectChanges();
        expect(root.querySelector('[role="menu"]')).toBeNull();
    });
});
