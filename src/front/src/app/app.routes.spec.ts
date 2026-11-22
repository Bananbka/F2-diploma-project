import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, Routes } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { routes } from './app.routes';
import { HelpService } from './core/help/help.service';
import { SessionService } from './core/services/session.service';
import { NotFoundComponent } from './features/not-found/not-found.component';

@Component({ selector: 'app-stub', template: '' })
class StubComponent {}

/** The real route table with the lazy components swapped for a stub, so only the matching is under test. */
function stubbed(list: Routes): Routes {
    return list.map((r) => {
        const rest = { ...r };
        delete rest.loadComponent;
        return {
            ...rest,
            ...(r.loadComponent ? { component: r.path === '**' ? NotFoundComponent : StubComponent } : {}),
            ...(r.children ? { children: stubbed(r.children) } : {}),
        };
    });
}

describe('app routes', () => {
    const setup = (signedIn: boolean, unlocked: boolean) => {
        TestBed.configureTestingModule({
            providers: [
                provideRouter(stubbed(routes)),
                {
                    provide: SessionService,
                    useValue: {
                        user: signal(signedIn ? { id: 'u' } : null),
                        isUnlocked: signal(unlocked),
                        isRestored: signal(true),
                        restore: () => Promise.resolve(),
                    },
                },
            ],
        });
    };
    const go = async (url: string) => {
        const harness = await RouterTestingHarness.create();
        await harness.navigateByUrl(url);
        return { harness, url: TestBed.inject(Router).url };
    };

    it('sends the bare root to /chats when unlocked, with a component activated', async () => {
        setup(true, true);
        const { harness, url } = await go('/');
        expect(url).toBe('/chats');
        expect(harness.routeDebugElement).not.toBeNull();
    });

    it('bounces a locked visit to / to /unlock without a useless returnUrl', async () => {
        setup(true, false);
        expect((await go('/')).url).toBe('/unlock');
    });

    it('renders the 404 page for an unknown URL, escaping the path', async () => {
        setup(true, true);
        const { harness } = await go('/nope/<b>x</b>');
        const el = harness.routeNativeElement as HTMLElement;
        expect(el.querySelector('h1')?.textContent).toContain('Page not found');
        expect(el.querySelector('b')).toBeNull();
        expect(el.textContent).toContain('Go to chats');
    });

    it('shows a guest the 404 page with a sign-in button, not the login page', async () => {
        setup(false, false);
        const { harness, url } = await go('/nope');
        expect(url).toBe('/nope');
        const el = harness.routeNativeElement as HTMLElement;
        expect(el.textContent).toContain('Go to sign in');
        expect(el.textContent).not.toContain('Go to chats');
    });

    it('sends a malformed chat id to /chats', async () => {
        setup(true, true);
        const harness = await RouterTestingHarness.create();
        await harness.navigateByUrl('/chats/not-a-uuid');
        expect(TestBed.inject(Router).url).toBe('/chats');
        await harness.navigateByUrl('/chats/not-a-uuid/info');
        expect(TestBed.inject(Router).url).toBe('/chats');
    });

    it('keeps a well-formed chat id', async () => {
        setup(true, true);
        const id = '123e4567-e89b-12d3-a456-426614174000';
        expect((await go(`/chats/${id}`)).url).toBe(`/chats/${id}`);
    });

    it('opens the help centre over the shell for /help and /help/:slug', async () => {
        setup(true, true);
        const help = TestBed.inject(HelpService);
        expect((await go('/help')).url).toBe('/chats');
        expect(help.isOpen()).toBeTrue();
        expect(help.slug()).toBeNull();
        help.close();
        const router = TestBed.inject(Router);
        await router.navigateByUrl('/help/safety-numbers');
        expect(router.url).toBe('/chats');
        expect(help.slug()).toBe('safety-numbers');
    });

    it('shows the help index for an unknown help slug instead of the 404 page', async () => {
        setup(true, true);
        const help = TestBed.inject(HelpService);
        expect((await go('/help/nope')).url).toBe('/chats');
        expect(help.isOpen()).toBeTrue();
        expect(help.slug()).toBeNull();
    });

    it('keeps the 404 page for paths that merely start like help', async () => {
        setup(true, true);
        const { harness } = await go('/helpful');
        expect((harness.routeNativeElement as HTMLElement).querySelector('h1')?.textContent).toContain(
            'Page not found'
        );
    });
});
