import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { ExternalLink, LucideAngularModule, MapPin } from 'lucide-angular';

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

    expand(): void {
        if (this.interactive() && this.valid()) {
            this.viewer.open(this.location());
        }
    }
}
