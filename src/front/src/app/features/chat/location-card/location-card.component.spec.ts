import { ComponentFixture, TestBed } from '@angular/core/testing';

import { LocationPayload } from '../../../core/models/message-payload';
import { LocationCardComponent } from './location-card.component';

describe('LocationCardComponent', () => {
    let fixture: ComponentFixture<LocationCardComponent>;

    function create(location: LocationPayload, interactive = true): HTMLElement {
        TestBed.configureTestingModule({ imports: [LocationCardComponent] });
        fixture = TestBed.createComponent(LocationCardComponent);
        fixture.componentRef.setInput('location', location);
        fixture.componentRef.setInput('interactive', interactive);
        fixture.detectChanges();
        return fixture.nativeElement;
    }

    it('shows rounded coordinates, the label and the accuracy', () => {
        const host = create({ lat: 50.450123, lon: 30.523457, accuracy: 12.4, label: 'Home' });
        expect(host.querySelector('.label')!.textContent).toContain('Home');
        expect(host.querySelector('.coords')!.textContent).toContain('50.45012, 30.52346');
        expect(host.querySelector('.accuracy')!.textContent).toContain('±12 m');
    });

    it('links to OpenStreetMap at six decimals, in a new tab, without referrer or opener', () => {
        const host = create({ lat: 50.450123, lon: 30.523457, accuracy: null, label: null });
        const link = host.querySelector<HTMLAnchorElement>('a.open')!;

        expect(link.href).toBe(
            'https://www.openstreetmap.org/?mlat=50.450123&mlon=30.523457#map=16/50.450123/30.523457'
        );
        expect(link.target).toBe('_blank');
        expect(link.rel).toBe('noopener noreferrer');
    });

    it('makes no request to a map provider on its own', () => {
        const host = create({ lat: 1, lon: 2, accuracy: null, label: null });
        expect(host.querySelector('img, iframe, script, link')).toBeNull();
    });

    it('does not offer the link during a bulk selection', () => {
        const host = create({ lat: 1, lon: 2, accuracy: null, label: null }, false);
        expect(host.querySelector('a')).toBeNull();
    });

    it('refuses to show out-of-range coordinates', () => {
        const host = create({ lat: 123, lon: 2, accuracy: null, label: null });
        expect(host.textContent).toContain('Invalid location');
        expect(host.querySelector('a')).toBeNull();
        expect(host.querySelector('.coords')).toBeNull();
    });

    it('shows a large accuracy in kilometres', () => {
        const host = create({ lat: 1, lon: 2, accuracy: 2500, label: null });
        expect(host.querySelector('.accuracy')!.textContent).toContain('±2.5 km');
    });

    describe('theme tokens', () => {
        function themed(): HTMLElement {
            const host = create({ lat: 50.45, lon: 30.52, accuracy: 192, label: 'Home' });
            const parent = host.parentElement as HTMLElement;
            parent.style.setProperty('--bubble-fg', 'rgb(1, 2, 3)');
            parent.style.setProperty('--bubble-muted', 'rgb(4, 5, 6)');
            parent.style.setProperty('--bubble-accent', 'rgb(13, 14, 15)');
            return host;
        }

        it('writes the title and coordinates in the bubble text colour', () => {
            const host = themed();
            expect(getComputedStyle(host.querySelector('.label') as HTMLElement).color).toBe('rgb(1, 2, 3)');
            expect(getComputedStyle(host.querySelector('.coords') as HTMLElement).color).toBe('rgb(1, 2, 3)');
        });

        it('writes the accuracy in the muted colour, and the link and pin in the accent', () => {
            const host = themed();
            expect(getComputedStyle(host.querySelector('.accuracy') as HTMLElement).color).toBe('rgb(4, 5, 6)');
            const link = getComputedStyle(host.querySelector('a.open') as HTMLElement);
            expect(link.color).toBe('rgb(13, 14, 15)');
            expect(link.textDecorationLine).toContain('underline');
            expect(getComputedStyle(host.querySelector('.pin') as HTMLElement).color).toBe('rgb(13, 14, 15)');
        });
    });
});
