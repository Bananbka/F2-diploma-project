import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { StickerDiscoveryComponent } from './sticker-discovery.component';
import { StickerDiscoveryService } from './sticker-discovery.service';

/** Mounted once in the app root; renders the discovery dialog while the service says it is open. */
@Component({
    selector: 'app-sticker-discovery-host',
    imports: [StickerDiscoveryComponent],
    template: `
        @if (discovery.isOpen()) {
            <app-sticker-discovery (closed)="discovery.close()" />
        }
    `,
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StickerDiscoveryHostComponent {
    protected readonly discovery = inject(StickerDiscoveryService);
}
