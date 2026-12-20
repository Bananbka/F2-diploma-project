import { Injectable, signal } from '@angular/core';

import { LocationPayload } from '../../../core/models/message-payload';

/**
 * Which shared location is open in the larger map, if any. A card in a bubble opens it and the chat
 * shell renders it: the dialog is `position: fixed`, and a bubble's own transforms and filters would
 * make that fixed to the bubble instead of the screen, so it is not rendered inside one.
 */
@Injectable({ providedIn: 'root' })
export class LocationViewService {
    readonly current = signal<LocationPayload | null>(null);

    open(location: LocationPayload): void {
        this.current.set(location);
    }

    close(): void {
        this.current.set(null);
    }
}
