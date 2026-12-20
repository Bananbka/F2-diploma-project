import { Injectable, signal } from '@angular/core';

/** Per device, not per account: it is about what this browser fetches, so it never goes to the server. */
export const MAPS_AUTO_KEY = 'mg.maps-auto.v1';

/**
 * Whether a received location loads its map on its own. Off by default: a map is a request for tiles
 * of the area the sender shared, and the user decides when to make it. Stored in this browser's
 * `localStorage`, so it is also part of what "Forget this browser" clears (which turns it off again).
 */
@Injectable({ providedIn: 'root' })
export class MapPreferenceService {
    readonly autoLoad = signal(this.read());

    set(on: boolean): void {
        this.autoLoad.set(on);
        try {
            if (on) {
                localStorage.setItem(MAPS_AUTO_KEY, '1');
            } else {
                localStorage.removeItem(MAPS_AUTO_KEY);
            }
        } catch {
            // Session-only is fine.
        }
    }

    /** Re-read storage, for after something else cleared it. */
    refresh(): void {
        this.autoLoad.set(this.read());
    }

    private read(): boolean {
        try {
            return localStorage.getItem(MAPS_AUTO_KEY) === '1';
        } catch {
            return false;
        }
    }
}
