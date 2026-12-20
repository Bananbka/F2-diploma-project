import { ComponentFixture, TestBed } from '@angular/core/testing';

import { LocationViewService } from './location-view.service';
import { LocationViewDialogComponent } from './location-view-dialog.component';

describe('LocationViewDialogComponent', () => {
    let fixture: ComponentFixture<LocationViewDialogComponent>;
    let view: LocationViewService;

    beforeEach(async () => {
        await TestBed.configureTestingModule({ imports: [LocationViewDialogComponent] }).compileComponents();
        view = TestBed.inject(LocationViewService);
        fixture = TestBed.createComponent(LocationViewDialogComponent);
        fixture.detectChanges();
    });

    afterEach(() => fixture.destroy());

    it('renders nothing until a location is opened', () => {
        expect((fixture.nativeElement as HTMLElement).querySelector('.dialog')).toBeNull();
    });

    it('shows the title, the coordinates and the Google Maps link, and closes on the button', async () => {
        view.open({ lat: 50.450123, lon: 30.523457, accuracy: null, label: 'Home' });
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();

        const host = fixture.nativeElement as HTMLElement;
        expect(host.querySelector('[role="dialog"]')!.getAttribute('aria-label')).toBe('Home');
        expect(host.querySelector('.coords')!.textContent).toContain('50.45012, 30.52346');
        const link = host.querySelector<HTMLAnchorElement>('a.open')!;
        expect(link.href).toBe('https://www.google.com/maps/search/?api=1&query=50.450123,30.523457');
        expect(link.rel).toBe('noopener noreferrer');
        expect(link.target).toBe('_blank');

        host.querySelector<HTMLButtonElement>('button.close')!.click();
        fixture.detectChanges();
        expect(view.current()).toBeNull();
        expect(host.querySelector('.dialog')).toBeNull();
    });
});
