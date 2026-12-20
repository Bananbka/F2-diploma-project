import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    computed,
    DestroyRef,
    effect,
    ElementRef,
    inject,
    input,
    output,
    signal,
    untracked,
    viewChild,
    ViewEncapsulation,
} from '@angular/core';
import type { Map as LeafletMap, Marker } from 'leaflet';
import { ExternalLink, LucideAngularModule, MapPin } from 'lucide-angular';

import { MAP_ATTRIBUTION_HTML, MAP_MAX_ZOOM, MAP_TILE_URL, MapPoint } from '../../../core/maps/map-geo';
import { LeafletModule, loadLeaflet } from '../../../core/maps/map-loader';
import { formatCoordinates, googleMapsUrl } from '../../../core/models/message-payload';
import { SkeletonComponent } from '../skeleton/skeleton.component';
import { SkeletonRegionComponent } from '../skeleton/skeleton-region.component';

/** Tile errors, with no tile ever having loaded, after which the map is declared unavailable. */
export const MAP_FAILURE_ERRORS = 3;
/** Nothing loaded at all within this long (a request hanging, a blocked proxy): unavailable. */
export const MAP_FAILURE_TIMEOUT_MS = 10_000;

const WORLD_CENTER: [number, number] = [25, 10];
const WORLD_ZOOM = 2;

const PIN_SVG =
    '<svg viewBox="0 0 32 40" width="32" height="40" aria-hidden="true" focusable="false">' +
    '<path d="M16 1C8.3 1 2 7.2 2 14.8 2 25 16 39 16 39S30 25 30 14.8C30 7.2 23.7 1 16 1z"/>' +
    '<circle cx="16" cy="15" r="5"/></svg>';

/**
 * An interactive map of one point, drawn by Leaflet from tiles that come through this origin's own
 * gateway (`/map-tiles/`, see docs/maps.md). Leaflet is loaded on demand, so the library costs
 * nothing until a map is actually shown.
 *
 * With `pickable` the user chooses the point: a click or tap on the map, dragging the marker, or
 * Enter on the focused map (which drops the pin at the map's centre, the keyboard path). Arrow keys
 * pan and +/- zoom whenever the map has focus; touch drags and pinches. The parent owns the point:
 * this component only reports `picked` and redraws from `point`.
 *
 * If tiles cannot be had (blocked, offline, the proxy refusing) the map is replaced by a panel with
 * the coordinates and the Google Maps link, never left as a grey box. A skeleton of the same size
 * stands in until the first tile arrives.
 */
@Component({
    selector: 'app-map-view',
    imports: [LucideAngularModule, SkeletonComponent, SkeletonRegionComponent],
    templateUrl: './map-view.component.html',
    styleUrl: './map-view.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
    encapsulation: ViewEncapsulation.None,
    host: { style: 'display: block' },
})
export class MapViewComponent {
    readonly point = input<MapPoint | null>(null);
    readonly zoom = input(15);
    readonly pickable = input(false);
    /** Names the marker and the map for assistive technology. */
    readonly label = input<string | null>(null);

    readonly picked = output<MapPoint>();

    /** True once the first tile has been drawn. */
    readonly ready = signal(false);
    readonly failed = signal(false);

    protected readonly pinIcon = MapPin;
    protected readonly externalIcon = ExternalLink;

    protected readonly coordinates = computed(() => {
        const point = this.point();
        return point ? formatCoordinates(point.lat, point.lon) : null;
    });
    protected readonly externalUrl = computed(() => {
        const point = this.point();
        return point ? googleMapsUrl(point.lat, point.lon) : null;
    });
    protected readonly mapName = computed(() => {
        const label = this.label();
        return label ? `Map: ${label}` : 'Map';
    });

    private readonly host = viewChild.required<ElementRef<HTMLElement>>('map');
    private readonly destroyRef = inject(DestroyRef);

    private leaflet: LeafletModule | null = null;
    private map: LeafletMap | null = null;
    private marker: Marker | null = null;
    private readonly mapReady = signal(false);
    private destroyed = false;
    private tileErrors = 0;
    private tilesLoaded = 0;
    private timeout: ReturnType<typeof setTimeout> | null = null;
    private resizer: ResizeObserver | null = null;

    constructor() {
        afterNextRender(() => void this.init());
        // Redraw from the parent's point; waits for the map to exist.
        effect(() => {
            if (!this.mapReady()) {
                return;
            }
            const point = this.point();
            const pickable = this.pickable();
            const label = this.label();
            untracked(() => this.sync(point, pickable, label));
        });
        this.destroyRef.onDestroy(() => this.teardown());
    }

    private async init(): Promise<void> {
        this.timeout = setTimeout(() => this.markFailed(), MAP_FAILURE_TIMEOUT_MS);
        let L: LeafletModule;
        try {
            L = await loadLeaflet();
        } catch {
            this.markFailed();
            return;
        }
        if (this.destroyed) {
            return;
        }
        this.leaflet = L;

        const reduceMotion = this.reducedMotion();
        const container = this.host().nativeElement;
        const start = this.point();
        const map = L.map(container, {
            center: start ? [start.lat, start.lon] : WORLD_CENTER,
            zoom: start ? this.zoom() : WORLD_ZOOM,
            minZoom: 1,
            maxZoom: MAP_MAX_ZOOM,
            zoomControl: true,
            attributionControl: true,
            keyboard: true,
            worldCopyJump: true,
            // Reduced motion: no fade, no zoom or marker animation, and no inertia.
            zoomAnimation: !reduceMotion,
            fadeAnimation: !reduceMotion,
            markerZoomAnimation: !reduceMotion,
            inertia: !reduceMotion,
        });
        map.attributionControl.setPrefix(false);

        const tiles = L.tileLayer(MAP_TILE_URL, {
            maxZoom: MAP_MAX_ZOOM,
            attribution: MAP_ATTRIBUTION_HTML,
            // No referrer: the proxy needs none and the origin is ours anyway.
            referrerPolicy: 'no-referrer',
            keepBuffer: 1,
        });
        tiles.on('tileload', () => {
            this.tilesLoaded++;
            this.clearTimer();
            this.failed.set(false);
            this.ready.set(true);
        });
        tiles.on('tileerror', () => {
            this.tileErrors++;
            if (this.tilesLoaded === 0 && this.tileErrors >= MAP_FAILURE_ERRORS) {
                this.markFailed();
            }
        });
        tiles.addTo(map);

        container.setAttribute('role', 'group');
        container.setAttribute('aria-roledescription', 'map');
        container.setAttribute('aria-label', this.mapName());

        map.on('click', (event) => {
            if (this.pickable()) {
                this.picked.emit(this.toPoint(event.latlng));
            }
        });
        // Keyboard path to choosing a place: Enter drops the pin at the centre of the view.
        container.addEventListener('keydown', this.onKeydown);

        // A dialog that opens (or a phone that rotates) changes the size after creation.
        if (typeof ResizeObserver !== 'undefined') {
            this.resizer = new ResizeObserver(() => map.invalidateSize());
            this.resizer.observe(container);
        }

        this.map = map;
        this.mapReady.set(true);
    }

    private readonly onKeydown = (event: KeyboardEvent): void => {
        if (event.key !== 'Enter' || !this.pickable() || !this.map || event.target !== this.host().nativeElement) {
            return;
        }
        event.preventDefault();
        this.picked.emit(this.toPoint(this.map.getCenter()));
    };

    private toPoint(latlng: { lat: number; lng: number }): MapPoint {
        // Panning past the date line wraps; keep the longitude in range.
        const wrapped = this.leaflet ? this.leaflet.latLng(latlng.lat, latlng.lng).wrap() : latlng;
        return { lat: wrapped.lat, lon: wrapped.lng };
    }

    private sync(point: MapPoint | null, pickable: boolean, label: string | null): void {
        const L = this.leaflet;
        const map = this.map;
        if (!L || !map) {
            return;
        }
        this.host().nativeElement.setAttribute('aria-label', this.mapName());

        if (!point) {
            this.marker?.remove();
            this.marker = null;
            return;
        }

        const latlng = L.latLng(point.lat, point.lon);
        if (!this.marker) {
            this.marker = L.marker(latlng, {
                icon: L.divIcon({
                    className: 'map-pin',
                    html: PIN_SVG,
                    iconSize: [32, 40],
                    iconAnchor: [16, 40],
                }),
                keyboard: true,
                riseOnHover: true,
            });
            this.marker.on('dragend', () => {
                const at = this.marker?.getLatLng();
                if (at) {
                    this.picked.emit(this.toPoint(at));
                }
            });
            this.marker.addTo(map);
        } else if (!this.marker.getLatLng().equals(latlng, 1e-9)) {
            this.marker.setLatLng(latlng);
        }
        const markerElement = this.marker.getElement();
        markerElement?.setAttribute('aria-label', label ? `Location: ${label}` : 'Selected location');
        markerElement?.setAttribute('role', 'img');
        if (pickable) {
            this.marker.dragging?.enable();
        } else {
            this.marker.dragging?.disable();
        }

        // Follow the point when it moved out of (or near the edge of) view, e.g. a search result or a
        // pasted coordinate; a pick made on the map itself is already inside and does not shift it.
        if (!map.getBounds().pad(-0.2).contains(latlng)) {
            const target = Math.max(map.getZoom(), Math.min(this.zoom(), MAP_MAX_ZOOM));
            map.setView(latlng, target, { animate: !this.reducedMotion() });
        }
    }

    private reducedMotion(): boolean {
        return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    }

    private markFailed(): void {
        this.clearTimer();
        if (this.tilesLoaded === 0 && !this.destroyed) {
            this.failed.set(true);
        }
    }

    private clearTimer(): void {
        if (this.timeout !== null) {
            clearTimeout(this.timeout);
            this.timeout = null;
        }
    }

    private teardown(): void {
        this.destroyed = true;
        this.clearTimer();
        this.resizer?.disconnect();
        this.host().nativeElement.removeEventListener('keydown', this.onKeydown);
        this.map?.remove();
        this.map = null;
        this.marker = null;
    }
}
