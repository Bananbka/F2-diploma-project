import { ComponentFixture, TestBed } from '@angular/core/testing';

import { StaticMapComponent } from './static-map.component';

describe('StaticMapComponent', () => {
    let fixture: ComponentFixture<StaticMapComponent>;

    function create(lat = 50.4501): HTMLElement {
        fixture = TestBed.createComponent(StaticMapComponent);
        fixture.componentRef.setInput('point', { lat, lon: 30.5234 });
        fixture.detectChanges();
        return fixture.nativeElement as HTMLElement;
    }

    const tiles = (host: HTMLElement) => Array.from(host.querySelectorAll<HTMLImageElement>('img.tile'));

    it('draws nine same-origin tiles around the point, with the attribution', () => {
        const host = create();
        const urls = tiles(host).map((img) => img.getAttribute('src')!);
        expect(urls).toHaveSize(9);
        for (const url of urls) {
            expect(url).toMatch(/^\/map-tiles\/15\/\d+\/\d+\.png$/);
        }
        expect(host.querySelector('.attribution')!.textContent).toContain('© OpenStreetMap contributors');
    });

    it('shows a skeleton until the middle tile loads, then the pin and no skeleton', () => {
        const host = create();
        expect(host.querySelector('app-skeleton-region')).not.toBeNull();

        tiles(host)[0].dispatchEvent(new Event('load'));
        fixture.detectChanges();
        expect(host.querySelector('app-skeleton-region')).not.toBeNull();

        tiles(host)[4].dispatchEvent(new Event('load'));
        fixture.detectChanges();
        expect(host.querySelector('app-skeleton-region')).toBeNull();
        expect(host.querySelector('svg.marker')).not.toBeNull();
    });

    it('keeps its height whether loading, loaded or failed', () => {
        const host = create();
        document.body.appendChild(host);
        const height = () => (host.querySelector('.frame') as HTMLElement).getBoundingClientRect().height;
        try {
            const loading = height();
            expect(loading).toBeGreaterThan(100);
            tiles(host)[4].dispatchEvent(new Event('load'));
            fixture.detectChanges();
            expect(height()).toBe(loading);
            tiles(host)[4].dispatchEvent(new Event('error'));
            fixture.detectChanges();
            expect(height()).toBe(loading);
        } finally {
            host.remove();
        }
    });

    it('falls back to a message, never a grey box, when the middle tile cannot be had', () => {
        const host = create();
        tiles(host)[4].dispatchEvent(new Event('error'));
        fixture.detectChanges();
        expect(host.querySelector('.failed')!.textContent).toContain('Map preview unavailable');
        expect(host.querySelector('app-skeleton-region')).toBeNull();
        expect(host.querySelector('svg.marker')).toBeNull();
    });

    it('leaves out tiles above and below the world instead of requesting them', () => {
        const host = create(85.0511);
        expect(tiles(host).length).toBeLessThan(9);
        for (const img of tiles(host)) {
            expect(img.getAttribute('src')).not.toContain('/-1.png');
        }
    });
});
