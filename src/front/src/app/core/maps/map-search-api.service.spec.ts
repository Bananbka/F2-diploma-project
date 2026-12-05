import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import { MapSearchApiService, parseResults } from './map-search-api.service';

describe('MapSearchApiService', () => {
    const place = (over: Record<string, unknown> = {}) => ({
        lat: '50.4501',
        lon: '30.5234',
        name: 'Maidan',
        display_name: 'Maidan, Kyiv, Ukraine',
        ...over,
    });

    describe('parseResults', () => {
        it('keeps usable places, with a short title and the full address', () => {
            expect(parseResults([place(), place({ name: '', display_name: 'Cafe X, Street, City' })])).toEqual([
                { title: 'Maidan', address: 'Maidan, Kyiv, Ukraine', lat: 50.4501, lon: 30.5234 },
                { title: 'Cafe X', address: 'Cafe X, Street, City', lat: 50.4501, lon: 30.5234 },
            ]);
        });

        it('drops what is not a place and anything out of range', () => {
            expect(
                parseResults([null, 3, place({ lat: '95' }), place({ lon: 'x' }), place({ display_name: '' }), place()])
            ).toHaveSize(1);
            expect(parseResults({ not: 'a list' })).toEqual([]);
        });

        it('caps the list at six', () => {
            expect(parseResults(Array.from({ length: 10 }, () => place()))).toHaveSize(6);
        });
    });

    it('asks this origin, with the query encoded and nothing else but a language tag', () => {
        TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
        const http = TestBed.inject(HttpTestingController);
        let results: unknown;
        TestBed.inject(MapSearchApiService)
            .search('Cafe & Bar #1')
            .subscribe((r) => (results = r));

        const request = http.expectOne((r) => r.url.startsWith('/map-search/?q='));
        expect(request.request.url).toContain('q=Cafe%20%26%20Bar%20%231');
        expect(request.request.url).not.toContain('http');
        request.flush([place()]);

        expect(results).toEqual([{ title: 'Maidan', address: 'Maidan, Kyiv, Ukraine', lat: 50.4501, lon: 30.5234 }]);
        http.verify();
    });
});
