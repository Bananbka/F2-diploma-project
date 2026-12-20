import {
    ChangeDetectionStrategy,
    Component,
    DestroyRef,
    effect,
    inject,
    input,
    signal,
    untracked,
} from '@angular/core';
import {
    ChartColumn,
    FileText,
    Film,
    Image,
    Lock,
    LucideAngularModule,
    LucideIconData,
    MapPin,
    MessageSquare,
    Mic,
    Smile,
} from 'lucide-angular';

import { decryptAttachment } from '../../../core/crypto/attachment-crypto';
import { AttachmentBatchService } from '../../../core/services/attachment-batch.service';
import { PinnedPreview, PinnedPreviewKind } from '../../../core/services/chat-store.service';
import { SkeletonComponent } from '../../../shared/ui/skeleton/skeleton.component';
import { resolveImageType } from '../../../shared/utils/image-meta';
import { PublicObjectUrlPipe } from '../../../shared/utils/public-object-url';

const ICONS: Record<PinnedPreviewKind, LucideIconData> = {
    text: MessageSquare,
    sticker: Smile,
    photo: Image,
    gif: Image,
    video: Film,
    voice: Mic,
    file: FileText,
    poll: ChartColumn,
    location: MapPin,
    unsupported: MessageSquare,
    empty: MessageSquare,
    unreadable: Lock,
};

/**
 * The small picture beside a pinned message: the sticker itself, a decrypted photo, or an icon for
 * everything that has no picture. Text needs none. Decryption happens here, on the device, with the
 * key that travelled inside the sealed message - the pin metadata carries no content.
 */
@Component({
    selector: 'app-pinned-thumb',
    imports: [LucideAngularModule, PublicObjectUrlPipe, SkeletonComponent],
    host: { '[attr.aria-busy]': 'decrypting() ? "true" : null' },
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        @if (src(); as url) {
            <img
                class="thumb-img"
                [src]="url | publicObjectUrl"
                alt=""
            />
        } @else if (decrypting()) {
            <!-- Same 1.75rem square the picture will fill, so the bar does not move when it lands. -->
            <app-skeleton
                shape="rect"
                width="1.75rem"
                height="1.75rem"
            />
        } @else if (preview().kind !== 'text') {
            <lucide-icon
                class="thumb-icon"
                [img]="icon()"
            />
        }
    `,
    styles: `
        :host {
            display: inline-flex;
            width: 1.75rem;
            height: 1.75rem;
            flex-shrink: 0;
            align-items: center;
            justify-content: center;
        }

        :host:empty {
            display: none;
        }

        .thumb-img {
            width: 1.75rem;
            height: 1.75rem;
            border-radius: var(--radius-lg);
            object-fit: cover;
        }

        .thumb-icon {
            width: 1.125rem;
            height: 1.125rem;
            color: var(--muted-foreground);
        }
    `,
})
export class PinnedThumbComponent {
    private readonly batch = inject(AttachmentBatchService);

    readonly preview = input.required<PinnedPreview>();
    readonly chatId = input.required<string>();

    readonly icon = () => ICONS[this.preview().kind];

    /** The picture to draw, once there is one. A sticker is public and immediate; a photo is decrypted. */
    readonly src = signal<string | null>(null);
    private blobUrl: string | null = null;
    /** A photo is being fetched and decrypted; the icon would read as the final state. */
    readonly decrypting = signal(false);

    constructor() {
        inject(DestroyRef).onDestroy(() => this.release());

        effect(() => {
            const { kind, attachment } = this.preview();
            const chatId = this.chatId();

            untracked(() => {
                this.release();
                if (!attachment) {
                    return;
                }
                if (kind === 'sticker') {
                    this.src.set(attachment.url);
                } else if ((kind === 'photo' || kind === 'gif') && attachment.decryptionKey) {
                    void this.decrypt(chatId, attachment);
                }
            });
        });
    }

    private async decrypt(chatId: string, file: NonNullable<PinnedPreview['attachment']>): Promise<void> {
        this.decrypting.set(true);
        try {
            const ciphertext = await this.batch.fetch(chatId, file.url);
            const plaintext = await decryptAttachment(new Uint8Array(ciphertext), file.decryptionKey!);
            const mime = resolveImageType(file.content_type, file.name, plaintext) ?? file.content_type;
            const url = URL.createObjectURL(new Blob([plaintext as BufferSource], { type: mime }));
            if (this.preview().attachment?.url !== file.url) {
                URL.revokeObjectURL(url);
                return;
            }
            this.blobUrl = url;
            this.src.set(url);
        } catch {
            // Falls back to the icon; the label already says what is pinned.
        } finally {
            if (this.preview().attachment?.url === file.url) {
                this.decrypting.set(false);
            }
        }
    }

    private release(): void {
        if (this.blobUrl) {
            URL.revokeObjectURL(this.blobUrl);
            this.blobUrl = null;
        }
        this.src.set(null);
        this.decrypting.set(false);
    }
}
