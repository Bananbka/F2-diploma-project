import { COORDINATE_ERRORS, parseCoordinates, pointToTile, tileUrl } from './map-geo';

describe('map geometry', () => {
    describe('parseCoordinates', () => {
        it('reads a comma, semicolon or space separated pair, with or without brackets', () => {
            for (const text of [
                '50.4501, 30.5234',
                '50.4501,30.5234',
                '50.4501 30.5234',
                '(50.4501; 30.5234)',
                ' 50.4501 ,30.5234 ',
            ]) {
                expect(parseCoordinates(text)).toEqual({ ok: true, lat: 50.4501, lon: 30.5234 });
            }
        });

        it('reads negatives, integers and the extremes', () => {
            expect(parseCoordinates('-33.8688, 151')).toEqual({ ok: true, lat: -33.8688, lon: 151 });
            expect(parseCoordinates('-90, -180')).toEqual({ ok: true, lat: -90, lon: -180 });
            expect(parseCoordinates('90, 180')).toEqual({ ok: true, lat: 90, lon: 180 });
        });

        it('says which half is out of range', () => {
            expect(parseCoordinates('90.0001, 10')).toEqual({ ok: false, reason: 'latitude' });
            expect(parseCoordinates('-91, 10')).toEqual({ ok: false, reason: 'latitude' });
            expect(parseCoordinates('10, 180.5')).toEqual({ ok: false, reason: 'longitude' });
            expect(parseCoordinates('10, -181')).toEqual({ ok: false, reason: 'longitude' });
            expect(COORDINATE_ERRORS.latitude).toContain('-90 and 90');
            expect(COORDINATE_ERRORS.longitude).toContain('-180 and 180');
        });

        it('rejects what is not a pair of decimals', () => {
            for (const text of ['abc', '50.4501', '50.4501, ', '1e3, 2', '50,4501 30,5234x', '1, 2, 3', 'NaN, 1']) {
                expect(parseCoordinates(text).ok).withContext(text).toBeFalse();
            }
            expect(parseCoordinates('   ')).toEqual({ ok: false, reason: 'empty' });
        });
    });

    describe('tiles', () => {
        it('builds same-origin tile urls', () => {
            expect(tileUrl(15, 19000, 11000)).toBe('/map-tiles/15/19000/11000.png');
        });

        it('puts the top-left of the world in tile 0/0 and the middle on the middle tile', () => {
            const corner = pointToTile({ lat: 85, lon: -180 }, 3);
            expect(Math.floor(corner.x)).toBe(0);
            expect(Math.floor(corner.y)).toBe(0);
            const middle = pointToTile({ lat: 0, lon: 0 }, 3);
            expect(middle.x).toBeCloseTo(4, 6);
            expect(middle.y).toBeCloseTo(4, 6);
        });

        it('matches a known tile (Kyiv, zoom 10)', () => {
            const { x, y } = pointToTile({ lat: 50.4501, lon: 30.5234 }, 10);
            expect([Math.floor(x), Math.floor(y)]).toEqual([598, 345]);
        });
    });
});
