import { ComponentFixture, TestBed } from '@angular/core/testing';

import { MapPreferenceService,MAPS_AUTO_KEY } from '../../../core/maps/map-preference.service';
import { LocationPayload } from '../../../core/models/message-payload';
import { horizontalOverflow, mountInFrame, PHONE_WIDTHS } from '../../../testing/narrow-frame';
import { LocationViewService } from '../location-view-dialog/location-view.service';
import { LocationCardComponent } from './location-card.component';

describe('LocationCardComponent', () => {
    let fixture: ComponentFixture<LocationCardComponent>;

    afterEach(() => localStorage.removeItem(MAPS_AUTO_KEY));

    /** `auto` is the "Load maps automatically" setting; on here so the map specs below see a map. */
    function create(location: LocationPayload, interactive = true, auto = true): HTMLElement {
        TestBed.configureTestingModule({ imports: [LocationCardComponent] });
        TestBed.inject(MapPreferenceService).set(auto);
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

    it('links to Google Maps at six decimals, in a new tab, without referrer or opener', () => {
        const host = create({ lat: 50.450123, lon: 30.523457, accuracy: null, label: null });
        const link = host.querySelector<HTMLAnchorElement>('a.open')!;

        expect(link.href).toBe('https://www.google.com/maps/search/?api=1&query=50.450123,30.523457');
        expect(link.target).toBe('_blank');
        expect(link.rel).toBe('noopener noreferrer');
        expect(link.textContent).toContain('Open in Google Maps');
        expect(link.title).toContain('sent to Google');
    });

    it('never points anywhere but the link at a third party, and only draws tiles from this origin', () => {
        const host = create({ lat: 1, lon: 2, accuracy: null, label: null });
        expect(host.querySelector('iframe, script, link')).toBeNull();
        const sources = Array.from(host.querySelectorAll<HTMLImageElement>('img')).map((img) =>
            img.getAttribute('src')!
        );
        expect(sources.length).toBeGreaterThan(0);
        for (const src of sources) {
            expect(src).toMatch(/^\/map-tiles\//);
        }
        expect(Array.from(host.querySelectorAll('a')).map((a) => (a as HTMLAnchorElement).href)).toEqual([
            'https://www.google.com/maps/search/?api=1&query=1.000000,2.000000',
        ]);
    });

    describe('with "Load maps automatically" off', () => {
        const place = { lat: 50.45, lon: 30.52, accuracy: null, label: 'Home' };

        it('requests no tiles and shows a tap-to-load placeholder, with the text intact', () => {
            const host = create(place, true, false);

            expect(host.querySelectorAll('img').length).toBe(0);
            expect(host.querySelector('app-static-map')).toBeNull();
            expect(host.querySelector('button.placeholder')!.textContent).toContain('Tap to load the map');
            expect(host.querySelector('.coords')!.textContent).toContain('50.45000, 30.52000');
        });

        it('loads the map for that message only after a tap, and then opens the larger one as usual', () => {
            const host = create(place, true, false);
            const viewer = TestBed.inject(LocationViewService);

            host.querySelector<HTMLButtonElement>('button.placeholder')!.click();
            fixture.detectChanges();

            expect(host.querySelectorAll('img.tile').length).toBe(9);
            expect(host.querySelector('button.placeholder')).toBeNull();
            host.querySelector<HTMLButtonElement>('button.thumb')!.click();
            expect(viewer.current()).toEqual(place);
        });

        it('does not remember the tap: the setting itself stays off', () => {
            const host = create(place, true, false);
            host.querySelector<HTMLButtonElement>('button.placeholder')!.click();

            expect(TestBed.inject(MapPreferenceService).autoLoad()).toBeFalse();
            expect(localStorage.getItem(MAPS_AUTO_KEY)).toBeNull();
        });

        it('cannot be loaded during a bulk selection, where a click picks the message', () => {
            const host = create(place, false, false);

            expect(host.querySelector('button')).toBeNull();
            expect(host.querySelectorAll('img').length).toBe(0);
        });

        it('keeps the map frame the same height as the placeholder, so a message never changes size on load', () => {
            const host = create(place, true, false);
            document.body.appendChild(host);
            try {
                const before = host.querySelector<HTMLElement>('.thumb')!.getBoundingClientRect().height;
                host.querySelector<HTMLButtonElement>('button.placeholder')!.click();
                fixture.detectChanges();
                const after = host.querySelector<HTMLElement>('.thumb')!.getBoundingClientRect().height;
                expect(after).toBeCloseTo(before, 0);
            } finally {
                host.remove();
            }
        });

        it('shows the map straight away when the setting is on', () => {
            const host = create(place, true, true);
            expect(host.querySelector('button.placeholder')).toBeNull();
            expect(host.querySelectorAll('img.tile').length).toBe(9);
        });
    });

    describe('map thumbnail', () => {
        it('shows a skeleton until the middle tile arrives, in a frame of the same height', () => {
            const host = create({ lat: 50.45, lon: 30.52, accuracy: null, label: null });
            document.body.appendChild(host);
            try {
                const frame = host.querySelector('.frame') as HTMLElement;
                const loading = frame.getBoundingClientRect().height;
                const cardLoading = host.getBoundingClientRect().height;
                expect(host.querySelector('app-skeleton-region')).not.toBeNull();

                host.querySelectorAll('img.tile')[4].dispatchEvent(new Event('load'));
                fixture.detectChanges();

                expect(host.querySelector('app-skeleton-region')).toBeNull();
                expect(frame.getBoundingClientRect().height).toBe(loading);
                expect(host.getBoundingClientRect().height).toBe(cardLoading);
            } finally {
                host.remove();
            }
        });

        it('falls back to a message of the same height when the tiles cannot be had, text intact', () => {
            const host = create({ lat: 50.45, lon: 30.52, accuracy: null, label: null });
            document.body.appendChild(host);
            try {
                const cardLoading = host.getBoundingClientRect().height;
                host.querySelectorAll('img.tile')[4].dispatchEvent(new Event('error'));
                fixture.detectChanges();

                expect(host.querySelector('.failed')!.textContent).toContain('Map preview unavailable');
                expect(host.querySelector('.coords')!.textContent).toContain('50.45000, 30.52000');
                expect(host.querySelector('a.open')).not.toBeNull();
                expect(host.getBoundingClientRect().height).toBe(cardLoading);
            } finally {
                host.remove();
            }
        });

        it('opens the larger map from the thumbnail', () => {
            const place = { lat: 50.45, lon: 30.52, accuracy: null, label: 'Home' };
            const host = create(place);
            const viewer = TestBed.inject(LocationViewService);

            const thumb = host.querySelector<HTMLButtonElement>('button.thumb')!;
            expect(thumb.getAttribute('aria-label')).toBe('Open a larger map of Home');
            thumb.click();

            expect(viewer.current()).toEqual(place);
        });

        it('is not a button during a bulk selection', () => {
            const host = create({ lat: 50.45, lon: 30.52, accuracy: null, label: null }, false);
            expect(host.querySelector('button')).toBeNull();
            expect(host.querySelector('.thumb')).not.toBeNull();
        });

        it('has no horizontal overflow at phone widths', () => {
            for (const width of PHONE_WIDTHS) {
                const target = TestBed.createComponent(LocationCardComponent);
                target.componentRef.setInput('location', {
                    lat: 50.450123,
                    lon: 30.523457,
                    accuracy: 192,
                    label: 'A rather long title for a place somewhere far away from here',
                });
                target.detectChanges();
                const frame = mountInFrame(target.nativeElement as HTMLElement, width);
                try {
                    expect(horizontalOverflow(frame, target.nativeElement as HTMLElement))
                        .withContext(`${width}px`)
                        .toEqual([]);
                } finally {
                    frame.dispose();
                }
            }
        });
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
