import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, DestroyRef, inject, input, output, signal } from '@angular/core';
import { Crosshair, LucideAngularModule, MapPin, Search, X } from 'lucide-angular';
import { Subscription } from 'rxjs';

import { COORDINATE_ERRORS, MapPoint, parseCoordinates } from '../../../core/maps/map-geo';
import { MapSearchApiService, PlaceResult } from '../../../core/maps/map-search-api.service';
import {
    COORDINATE_DECIMALS,
    formatCoordinates,
    LOCATION_LABEL_MAX,
    LocationPayload,
    validateLocation,
} from '../../../core/models/message-payload';
import { GEOLOCATION_MESSAGES, requestPosition } from '../../../core/services/geolocation';
import { DismissOnEscapeDirective } from '../../../shared/ui/dismiss/dismiss-on-escape.directive';
import { MapViewComponent } from '../../../shared/ui/map-view/map-view.component';

/** Quiet time after the last keystroke before a search goes out (Nominatim allows about 1 request a second). */
export const SEARCH_DEBOUNCE_MS = 450;
/** Shorter queries are not searched: they are noise to the geocoder and a request for nothing. */
export const SEARCH_MIN_LENGTH = 3;
/** The title given to a place chosen by tapping the map or typing coordinates. */
export const DROPPED_PIN_LABEL = 'Dropped pin';

type SearchState = 'idle' | 'loading' | 'done' | 'error';

/**
 * Share any place, not only the one the device is at: tap or click the map, drag the marker, press
 * Enter on the focused map, search by name or address, or type coordinates; "Use my current location"
 * stays as a quick action. Every one of these only sets the same point, which the map, the
 * coordinates field and the preview all follow. Nothing is sent until Send, the position is checked
 * again before it is, and the geolocation prompt appears only when the button is pressed.
 *
 * Map tiles and searches are fetched through this server (see docs/maps.md); the place itself only
 * ever leaves in the sealed message. A failure to find the device, to search, or to load tiles is
 * shown inline and never blocks choosing a place another way.
 */
@Component({
    selector: 'app-location-dialog',
    imports: [DismissOnEscapeDirective, LucideAngularModule, MapViewComponent],
    templateUrl: './location-dialog.component.html',
    styleUrl: './location-dialog.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LocationDialogComponent {
    private readonly searchApi = inject(MapSearchApiService);

    /** Why sending is impossible right now, or null. Re-checked by the composer on submit too. */
    readonly blockedReason = input<string | null>(null);

    readonly submitted = output<LocationPayload>();
    readonly closed = output<void>();

    /** The chosen place; null until one is chosen. */
    readonly point = signal<MapPoint | null>(null);
    /** Only a GPS fix has an accuracy; any other way of choosing a place clears it. */
    readonly accuracy = signal<number | null>(null);
    readonly label = signal('');
    /** True while the label was filled in by a search result or "Dropped pin", so a new pick may replace it. */
    private labelAuto = false;

    readonly coordText = signal('');
    readonly coordError = signal<string | null>(null);

    readonly locating = signal(false);
    readonly geoError = signal<string | null>(null);
    readonly error = signal<string | null>(null);

    readonly query = signal('');
    readonly results = signal<PlaceResult[]>([]);
    readonly searchState = signal<SearchState>('idle');
    readonly searchError = signal<string | null>(null);
    readonly activeIndex = signal(-1);
    readonly listOpen = signal(false);

    readonly labelMax = LOCATION_LABEL_MAX;
    readonly closeIcon = X;
    readonly pinIcon = MapPin;
    readonly searchIcon = Search;
    readonly locateIcon = Crosshair;

    readonly coordinates = computed(() => {
        const point = this.point();
        return point ? formatCoordinates(point.lat, point.lon) : null;
    });

    readonly canSend = computed(() => this.point() !== null && !this.coordError() && !this.blockedReason());

    private readonly cache = new Map<string, PlaceResult[]>();
    private timer: ReturnType<typeof setTimeout> | null = null;
    private request: Subscription | null = null;

    constructor() {
        inject(DestroyRef).onDestroy(() => {
            this.cancelSearch();
        });
    }

    // ---- choosing a point ------------------------------------------------------------------

    /** A tap, a drag of the marker, or Enter on the map. */
    onMapPick(point: MapPoint): void {
        this.choose(point, { label: DROPPED_PIN_LABEL, accuracy: null });
    }

    onCoordInput(value: string): void {
        this.coordText.set(value);
        const parsed = parseCoordinates(value);
        if (parsed.ok) {
            this.coordError.set(null);
            this.choose({ lat: parsed.lat, lon: parsed.lon }, { label: DROPPED_PIN_LABEL, accuracy: null }, false);
        } else if (parsed.reason === 'empty') {
            this.coordError.set(null);
        } else {
            this.coordError.set(COORDINATE_ERRORS[parsed.reason]);
        }
    }

    selectResult(place: PlaceResult): void {
        this.listOpen.set(false);
        this.activeIndex.set(-1);
        this.choose({ lat: place.lat, lon: place.lon }, { label: place.title, accuracy: null });
    }

    /** Always an explicit user action: this is bound to a button, never to dialog open. */
    async locate(): Promise<void> {
        if (this.locating()) {
            return;
        }
        this.locating.set(true);
        this.geoError.set(null);

        const result = await requestPosition();
        this.locating.set(false);
        if (result.ok) {
            // A fix has no name of its own; a title that was only a default for a dropped pin is dropped.
            this.choose(
                { lat: result.location.lat, lon: result.location.lon },
                { label: null, accuracy: result.location.accuracy }
            );
        } else {
            // Inline only: the map, search and coordinates all still work.
            this.geoError.set(GEOLOCATION_MESSAGES[result.reason]);
        }
    }

    private choose(point: MapPoint, options: { label: string | null; accuracy: number | null }, syncText = true): void {
        const rounded = {
            lat: Number(point.lat.toFixed(COORDINATE_DECIMALS)),
            lon: Number(point.lon.toFixed(COORDINATE_DECIMALS)),
        };
        this.point.set(rounded);
        this.accuracy.set(options.accuracy);
        this.error.set(null);
        if (syncText) {
            this.coordText.set(
                `${rounded.lat.toFixed(COORDINATE_DECIMALS)}, ${rounded.lon.toFixed(COORDINATE_DECIMALS)}`
            );
            this.coordError.set(null);
        }
        // A title the user typed is theirs; only one this dialog filled in may be replaced.
        if (this.label().trim() === '' || this.labelAuto) {
            this.label.set(options.label ?? '');
            this.labelAuto = options.label !== null;
        }
    }

    onLabelInput(value: string): void {
        this.label.set(value);
        this.labelAuto = false;
    }

    // ---- search ----------------------------------------------------------------------------

    onQueryInput(value: string): void {
        this.query.set(value);
        this.cancelSearch();
        this.activeIndex.set(-1);

        const text = value.trim();
        if (text.length < SEARCH_MIN_LENGTH) {
            this.results.set([]);
            this.searchState.set('idle');
            this.searchError.set(null);
            this.listOpen.set(false);
            return;
        }

        const cached = this.cache.get(text.toLowerCase());
        if (cached) {
            this.showResults(cached);
            return;
        }

        this.searchState.set('loading');
        this.searchError.set(null);
        this.timer = setTimeout(() => this.runSearch(text), SEARCH_DEBOUNCE_MS);
    }

    private runSearch(text: string): void {
        this.timer = null;
        this.request = this.searchApi.search(text).subscribe({
            next: (places) => {
                this.cache.set(text.toLowerCase(), places);
                this.showResults(places);
            },
            error: (error: unknown) => {
                this.results.set([]);
                this.listOpen.set(false);
                this.searchState.set('error');
                this.searchError.set(
                    error instanceof HttpErrorResponse && error.status === 429
                        ? 'Too many searches. Wait a moment and try again.'
                        : 'Search is unavailable right now. You can still tap the map or enter coordinates.'
                );
            },
        });
    }

    private showResults(places: PlaceResult[]): void {
        this.results.set(places);
        this.searchState.set('done');
        this.listOpen.set(places.length > 0);
        this.activeIndex.set(-1);
    }

    private cancelSearch(): void {
        if (this.timer !== null) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.request?.unsubscribe();
        this.request = null;
    }

    onSearchKeydown(event: KeyboardEvent): void {
        const count = this.results().length;
        switch (event.key) {
            case 'ArrowDown':
                if (count > 0) {
                    event.preventDefault();
                    this.listOpen.set(true);
                    this.activeIndex.update((i) => (i + 1) % count);
                }
                break;
            case 'ArrowUp':
                if (count > 0) {
                    event.preventDefault();
                    this.listOpen.set(true);
                    this.activeIndex.update((i) => (i <= 0 ? count - 1 : i - 1));
                }
                break;
            case 'Enter': {
                // Enter picks the highlighted result; it never submits the dialog.
                event.preventDefault();
                const place = this.results()[this.activeIndex()];
                if (this.listOpen() && place) {
                    this.selectResult(place);
                }
                break;
            }
            case 'Escape':
                // Closes the list first; a second Escape reaches the dialog.
                if (this.listOpen()) {
                    event.preventDefault();
                    event.stopPropagation();
                    this.listOpen.set(false);
                    this.activeIndex.set(-1);
                }
                break;
        }
    }

    // ---- send ------------------------------------------------------------------------------

    send(): void {
        const point = this.point();
        if (!point || !this.canSend()) {
            return;
        }
        try {
            this.submitted.emit(
                validateLocation({ lat: point.lat, lon: point.lon, accuracy: this.accuracy(), label: this.label() })
            );
        } catch {
            this.error.set(GEOLOCATION_MESSAGES.invalid);
        }
    }
}
