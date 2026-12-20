import { isValidLatitude, isValidLongitude } from '../models/message-payload';

/**
 * Where tiles come from: this origin's gateway, which proxies OpenStreetMap (see docs/maps.md). The
 * browser never names a third-party host, which is what keeps the CSP at `'self'`.
 */
export const MAP_TILE_URL = '/map-tiles/{z}/{x}/{y}.png';
export const MAP_SEARCH_URL = '/map-search/';
export const MAP_MAX_ZOOM = 19;
export const MAP_TILE_SIZE = 256;

/** The attribution OpenStreetMap's licence (ODbL) requires wherever its tiles are shown. */
export const MAP_ATTRIBUTION_TEXT = '© OpenStreetMap contributors';
export const MAP_ATTRIBUTION_HTML =
    '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors';

export interface MapPoint {
    lat: number;
    lon: number;
}

export function tileUrl(z: number, x: number, y: number): string {
    return `/map-tiles/${z}/${x}/${y}.png`;
}

/** Fractional slippy-map tile coordinates of a point at a zoom level (Web Mercator). */
export function pointToTile(point: MapPoint, zoom: number): { x: number; y: number } {
    const n = 2 ** zoom;
    const latRad = (point.lat * Math.PI) / 180;
    return {
        x: ((point.lon + 180) / 360) * n,
        y: ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
    };
}

export type CoordinateError = 'empty' | 'format' | 'latitude' | 'longitude';

export type CoordinateParse = ({ ok: true } & MapPoint) | { ok: false; reason: CoordinateError };

export const COORDINATE_ERRORS: Record<CoordinateError, string> = {
    empty: 'Enter a latitude and a longitude.',
    format: 'Use the form "latitude, longitude", for example 50.4501, 30.5234.',
    latitude: 'Latitude must be between -90 and 90.',
    longitude: 'Longitude must be between -180 and 180.',
};

const COORDINATE_PAIR = /^\(?\s*([+-]?\d{1,3}(?:\.\d+)?)\s*(?:[,;]\s*|\s+)([+-]?\d{1,3}(?:\.\d+)?)\s*\)?$/;

/**
 * Parse a pasted "lat, lng" pair (comma, semicolon or space separated, optional brackets), the way
 * map apps copy them. Decimal degrees only, latitude first. Ranges are checked here so the field can
 * say which half is wrong.
 */
export function parseCoordinates(text: string): CoordinateParse {
    const trimmed = text.trim();
    if (trimmed === '') {
        return { ok: false, reason: 'empty' };
    }
    const match = COORDINATE_PAIR.exec(trimmed);
    if (!match) {
        return { ok: false, reason: 'format' };
    }
    const lat = Number(match[1]);
    const lon = Number(match[2]);
    if (!isValidLatitude(lat)) {
        return { ok: false, reason: 'latitude' };
    }
    if (!isValidLongitude(lon)) {
        return { ok: false, reason: 'longitude' };
    }
    return { ok: true, lat, lon };
}
