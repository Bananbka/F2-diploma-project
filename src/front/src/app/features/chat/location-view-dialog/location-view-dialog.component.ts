import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { ExternalLink, LucideAngularModule, X } from 'lucide-angular';

import { formatCoordinates, googleMapsUrl } from '../../../core/models/message-payload';
import { DismissOnEscapeDirective } from '../../../shared/ui/dismiss/dismiss-on-escape.directive';
import { MapViewComponent } from '../../../shared/ui/map-view/map-view.component';
import { LocationViewService } from './location-view.service';

/**
 * A shared location on a full interactive map (pan, zoom, keyboard), opened from a card's thumbnail.
 * Read-only: nothing here can be picked or sent. Leaflet is loaded when this first opens.
 */
@Component({
    selector: 'app-location-view-dialog',
    imports: [DismissOnEscapeDirective, LucideAngularModule, MapViewComponent],
    templateUrl: './location-view-dialog.component.html',
    styleUrl: './location-view-dialog.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LocationViewDialogComponent {
    protected readonly view = inject(LocationViewService);

    protected readonly closeIcon = X;
    protected readonly externalIcon = ExternalLink;

    protected readonly place = computed(() => this.view.current());
    protected readonly point = computed(() => {
        const place = this.place();
        return place ? { lat: place.lat, lon: place.lon } : null;
    });
    protected readonly coordinates = computed(() => {
        const place = this.place();
        return place ? formatCoordinates(place.lat, place.lon) : null;
    });
    protected readonly externalUrl = computed(() => {
        const place = this.place();
        return place ? googleMapsUrl(place.lat, place.lon) : null;
    });
}
