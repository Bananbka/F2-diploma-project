import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import { LucideAngularModule, MapPin } from 'lucide-angular';

import { MAP_ATTRIBUTION_TEXT, MAP_TILE_SIZE, MapPoint, pointToTile, tileUrl } from '../../../core/maps/map-geo';
import { SkeletonComponent } from '../skeleton/skeleton.component';
import { SkeletonRegionComponent } from '../skeleton/skeleton-region.component';

/** The grid is 3x3 tiles with the point's own tile in the middle, so the point is always >= 256px from every edge. */
const GRID = 3;

/**
 * A non-interactive map thumbnail: a 3x3 block of tiles from the gateway's `/map-tiles/` proxy,
 * cropped around the point, with a pin on it. No library, no scripts: just nine images, so a
 * conversation full of locations costs nothing but the tiles themselves (and the proxy caches those).
 *
 * The frame has a fixed height, so the card never changes size while it loads: a skeleton fills it
 * until the middle tile arrives, and if that tile cannot be had the frame says so (the card's text
 * still carries the coordinates and the link). The tiles are decoration for sighted users and carry
 * no alt text; the pin is named by the host's `aria-label` through its parent.
 */
@Component({
    selector: 'app-static-map',
    imports: [LucideAngularModule, SkeletonComponent, SkeletonRegionComponent],
    templateUrl: './static-map.component.html',
    styleUrl: './static-map.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StaticMapComponent {
    readonly point = input.required<MapPoint>();
    readonly zoom = input(15);

    /** The middle tile decides: loaded means the picture is there, errored means it is not coming. */
    readonly state = signal<'loading' | 'ready' | 'failed'>('loading');

    protected readonly attribution = MAP_ATTRIBUTION_TEXT;
    protected readonly pinIcon = MapPin;

    protected readonly layout = computed(() => {
        const zoom = this.zoom();
        const { x, y } = pointToTile(this.point(), zoom);
        const centerX = Math.floor(x);
        const centerY = Math.floor(y);
        const wrap = 2 ** zoom;
        const tiles: { key: string; url: string; center: boolean }[] = [];
        for (let row = -1; row < GRID - 1; row++) {
            for (let col = -1; col < GRID - 1; col++) {
                const tileY = centerY + row;
                const tileX = (((centerX + col) % wrap) + wrap) % wrap;
                tiles.push({
                    key: `${zoom}/${tileX}/${tileY}`,
                    // Off the top or bottom of the world there is no tile; an empty cell stays blank.
                    url: tileY < 0 || tileY >= wrap ? '' : tileUrl(zoom, tileX, tileY),
                    center: row === 0 && col === 0,
                });
            }
        }
        // Offset of the point inside the grid, in px: one tile of margin plus its place in the middle tile.
        const offsetX = (1 + (x - centerX)) * MAP_TILE_SIZE;
        const offsetY = (1 + (y - centerY)) * MAP_TILE_SIZE;
        return { tiles, transform: `translate(${-offsetX}px, ${-offsetY}px)` };
    });

    protected onLoad(center: boolean): void {
        if (center) {
            this.state.set('ready');
        }
    }

    protected onError(center: boolean): void {
        if (center) {
            this.state.set('failed');
        }
    }
}
