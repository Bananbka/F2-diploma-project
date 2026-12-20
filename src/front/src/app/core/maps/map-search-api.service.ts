import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { map, Observable } from 'rxjs';

import { isValidLatitude, isValidLongitude, LOCATION_LABEL_MAX } from '../models/message-payload';
import { MAP_SEARCH_URL } from './map-geo';

export interface PlaceResult {
    /** A short name, cut from the full address: prefilled as the location's label. */
    title: string;
    /** The full address line shown in the result list. */
    address: string;
    lat: number;
    lon: number;
}

export const MAP_SEARCH_MAX_RESULTS = 6;

/**
 * Place search, through the gateway's `/map-search/` proxy to Nominatim. HTTP only: the query text
 * is what the user typed into the search box, nothing else. The gateway forwards no cookies and no
 * address, and strips every argument but `q` and `accept-language`.
 */
@Injectable({ providedIn: 'root' })
export class MapSearchApiService {
    private readonly http = inject(HttpClient);

    search(query: string): Observable<PlaceResult[]> {
        const language = typeof navigator === 'undefined' ? '' : (navigator.language ?? '');
        const url =
            `${MAP_SEARCH_URL}?q=${encodeURIComponent(query)}` +
            (/^[A-Za-z]{2,3}(-[A-Za-z]{2,4})?$/.test(language) ? `&accept-language=${language}` : '');
        return this.http.get<unknown>(url).pipe(map(parseResults));
    }
}

/** Nominatim's `jsonv2` list, defensively: anything that is not a usable place is dropped. */
export function parseResults(body: unknown): PlaceResult[] {
    if (!Array.isArray(body)) {
        return [];
    }
    const places: PlaceResult[] = [];
    for (const item of body as unknown[]) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const entry = item as Record<string, unknown>;
        const lat = Number(entry['lat']);
        const lon = Number(entry['lon']);
        const address = typeof entry['display_name'] === 'string' ? entry['display_name'].trim() : '';
        if (!isValidLatitude(lat) || !isValidLongitude(lon) || address === '') {
            continue;
        }
        const name = typeof entry['name'] === 'string' ? entry['name'].trim() : '';
        const title = (name || address.split(',')[0].trim()).slice(0, LOCATION_LABEL_MAX);
        places.push({ title, address, lat, lon });
        if (places.length === MAP_SEARCH_MAX_RESULTS) {
            break;
        }
    }
    return places;
}
