import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { routes } from '../../app.routes';
import { LEGAL_VERSION } from '../../core/legal/legal-version';
import { SessionService } from '../../core/services/session.service';
import { PrivacyNoticeComponent } from './privacy-notice.component';
import { TermsComponent } from './terms.component';

describe('Legal pages', () => {
    const user = signal<unknown>(null);

    beforeEach(() => {
        user.set(null);
        TestBed.configureTestingModule({
            providers: [provideRouter([]), { provide: SessionService, useValue: { user } }],
        });
    });

    function render<T>(type: new () => T): HTMLElement {
        const fixture: ComponentFixture<T> = TestBed.createComponent(type);
        fixture.detectChanges();
        return fixture.nativeElement as HTMLElement;
    }

    describe('routes', () => {
        it('are public: no guard of any kind on /privacy or /terms', () => {
            for (const path of ['privacy', 'terms']) {
                const route = routes.find((r) => r.path === path)!;
                expect(route).withContext(path).toBeTruthy();
                expect(route.canActivate).withContext(path).toBeUndefined();
                expect(route.canMatch).withContext(path).toBeUndefined();
            }
        });
    });

    describe('Privacy Notice', () => {
        it('states the version and the date, and what the server can and cannot see', () => {
            const page = render(PrivacyNoticeComponent);
            const text = page.textContent!.replace(/\s+/g, ' ');

            expect(text).toContain(`Version ${LEGAL_VERSION} · in effect from 20 Dec 2026`);
            expect(text).toContain('The server cannot see');
            expect(text).toContain('The text of messages in private chats and groups');
            expect(text).toContain('The server can see');
            expect(text).toContain('Channel posts: they are signed, not encrypted');
            expect(text).toContain('Your IP address when you sign in');
        });

        it('lists the retention rows and the six rights', () => {
            const page = render(PrivacyNoticeComponent);
            const text = page.textContent!.replace(/\s+/g, ' ');

            expect(text).toContain('unverified accounts: 72 hours');
            expect(text).toContain('365 days');
            expect(text).toContain('Get a copy of your data');
            expect(text).toContain('Object to processing');
            expect(text).toContain('Complain');
        });

        it('keeps what the project does not own as visible bracketed placeholders, never invented values', () => {
            const text = render(PrivacyNoticeComponent).textContent!.replace(/\s+/g, ' ');

            for (const placeholder of [
                '[NAME]',
                '[CONTACT EMAIL]',
                '[AUTHORITY NAME]',
                '[MAIL PROVIDER], [COUNTRY]',
                '[TO AGREE: e.g. 14 days]',
            ]) {
                expect(text).withContext(placeholder).toContain(placeholder);
            }
        });

        it('offers no link to earlier versions, because there are none', () => {
            expect(render(PrivacyNoticeComponent).textContent).not.toContain('earlier versions');
        });

        it('shows the sign-in link to a guest and the way back to the chats to a signed-in user', () => {
            const guest = render(PrivacyNoticeComponent);
            expect(guest.querySelector('.links')!.textContent).toContain('Sign in');

            user.set({ id: 'u1' });
            const member = render(PrivacyNoticeComponent);
            expect(member.querySelector('.links')!.textContent).toContain('Open chats');
        });

        it('links to the Terms of Use', () => {
            const hrefs = [...render(PrivacyNoticeComponent).querySelectorAll('a')].map((a) => a.getAttribute('href'));
            expect(hrefs).toContain('/terms');
        });
    });

    describe('Terms of Use', () => {
        it('states the version and the minimum age', () => {
            const text = render(TermsComponent).textContent!.replace(/\s+/g, ' ');

            expect(text).toContain(`Version ${LEGAL_VERSION} · in effect from 20 Dec 2026`);
            expect(text).toContain('at least 16 years old');
        });

        it('is honest that encrypted chats cannot be moderated, and about forgotten passwords', () => {
            const text = render(TermsComponent).textContent!.replace(/\s+/g, ' ');

            expect(text).toContain('we cannot read them');
            expect(text).toContain('we do not moderate encrypted chats');
            expect(text).toContain('we cannot recover your old messages');
        });

        it('keeps names and the governing law as visible placeholders', () => {
            const text = render(TermsComponent).textContent!.replace(/\s+/g, ' ');

            for (const placeholder of ['[NAME]', '[CONTACT EMAIL]', '[GOVERNING LAW / COUNTRY]']) {
                expect(text).withContext(placeholder).toContain(placeholder);
            }
        });

        it('links to the Privacy Notice', () => {
            const hrefs = [...render(TermsComponent).querySelectorAll('a')].map((a) => a.getAttribute('href'));
            expect(hrefs).toContain('/privacy');
        });
    });
});
