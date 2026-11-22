import type * as Leaflet from 'leaflet';

export type LeafletModule = typeof Leaflet;

let loading: Promise<LeafletModule> | null = null;

/**
 * Leaflet, fetched on first use. It is imported dynamically so the library (about 40 kB gzipped)
 * lives in its own chunk that only a user who opens the location dialog or a larger map ever
 * downloads; the initial bundle does not change. A failed import is not cached, so the next map
 * can retry.
 */
export function loadLeaflet(): Promise<LeafletModule> {
    loading ??= import('leaflet')
        .then((module) => ((module as unknown as { default?: LeafletModule }).default ?? module) as LeafletModule)
        .catch((error: unknown) => {
            loading = null;
            throw error;
        });
    return loading;
}
