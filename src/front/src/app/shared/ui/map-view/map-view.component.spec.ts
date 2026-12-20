import { ComponentFixture, TestBed } from '@angular/core/testing';

import { MapPoint } from '../../../core/maps/map-geo';
import { MapViewComponent } from './map-view.component';

/** Leaflet is loaded for real; the tile requests go to Karma, which answers 404, which is what a blocked proxy looks like. */
async function until(condition: () => boolean, fixture: ComponentFixture<unknown>, ms = 6000): Promise<void> {
    const end = Date.now() + ms;
    while (!condition()) {
        if (Date.now() > end) {
            throw new Error('Timed out waiting for the map.');
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
        fixture.detectChanges();
    }
}

describe('MapViewComponent', () => {
    let fixture: ComponentFixture<MapViewComponent>;
    let host: HTMLElement;

    function create(point: MapPoint | null, pickable = false): void {
        fixture = TestBed.createComponent(MapViewComponent);
        fixture.componentRef.setInput('point', point);
        fixture.componentRef.setInput('pickable', pickable);
        fixture.componentRef.setInput('label', 'Home');
        host = fixture.nativeElement as HTMLElement;
        document.body.appendChild(host);
        fixture.detectChanges();
    }

    afterEach(() => {
        fixture?.destroy();
        host?.remove();
    });

    it('shows a skeleton of the final size at first, not a grey box', () => {
        create({ lat: 50.45, lon: 30.52 });
        expect(host.querySelector('app-skeleton-region')).not.toBeNull();
        expect((host.querySelector('.map-frame') as HTMLElement).getBoundingClientRect().height).toBeGreaterThan(100);
    });

    it('draws a marker for the point and names the map and the marker', async () => {
        create({ lat: 50.45, lon: 30.52 });
        await until(() => host.querySelector('.leaflet-marker-icon') !== null, fixture);

        expect(host.querySelector('.map')!.getAttribute('aria-label')).toBe('Map: Home');
        expect(host.querySelector('.leaflet-marker-icon')!.getAttribute('aria-label')).toBe('Location: Home');
        expect(host.querySelector('.leaflet-control-attribution')!.textContent).toContain('OpenStreetMap');
        expect(host.querySelector('.leaflet-control-zoom')).not.toBeNull();
    });

    it('requests tiles only from this origin', async () => {
        create({ lat: 50.45, lon: 30.52 });
        await until(() => host.querySelector('img.leaflet-tile') !== null, fixture);
        for (const tile of Array.from(host.querySelectorAll<HTMLImageElement>('img.leaflet-tile'))) {
            expect(new URL(tile.src, location.href).origin).toBe(location.origin);
            expect(new URL(tile.src).pathname).toMatch(/^\/map-tiles\/\d+\/\d+\/\d+\.png$/);
        }
    });

    it('falls back to the coordinates and the Google Maps link when the tiles cannot be had', async () => {
        create({ lat: 50.450123, lon: 30.523457 });
        await until(() => host.querySelector('.map-fallback') !== null, fixture);

        expect(host.querySelector('.map-fallback')!.textContent).toContain('Map unavailable');
        expect(host.querySelector('.fallback-coords')!.textContent).toContain('50.45012, 30.52346');
        const link = host.querySelector<HTMLAnchorElement>('a.fallback-link')!;
        expect(link.href).toBe('https://www.google.com/maps/search/?api=1&query=50.450123,30.523457');
        expect(link.target).toBe('_blank');
        expect(link.rel).toBe('noopener noreferrer');
        expect(host.querySelector('app-skeleton-region')).toBeNull();
        expect(host.querySelector('.map')!.hasAttribute('inert')).toBeTrue();
    });

    it('reports a click on the map only when it is pickable', async () => {
        create({ lat: 50.45, lon: 30.52 }, true);
        const picks: MapPoint[] = [];
        fixture.componentInstance.picked.subscribe((p) => picks.push(p));
        await until(() => host.querySelector('.leaflet-marker-icon') !== null, fixture);

        const map = host.querySelector<HTMLElement>('.map')!;
        const box = map.getBoundingClientRect();
        const click = () =>
            map.dispatchEvent(
                new MouseEvent('click', {
                    bubbles: true,
                    clientX: box.left + box.width / 2 + 40,
                    clientY: box.top + box.height / 2 + 40,
                })
            );
        click();
        expect(picks).toHaveSize(1);
        expect(picks[0].lat).toBeLessThan(50.45);
        expect(picks[0].lon).toBeGreaterThan(30.52);

        fixture.componentRef.setInput('pickable', false);
        fixture.detectChanges();
        click();
        expect(picks).toHaveSize(1);
    });

    it('drops the pin at the centre of the view on Enter, the keyboard path', async () => {
        create({ lat: 50.45, lon: 30.52 }, true);
        const picks: MapPoint[] = [];
        fixture.componentInstance.picked.subscribe((p) => picks.push(p));
        await until(() => host.querySelector('.leaflet-marker-icon') !== null, fixture);

        host.querySelector('.map')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

        expect(picks).toHaveSize(1);
        expect(picks[0].lat).toBeCloseTo(50.45, 3);
        expect(picks[0].lon).toBeCloseTo(30.52, 3);
    });

    it('moves the marker when the point changes, and removes it when there is none', async () => {
        create({ lat: 50.45, lon: 30.52 });
        await until(() => host.querySelector('.leaflet-marker-icon') !== null, fixture);
        const before = (host.querySelector('.leaflet-marker-icon') as HTMLElement).style.transform;

        fixture.componentRef.setInput('point', { lat: 50.4501, lon: 30.5201 });
        fixture.detectChanges();
        await until(
            () => (host.querySelector('.leaflet-marker-icon') as HTMLElement).style.transform !== before,
            fixture
        );

        fixture.componentRef.setInput('point', null);
        fixture.detectChanges();
        await until(() => host.querySelector('.leaflet-marker-icon') === null, fixture);
    });

    it('is focusable for the keyboard (arrow keys pan, plus and minus zoom)', async () => {
        create({ lat: 50.45, lon: 30.52 });
        await until(() => host.querySelector('.leaflet-marker-icon') !== null, fixture);
        expect(host.querySelector('.map')!.getAttribute('tabindex')).toBe('0');
    });
});
