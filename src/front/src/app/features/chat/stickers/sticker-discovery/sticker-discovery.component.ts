import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    computed,
    DestroyRef,
    ElementRef,
    inject,
    output,
    signal,
    viewChild,
} from '@angular/core';
import { Check, LucideAngularModule, RefreshCw, Search, Smile, TriangleAlert, X } from 'lucide-angular';
import { firstValueFrom } from 'rxjs';

import { StickerPackSummary } from '../../../../core/models/sticker.model';
import { DirectoryService } from '../../../../core/services/directory.service';
import { StickerApiService } from '../../../../core/services/sticker-api.service';
import { DismissOnEscapeDirective } from '../../../../shared/ui/dismiss/dismiss-on-escape.directive';
import { trapTab } from '../../../../shared/ui/focus-trap';
import { SkeletonComponent } from '../../../../shared/ui/skeleton/skeleton.component';
import { SkeletonRegionComponent } from '../../../../shared/ui/skeleton/skeleton-region.component';
import { PublicObjectUrlPipe } from '../../../../shared/utils/public-object-url';

const PAGE_SIZE = 24;
const COVER_TILES = 4;
const THUMB_CONCURRENCY = 4;
const SKELETON_CARDS = [1, 2, 3, 4, 5, 6];

/**
 * Browse and search public sticker packs in a dialog over the chat shell. Subscribing adds a pack to
 * the tray without copying its data — `POST/DELETE /stickers/packs/{id}/subscribe`. Packs the user
 * owns are never offered "Add": they are already theirs.
 */
@Component({
    selector: 'app-sticker-discovery',
    imports: [SkeletonComponent, SkeletonRegionComponent, LucideAngularModule, DismissOnEscapeDirective, PublicObjectUrlPipe],
    templateUrl: './sticker-discovery.component.html',
    styleUrl: './sticker-discovery.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StickerDiscoveryComponent {
    private readonly stickerApi = inject(StickerApiService);
    private readonly directory = inject(DirectoryService);
    private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
    private readonly searchInput = viewChild.required<ElementRef<HTMLInputElement>>('searchInput');

    readonly closed = output<void>();

    readonly query = signal('');
    readonly results = signal<StickerPackSummary[]>([]);
    readonly loading = signal(true);
    readonly loadingMore = signal(false);
    readonly hasMore = signal(false);
    /** The list itself could not load (retryable). */
    readonly loadError = signal(false);
    /** An add/remove/load-more failed; the list is still fine. */
    readonly actionError = signal<string | null>(null);

    /** Ids already in the tray (owned or subscribed) — known from `GET /stickers/packs/mine`. */
    readonly subscribedIds = signal(new Set<string>());
    readonly busyId = signal<string | null>(null);

    /** Image urls of each pack's first stickers; absent while still loading. */
    readonly thumbs = signal(new Map<string, string[]>());

    readonly skeletons = SKELETON_CARDS;
    readonly isSearching = computed(() => this.query().trim().length > 0);

    readonly closeIcon = X;
    readonly searchIcon = Search;
    readonly checkIcon = Check;
    readonly emptyIcon = Smile;
    readonly errorIcon = TriangleAlert;
    readonly retryIcon = RefreshCw;

    private searchTimer: ReturnType<typeof setTimeout> | null = null;
    /** Bumped per search so a slow earlier response cannot overwrite a newer one. */
    private generation = 0;
    private nextOffset = 0;
    private destroyed = false;

    constructor() {
        inject(DestroyRef).onDestroy(() => {
            this.destroyed = true;
            if (this.searchTimer) {
                clearTimeout(this.searchTimer);
            }
        });
        afterNextRender(() => this.searchInput().nativeElement.focus());
        void this.loadMine();
        void this.search();
    }

    private async loadMine(): Promise<void> {
        try {
            const mine = await firstValueFrom(this.stickerApi.getMyPacks());
            this.subscribedIds.set(new Set(mine.map((pack) => pack.id)));
        } catch {
            // Non-fatal: buttons just won't pre-show as already-added.
        }
    }

    onQuery(value: string): void {
        this.query.set(value);
        if (this.searchTimer) {
            clearTimeout(this.searchTimer);
        }
        this.searchTimer = setTimeout(() => void this.search(), 250);
    }

    retry(): void {
        void this.search();
    }

    /** A fresh search from the first page. */
    private async search(): Promise<void> {
        const generation = ++this.generation;
        this.loading.set(true);
        this.loadError.set(false);
        this.actionError.set(null);
        this.loadingMore.set(false);
        this.nextOffset = 0;
        try {
            const { packs, raw } = await this.fetchPage();
            if (generation !== this.generation) {
                return;
            }
            this.results.set(packs);
            this.hasMore.set(raw === PAGE_SIZE);
            this.nextOffset = raw;
            void this.hydrate(packs);
        } catch {
            if (generation === this.generation) {
                this.results.set([]);
                this.hasMore.set(false);
                this.loadError.set(true);
            }
        } finally {
            if (generation === this.generation) {
                this.loading.set(false);
            }
        }
    }

    async loadMore(): Promise<void> {
        if (this.loadingMore() || this.loading() || !this.hasMore()) {
            return;
        }
        const generation = this.generation;
        this.loadingMore.set(true);
        this.actionError.set(null);
        try {
            const { packs, raw } = await this.fetchPage();
            if (generation !== this.generation) {
                return;
            }
            const seen = new Set(this.results().map((pack) => pack.id));
            const fresh = packs.filter((pack) => !seen.has(pack.id));
            this.results.update((current) => [...current, ...fresh]);
            this.hasMore.set(raw === PAGE_SIZE);
            this.nextOffset += raw;
            void this.hydrate(fresh);
        } catch {
            if (generation === this.generation) {
                this.actionError.set('Could not load more packs.');
            }
        } finally {
            if (generation === this.generation) {
                this.loadingMore.set(false);
            }
        }
    }

    /**
     * One page, with empty packs dropped. The server still lists packs with no stickers, so they are
     * filtered here; `raw` is the unfiltered size, which is what decides whether another page exists.
     */
    private async fetchPage(): Promise<{ packs: StickerPackSummary[]; raw: number }> {
        const term = this.query().trim();
        const page = await firstValueFrom(
            this.stickerApi.getPublicPacks(term || undefined, PAGE_SIZE, this.nextOffset)
        );
        return { packs: page.filter((pack) => pack.sticker_count > 0), raw: page.length };
    }

    /** Authors' names and the first few stickers of each pack, fetched a few at a time. */
    private async hydrate(packs: StickerPackSummary[]): Promise<void> {
        void this.directory.resolveMissing(packs.map((pack) => pack.owner_id));
        const queue = packs.filter((pack) => !this.thumbs().has(pack.id));
        const worker = async (): Promise<void> => {
            for (let pack = queue.shift(); pack; pack = queue.shift()) {
                let urls: string[];
                try {
                    const full = await firstValueFrom(this.stickerApi.getPack(pack.id));
                    urls = [...full.stickers]
                        .sort((a, b) => a.position - b.position)
                        .slice(0, COVER_TILES)
                        .map((sticker) => sticker.image_url);
                } catch {
                    urls = pack.cover_image_url ? [pack.cover_image_url] : [];
                }
                if (this.destroyed) {
                    return;
                }
                // Thumbnails are keyed by pack id, so a response that outlived its search is still correct.
                this.thumbs.update((current) => new Map(current).set(pack.id, urls));
            }
        };
        await Promise.all(Array.from({ length: THUMB_CONCURRENCY }, worker));
    }

    coverOf(pack: StickerPackSummary): string[] | null {
        return this.thumbs().get(pack.id) ?? null;
    }

    authorOf(pack: StickerPackSummary): string {
        return this.directory.isMe(pack.owner_id) ? 'You' : this.directory.lookup(pack.owner_id).name;
    }

    isOwn(pack: StickerPackSummary): boolean {
        return this.directory.isMe(pack.owner_id);
    }

    isSubscribed(pack: StickerPackSummary): boolean {
        return this.subscribedIds().has(pack.id);
    }

    async toggleSubscribe(pack: StickerPackSummary): Promise<void> {
        if (this.isOwn(pack) || this.busyId()) {
            return;
        }
        this.busyId.set(pack.id);
        this.actionError.set(null);
        const subscribed = this.isSubscribed(pack);
        try {
            if (subscribed) {
                await firstValueFrom(this.stickerApi.unsubscribe(pack.id));
                this.subscribedIds.update((current) => {
                    const next = new Set(current);
                    next.delete(pack.id);
                    return next;
                });
            } else {
                await firstValueFrom(this.stickerApi.subscribe(pack.id));
                this.subscribedIds.update((current) => new Set(current).add(pack.id));
            }
        } catch {
            this.actionError.set(subscribed ? 'Could not remove that pack.' : 'Could not add that pack.');
        } finally {
            this.busyId.set(null);
        }
    }

    onKeydown(event: KeyboardEvent): void {
        trapTab(event, this.host.nativeElement);
    }
}
