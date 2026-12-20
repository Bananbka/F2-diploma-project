import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { ExternalLink, LucideAngularModule, MapPin } from 'lucide-angular';

import { MapPreferenceService } from '../../../core/maps/map-preference.service';
import {
    formatCoordinates,
    googleMapsUrl,
    isValidLatitude,
    isValidLongitude,
    LocationPayload,
} from '../../../core/models/message-payload';
import { StaticMapComponent } from '../../../shared/ui/static-map/static-map.component';
import { LocationViewService } from '../location-view-dialog/location-view.service';

/**
 * A shared location: a map thumbnail with the place pinned on it, its title and coordinates, and one
 * outbound link.
 *
 * The thumbnail is drawn locally from tiles fetched through this origin's gateway (`/map-tiles/`),
 * never from an image on someone else's server with the coordinates in its URL; the coordinates
 * themselves exist only inside the sealed message. Tapping it opens a larger, interactive map. The
 * link goes to Google Maps and does so only when the user follows it. The coordinates are
 * range-checked again here even though the payload was validated on receipt.
 *
 * Unless the user turned on "Load maps automatically" (Settings, Privacy & data), no tile is requested
 * until the user taps the placeholder: a received location is someone else's message, and drawing it is a
 * request for map tiles of that area. The choice is per message and per view; it is not remembered.
 *
 * The thumbnail has a fixed height, so the card is the same size before, during and after loading.
 */
@Component({
    selector: 'app-location-card',
    imports: [LucideAngularModule, StaticMapComponent],
    templateUrl: './location-card.component.html',
    styleUrl: './location-card.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LocationCardComponent {
    private readonly viewer = inject(LocationViewService);
    private readonly preference = inject(MapPreferenceService);

    /** The user tapped this card's placeholder. */
    readonly tapped = signal(false);
    readonly showMap = computed(() => this.preference.autoLoad() || this.tapped());

    readonly location = input.required<LocationPayload>();
    /** False during a bulk selection, where a click must pick the message rather than navigate away. */
    readonly interactive = input(true);

    readonly valid = computed(() => {
        const { lat, lon } = this.location();
        return isValidLatitude(lat) && isValidLongitude(lon);
    });

    readonly point = computed(() => {
        const { lat, lon } = this.location();
        return { lat, lon };
    });

    readonly coordinates = computed(() => {
        const { lat, lon } = this.location();
        return this.valid() ? formatCoordinates(lat, lon) : null;
    });

    readonly accuracy = computed(() => {
        const meters = this.location().accuracy;
        if (meters === null || meters === undefined) {
            return null;
        }
        return meters >= 1000 ? `±${(meters / 1000).toFixed(1)} km` : `±${Math.round(meters)} m`;
    });

    readonly mapUrl = computed(() => {
        const { lat, lon } = this.location();
        return googleMapsUrl(lat, lon);
    });

    readonly thumbnailLabel = computed(() => {
        const label = this.location().label;
        return `Open a larger map of ${label ? label : (this.coordinates() ?? 'this location')}`;
    });

    readonly pinIcon = MapPin;
    readonly externalIcon = ExternalLink;

    loadMap(): void {
        if (this.interactive()) {
            this.tapped.set(true);
        }
    }

    expand(): void {
        if (this.interactive() && this.valid()) {
            this.viewer.open(this.location());
        }
    }
}
