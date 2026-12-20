
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { SessionService } from '../../core/services/session.service';
import { PrivacyNoticeComponent } from './privacy-notice.component';
import { TermsComponent } from './terms.component';

describe('SectionNavComponent', () => {
    beforeEach(() => {
        TestBed.configureTestingModule({
            providers: [provideRouter([]), { provide: SessionService, useValue: { user: signal(null) } }],
        });
    });

    let current!: ComponentFixture<unknown>;

    async function render<T>(type: new () => T): Promise<HTMLElement> {
        const fixture = TestBed.createComponent(type);
        current = fixture;
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();
        return fixture.nativeElement as HTMLElement;
    }

    it('renders one named point per section on both pages', async () => {
        for (const type of [PrivacyNoticeComponent, TermsComponent] as (new () => unknown)[]) {
            const page = await render(type);
            const sections = page.querySelectorAll('[data-section][id]');
            const points = page.querySelectorAll('nav[aria-label="On this page"] a');
            expect(points.length).toBeGreaterThan(0);
            expect(points.length).toBe(sections.length);
            expect(points[0].getAttribute('aria-label')).toBeTruthy();
        }
    });

    it('marks the clicked point current and scrolls its section into view', async () => {
        const page = await render(TermsComponent);
        const points = page.querySelectorAll<HTMLAnchorElement>('nav[aria-label="On this page"] a');
        const target = page.querySelector<HTMLElement>(`[id="${points[2].getAttribute('href')!.slice(1)}"]`)!;
        const scroll = spyOn(target, 'scrollIntoView');

        points[2].click();
        current.detectChanges();

        expect(scroll).toHaveBeenCalled();
        expect(points[2].getAttribute('aria-current')).toBe('location');
        expect(points[0].getAttribute('aria-current')).toBeNull();
    });
});
