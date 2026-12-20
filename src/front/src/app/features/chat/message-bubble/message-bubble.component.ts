import { NgTemplateOutlet } from '@angular/common';
import {
    ChangeDetectionStrategy,
    Component,
    computed,
    DestroyRef,
    effect,
    ElementRef,
    inject,
    input,
    output,
    signal,
    untracked,
} from '@angular/core';
import {
    AlertTriangle,
    Archive,
    Check,
    CheckCheck,
    Clock,
    Download,
    Film,
    Forward,
    Layers,
    Lock,
    LucideAngularModule,
    LucideIconData,
    MoreVertical,
    Paperclip,
    Pause,
    Pencil,
    Pin,
    Play,
    RefreshCw,
    Reply,
    ShieldAlert,
    ShieldCheck,
    ShieldOff,
    Smile,
    SmilePlus,
    Trash2,
} from 'lucide-angular';

import { decryptAttachment } from '../../../core/crypto/attachment-crypto';
import { MessageAttachment } from '../../../core/models/crypto.model';
import { UnsupportedReason } from '../../../core/models/message-payload';
import { AttachmentBatchService } from '../../../core/services/attachment-batch.service';
import { MessageReadReceipt, readablePreviewText } from '../../../core/services/chat-store.service';
import { DirectoryService } from '../../../core/services/directory.service';
import { contentOf, DecryptedMessage, DecryptStatus } from '../../../core/services/message.service';
import { VisibleOnceDirective } from '../../../shared/directives/visible-once.directive';
import { TwemojiPipe } from '../../../shared/emoji/twemoji.pipe';
import { AvatarComponent } from '../../../shared/ui/avatar/avatar.component';
import { ContextMenuEntry, MenuSource } from '../../../shared/ui/context-menu/context-menu.model';
import { LongPressDirective, LongPressEvent } from '../../../shared/ui/long-press/long-press.directive';
import { SkeletonComponent } from '../../../shared/ui/skeleton/skeleton.component';
import { SkeletonRegionComponent } from '../../../shared/ui/skeleton/skeleton-region.component';
import { messageTime } from '../../../shared/utils/display';
import { formatBytes } from '../../../shared/utils/format';
import { resolveImageType, typeMayBeTransparent } from '../../../shared/utils/image-meta';
import { PublicObjectUrlPipe } from '../../../shared/utils/public-object-url';
import { safeFileName } from '../../../shared/utils/safe-file-name';
import { LocationCardComponent } from '../location-card/location-card.component';
import { MediaViewerService } from '../media-viewer/media-viewer.service';
import { PollCardComponent } from '../poll-card/poll-card.component';
import { ReactionChipComponent } from '../reaction-chip/reaction-chip.component';
import { ReactionPickerComponent } from '../reaction-picker/reaction-picker.component';

/** Where a media attachment is in its own, separate (lazier) decrypt lifecycle. */
type MediaStatus = 'idle' | 'decrypting' | 'ready' | 'error';

interface MediaEntry {
    status: MediaStatus;
    /** What the decrypted bytes really are (sniffed), which beats the declared type of an encrypted upload. */
    mime?: string;
    /** `URL.createObjectURL` on the decrypted plaintext — revoked on removal/destroy. */
    objectUrl?: string;
}

/** A file attachment's on-demand decrypt-and-download, which has no lasting result to keep. */
interface DownloadEntry {
    status: 'decrypting' | 'error';
    /** Shown to the user verbatim when `status` is `error`. */
    error?: string;
}

/** How long a download's blob URL outlives the click that used it, so the browser can finish reading it. */
const DOWNLOAD_URL_TTL_MS = 30_000;

/**
 * Why a file in a message we could not open is not offered, per status. The key for every
 * attachment travels inside the sealed message, so no opened message means no key.
 */
const UNAVAILABLE_NOTES: Partial<Record<DecryptStatus, string>> = {
    no_key: 'The file can be decrypted once this message can be. Its key is inside the message.',
    unverified: 'Not offered: the message’s signature did not verify, so this file may not be what the sender sent.',
    failed: 'This message could not be decrypted, so the key for this file is unavailable and it cannot be opened.',
    legacy: 'This message uses the pre-migration scheme. Its file cannot be decrypted.',
};
const UNAVAILABLE_FALLBACK = 'This file cannot be decrypted because the message it belongs to could not be opened.';

/**
 * The curated quick-react set. Not exhaustive — a full emoji keyboard is out of scope — but this
 * covers the common messenger reactions (Telegram/Discord/Slack all ship a similar short list),
 * plus a text input for anything else. The server accepts any non-ASCII emoji
 * (`validate_emoji`), so "other" is not artificially restricted to this set.
 */
/** Long press and `contextmenu` can both fire for one touch; the first to open the menu wins. */
const MENU_DEDUPE_MS = 700;

/** A request for the message's actions menu, from a right-click, the Menu key, a long press or the overflow button. */
export interface MessageMenuRequest {
    message: DecryptedMessage;
    x: number;
    y: number;
    source?: MenuSource;
    /** Where focus returns when the menu closes. */
    trigger?: HTMLElement;
    /** Entries for whatever was under the pointer (a sticker), shown above the message actions. */
    extra?: ContextMenuEntry[];
}

/** One emoji, grouped, for rendering as a pill. */
export interface ReactionGroup {
    emoji: string;
    count: number;
    mine: boolean;
}

/**
 * How a status renders.
 *
 * Every `DecryptStatus` gets its own treatment, because collapsing them makes the interface lie
 * about the guarantee — see `docs/ui-states.md`. In particular:
 *
 *   `no_key`      is transient and normal, so it must not look like an error.
 *   `unverified`  decrypted but unauthenticated: the content may be forged, so it must not look
 *                 like ordinary text.
 *   `failed`      could be tampering, so it must not look like a blank message.
 *   `legacy`      is permanently unreadable, so it must not look like loading.
 *   `plaintext`   carries no confidentiality, so it must not show a lock.
 */
interface StatusView {
    /** Body text when the message itself has none. */
    placeholder: string | null;
    detail: string | null;
    tone: 'normal' | 'pending' | 'warn' | 'danger' | 'inert';
    icon: LucideIconData | null;
}

/**
 * How long a `no_key` message stays quiet before it explains itself.
 *
 * `docs/ui-states.md` calls this state transient and normal, and the client now pulls grants on a
 * backoff starting at 400ms, so the overwhelmingly common case resolves within a beat. Announcing a
 * missing key for that beat trains the reader to ignore the notice — and it is the notice that
 * matters on the rare occasion the key really is absent.
 *
 * The message body is still withheld during the grace period. This delays an explanation, never
 * content: nothing unread is ever shown as though it had been decrypted.
 */
const NO_KEY_GRACE_MS = 1500;

/** The quiet first phase of `no_key`: waiting, with no claim that anything is wrong. */
const SETTLING_VIEW: StatusView = {
    placeholder: 'Decrypting…',
    detail: null,
    tone: 'pending',
    icon: null,
};

/** Why a sealed payload is shown as unsupported - never as text, and never silently dropped. */
const UNSUPPORTED_DETAILS: Record<UnsupportedReason, string> = {
    unknown_type: 'This message is of a type this version of the app does not understand.',
    newer_version: 'This message uses a newer format than this version of the app understands.',
    malformed: 'This message claims to be a structured message but its contents are not valid.',
    misplaced: 'This message was filed in a way that does not match its contents, so it is not shown.',
};

const STATUS_VIEWS: Record<DecryptStatus, StatusView> = {
    ok: { placeholder: null, detail: null, tone: 'normal', icon: null },
    plaintext: { placeholder: null, detail: null, tone: 'normal', icon: null },
    no_key: {
        placeholder: 'Not readable on this device yet',
        detail:
            'This device does not hold the sender’s key for this message. If this does not resolve, that key may no longer be available to this device.',
        tone: 'pending',
        icon: Lock,
    },
    unverified: {
        placeholder: null,
        detail: 'Signature did not verify — this content may have been forged.',
        tone: 'warn',
        icon: ShieldAlert,
    },
    failed: {
        placeholder: 'Could not be decrypted',
        detail: 'Tampering, a consumed chain index, or a stale grant. The original content is not recoverable here.',
        tone: 'danger',
        icon: AlertTriangle,
    },
    legacy: {
        placeholder: 'Permanently unreadable',
        detail: 'Encrypted with the pre-migration scheme. There is no key that can open it.',
        tone: 'inert',
        icon: Archive,
    },
};

@Component({
    selector: 'app-message-bubble',
    imports: [NgTemplateOutlet, SkeletonComponent, SkeletonRegionComponent, 
        LucideAngularModule,
        AvatarComponent,
        VisibleOnceDirective,
        TwemojiPipe,
        PublicObjectUrlPipe,
        PollCardComponent,
        LocationCardComponent,
        ReactionPickerComponent,
        ReactionChipComponent,
    ],
    templateUrl: './message-bubble.component.html',
    styleUrl: './message-bubble.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
    // The touch way into the same menu: iOS Safari raises no `contextmenu` on a press-and-hold at all.
    hostDirectives: [{ directive: LongPressDirective, outputs: ['longPress'] }],
    host: {
        '(longPress)': 'onLongPress($event)',
        '(contextmenu)': 'onContextMenu($event)',
        '(dblclick)': 'onDoubleClick($event)',
        '(click)': 'onClick()',
        '[class.is-selectable]': 'selecting()',
        '[class.is-selected]': 'selected()',
        // Addressable so a reply quote can scroll to the message it quotes.
        '[attr.id]': '"msg-" + message().id',
        '[class.is-outgoing]': 'isOwn()',
        // Broadcast feeds (channels) put every post on the left, mine included.
        '[class.is-broadcast]': 'broadcast()',
        '[class.is-media-only]': 'mediaLayout() === "only"',
        '[class.is-leading]': '!isOwn() || broadcast()',
        '[attr.data-delivery]': 'delivery()',
        // An attribute rather than a `[class]` string: a class-map binding competes with the
        // `[class.is-outgoing]` binding for the same property, and the tone styles need both to be
        // reliably present at once.
        '[attr.data-tone]': 'view().tone',
    },
})
export class MessageBubbleComponent {
    private readonly directory = inject(DirectoryService);
    private readonly viewer = inject(MediaViewerService);
    private readonly attachmentBatch = inject(AttachmentBatchService);
    private readonly destroyRef = inject(DestroyRef);
    private readonly elementRef = inject<ElementRef<HTMLElement>>(ElementRef);

    readonly message = input.required<DecryptedMessage>();
    /** Groups and channels label each sender; a two-party chat does not need to. */
    readonly showSender = input(true);
    /** A channel: every post is left-aligned like an incoming message, whoever wrote it. */
    readonly broadcast = input(false);
    readonly canDelete = input(false);
    /**
     * Where an outgoing message is in its journey.
     *
     * Present so a message still being sent renders through this component rather than a parallel
     * one. Two implementations of a bubble cannot be kept pixel-identical by hand, and any drift
     * shows up as the message restyling itself the instant the send is accepted.
     */
    readonly delivery = input<'sent' | 'sending' | 'failed'>('sent');

    /**
     * How many of the chat's other participants have read up to this message — `null` when there
     * is nothing to report (a channel, or a message not yet accepted by the server).
     *
     * Rendered only for the current user's own sent messages: a bubble for someone else's message
     * has nothing useful to say about who has read it.
     */
    readonly readReceipt = input<MessageReadReceipt | null>(null);

    readonly deleteRequested = output<string>();
    readonly editRequested = output<DecryptedMessage>();
    readonly replyRequested = output<DecryptedMessage>();
    /** Right-click, the Menu key, or the overflow button — all ask for the same menu. */
    readonly menuRequested = output<MessageMenuRequest>();
    /** Tapping a quote asks to be taken to the message it quotes. */
    readonly jumpRequested = output<string>();
    readonly selectionToggled = output<string>();
    /**
     * Emitted for both adding and removing: the store's `react` call is itself a toggle, so a pill
     * we already hold and a fresh pick from the tray both go through the same event.
     */
    readonly reactionToggled = output<string>();
    /** A sticker was activated — asks the chat to show the pack that sticker belongs to. */
    readonly stickerPackRequested = output<string>();

    /** True while a bulk selection is in progress anywhere in the conversation. */
    readonly selecting = input(false);
    readonly selected = input(false);

    /** The message this one answers, if it is on screen. */
    readonly replyTo = input<DecryptedMessage | null>(null);

    /**
     * Only our own readable messages can be edited.
     *
     * An edit re-seals the content under a fresh chain index, which means composing new ciphertext —
     * impossible for a message we could not open, and meaningless for a channel post or a legacy one.
     */
    /** A post with neither text nor anything to show must say so rather than render an empty bubble. */
    readonly isEmptyPost = computed(
        () =>
            this.contentKind() === 'text' &&
            this.message().text === '' &&
            this.message().attachments.length === 0 &&
            this.message().status !== 'no_key' &&
            // Our own send in flight carries its content from the start; never flash "nothing here".
            this.delivery() !== 'sending'
    );

    readonly canEdit = computed(() => this.isOwn() && this.message().status === 'ok' && this.contentKind() === 'text');

    /** What the sealed payload is. A message we could not open has no payload, so it reads as text. */
    readonly contentKind = computed(() => contentOf(this.message()).kind);

    readonly locationContent = computed(() => {
        const content = contentOf(this.message());
        return content.kind === 'location' ? content.location : null;
    });

    readonly unsupportedDetail = computed(() => {
        const content = contentOf(this.message());
        return content.kind === 'unsupported' ? UNSUPPORTED_DETAILS[content.reason] : null;
    });

    /** One line for a quote of another message: typed content and attachment-only messages included. */
    quotePreview(quoted: DecryptedMessage): string {
        return readablePreviewText(quoted) ?? 'Unreadable message';
    }

    /** True while a freshly seen `no_key` is still within its grace period. */
    private readonly settling = signal(false);

    readonly isOwn = computed(() => this.directory.isMe(this.message().senderId));
    readonly sender = computed(() => this.directory.lookup(this.message().senderId));
    readonly time = computed(() => messageTime(this.message().createdAt));

    readonly view = computed(() => {
        const status = this.message().status;
        return status === 'no_key' && this.settling() ? SETTLING_VIEW : STATUS_VIEWS[status];
    });

    /** Only ever true when a signature was actually checked and passed — never a default. */
    readonly showVerified = computed(() => this.message().senderVerified && this.message().status === 'ok');

    /** A channel post is signed but not confidential, so it gets the opposite of a lock. */
    readonly showBroadcastMark = computed(() => this.message().status === 'plaintext');

    /**
     * Only decrypt and render real media for a message we actually opened. `docs/ui-states.md`
     * governs every other status — `no_key`/`unverified`/`failed`/`legacy` must never show
     * anything that looks like successfully-rendered content, attachments included.
     */
    readonly canRenderMedia = computed(() => {
        const status = this.message().status;
        return status === 'ok' || status === 'plaintext';
    });

    /**
     * How a message made only of pictures or video is drawn: `only` (no caption) makes the media the
     * bubble itself, with the time overlaid; `captioned` puts the media edge to edge on top, with the
     * bubble colour kept for the caption strip. Anything else keeps the ordinary padded bubble.
     */
    readonly mediaLayout = computed<'none' | 'only' | 'captioned'>(() => {
        const message = this.message();
        if (!this.canRenderMedia() || this.isStickerOnly() || this.contentKind() !== 'text') {
            return 'none';
        }
        const files = message.attachments;
        if (!files.length || !files.every((f) => f.kind === 'image' || f.kind === 'video' || f.kind === 'gif')) {
            return 'none';
        }
        return message.text?.trim() ? 'captioned' : 'only';
    });

    /** Reserve the media's box before it loads, when the sender told us its size. */
    aspectOf(file: { url: string; width?: number | null; height?: number | null }): string | null {
        if (file.width && file.height) {
            return `${file.width} / ${file.height}`;
        }
        return this.naturalRatios().get(file.url) ?? null;
    }

    /** Ratios read from the decoded picture, for attachments whose sender gave no size. */
    private readonly naturalRatios = signal<ReadonlyMap<string, string>>(new Map());

    onImageLoad(file: { url: string }, event: Event): void {
        const img = event.target as HTMLImageElement;
        if (img.naturalWidth && img.naturalHeight && !this.naturalRatios().has(file.url)) {
            this.naturalRatios.update((all) =>
                new Map(all).set(file.url, `${img.naturalWidth} / ${img.naturalHeight}`)
            );
        }
    }

    /** PNG, WebP and GIF can have transparent pixels, which show on a white backing rather than the bubble. */
    hasAlpha(file: { url: string; name: string; content_type: string }): boolean {
        const entry = this.mediaState().get(file.url);
        return typeMayBeTransparent(entry?.mime ?? resolveImageType(file.content_type, file.name));
    }

    openMedia(file: MessageAttachment, event?: Event): void {
        if (this.selecting() || this.mediaStatus(file.url) !== 'ready') {
            return;
        }
        event?.stopPropagation();
        this.viewer.open(this.message().chatId, file.url);
    }

    /**
     * Time, edited mark and tick live inside the bubble, as in the UI kit. A bare sticker and a bare
     * picture have no bubble body to hold them (the picture carries its own time pill), so for those
     * they stay in the footer row.
     */
    readonly stampInBubble = computed(() => !this.isStickerOnly() && this.mediaLayout() !== 'only');

    /** A sticker is a bare image with no bubble chrome — only when it is the *entire* message. */
    readonly isStickerOnly = computed(() => {
        const message = this.message();
        return (
            this.canRenderMedia() &&
            !message.text &&
            message.attachments.length === 1 &&
            message.attachments[0].kind === 'sticker'
        );
    });

    /**
     * A sticker opens its pack only on a message we opened and the server accepted. A pending or
     * failed send has no accepted sticker to look up, and a bulk selection turns clicks into picks.
     */
    readonly canOpenStickerPack = computed(
        () => this.canRenderMedia() && this.delivery() === 'sent' && !this.selecting()
    );

    /** Per-attachment decrypt state, keyed by url. A `Map` so one re-render covers every tile. */
    readonly mediaState = signal<Map<string, MediaEntry>>(new Map());
    /** The one audio attachment currently playing, if any — native elements are looked up by url. */
    readonly playingUrl = signal<string | null>(null);

    readonly playIcon = Play;
    readonly pauseIcon = Pause;
    readonly filmIcon = Film;
    readonly alertIcon = AlertTriangle;

    constructor() {
        let timer: ReturnType<typeof setTimeout> | null = null;

        // Audio decrypts immediately on render — voice notes are small — unlike image/video, which
        // wait for `appVisibleOnce` so a long scrollback does not decrypt every video in it at once.
        effect(() => {
            const message = this.message();
            const canRender = this.canRenderMedia();
            const accepted = this.delivery() === 'sent';

            untracked(() => {
                if (!canRender || !accepted) {
                    return;
                }
                for (const file of message.attachments) {
                    if (file.kind === 'audio') {
                        void this.ensureDecrypted(file);
                    }
                }
                // Tiles that scrolled into view while the send was in flight asked to decrypt and were
                // told to wait; the server will serve them now.
                for (const file of message.attachments) {
                    if (this.deferredDecrypts.delete(file.url)) {
                        void this.ensureDecrypted(file);
                    }
                }
            });
        });

        this.destroyRef.onDestroy(() => {
            this.revokeMediaUrls();
            this.revokeDownloadUrls();
        });

        // Only the first sighting of a no_key gets the grace period. A message still unreadable after
        // the retries have run stays escalated rather than flickering back to a calm state.
        effect(() => {
            const isMissingKey = this.message().status === 'no_key';

            untracked(() => {
                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }

                this.settling.set(isMissingKey);
                if (isMissingKey) {
                    timer = setTimeout(() => this.settling.set(false), NO_KEY_GRACE_MS);
                }
            });
        });

        // Everything this bubble has decrypted is available to the viewer, so stepping through a chat's
        // pictures never decrypts again; the entries go when this bubble (and its blob URLs) does.
        const registered = new Set<string>();
        effect(() => {
            const message = this.message();
            const sender = this.sender().name;
            const time = this.time();
            for (const file of message.attachments) {
                const objectUrl = this.mediaState().get(file.url)?.objectUrl;
                if (objectUrl && (file.kind === 'image' || file.kind === 'gif')) {
                    registered.add(file.url);
                    this.viewer.register(message.chatId, {
                        key: file.url,
                        messageId: message.id,
                        objectUrl,
                        name: safeFileName(file.name),
                        contentType: this.mediaState().get(file.url)?.mime ?? file.content_type,
                        kind: file.kind,
                        sender,
                        time,
                    });
                }
            }
        });
        this.destroyRef.onDestroy(() => registered.forEach((key) => this.viewer.unregister(key)));

        this.destroyRef.onDestroy(() => {
            if (timer) {
                clearTimeout(timer);
            }
        });

        // Close the reaction tray on any click outside it, the same pattern the context menu uses.
        const onPointerDown = (event: MouseEvent) => {
            if (!this.pickerOpen()) {
                return;
            }
            const target = event.target as HTMLElement;
            if (!target.closest('.reactions-picker') && !target.closest('.react-trigger')) {
                this.closePicker();
            }
        };
        document.addEventListener('mousedown', onPointerDown, true);
        this.destroyRef.onDestroy(() => document.removeEventListener('mousedown', onPointerDown, true));
    }

    /**
     * Every other participant has read up to this message.
     *
     * A private chat has exactly one "other", so this is the ordinary read/unread tick. A group's
     * `total` is every other member, so this is only true once the whole roster has caught up —
     * `showReadCount` covers the more common partial case.
     */
    readonly isFullyRead = computed(() => {
        const receipt = this.readReceipt();
        return (
            this.delivery() === 'sent' && receipt !== null && receipt.total > 0 && receipt.readCount >= receipt.total
        );
    });

    readonly deliveryTitle = computed(() => {
        if (this.delivery() === 'sending') {
            return 'Sending';
        }
        if (this.delivery() === 'failed') {
            return 'Not sent';
        }
        if (this.isFullyRead()) {
            return 'Read';
        }
        const receipt = this.readReceipt();
        if (receipt && receipt.readCount > 0) {
            return `Read by ${receipt.readCount} of ${receipt.total}`;
        }
        return 'Sent';
    });

    /** The status glyph for our own message: pending, delivered, or rejected. */
    readonly deliveryIcon = computed(() => {
        switch (this.delivery()) {
            case 'sending':
                return Clock;
            case 'failed':
                return AlertTriangle;
            default:
                return this.isFullyRead() ? this.checkCheckIcon : this.checkIcon;
        }
    });

    readonly checkIcon = Check;
    readonly checkCheckIcon = CheckCheck;
    readonly refreshIcon = RefreshCw;
    readonly shieldCheckIcon = ShieldCheck;
    readonly shieldOffIcon = ShieldOff;
    readonly trashIcon = Trash2;
    readonly replyIcon = Reply;
    readonly editIcon = Pencil;
    readonly paperclipIcon = Paperclip;
    readonly downloadIcon = Download;
    readonly lockIcon = Lock;
    readonly moreIcon = MoreVertical;
    readonly forwardIcon = Forward;
    readonly smileIcon = Smile;
    readonly smilePlusIcon = SmilePlus;
    readonly pinIcon = Pin;

    /** Open while picking a reaction from the tray. */
    readonly pickerOpen = signal(false);
    /** Emoji I have already reacted with on this message. */
    readonly myReactions = computed(() =>
        this.reactionGroups()
            .filter((g) => g.mine)
            .map((g) => g.emoji)
    );

    /** Every emoji on the message, for the picker's distinct-reaction cap. */
    readonly presentReactions = computed(() => this.reactionGroups().map((g) => g.emoji));

    /** Reactions on this message, grouped by emoji so the bubble renders one pill per emoji. */
    readonly reactionGroups = computed<ReactionGroup[]>(() => {
        const reactions = this.message().reactions;
        const groups = new Map<string, ReactionGroup>();

        for (const reaction of reactions) {
            const existing = groups.get(reaction.emoji);
            const mine = existing?.mine || this.directory.isMe(reaction.user_id);
            groups.set(reaction.emoji, {
                emoji: reaction.emoji,
                count: (existing?.count ?? 0) + 1,
                mine,
            });
        }

        return [...groups.values()];
    });

    /** The original author of a forwarded copy, resolved like any other sender. */
    readonly forwardedAuthor = computed(() => {
        const origin = this.message().forwardedFrom;
        if (!origin) {
            return '';
        }
        if (this.directory.isMe(origin.user_id)) {
            return 'you';
        }
        // The id is the forwarder's unverifiable claim. Naming it from what this client knows about
        // that id is a label, not a provenance check; an id nobody here can name reads as a neutral
        // "a member" rather than a raw "Member 3874a129".
        const author = this.directory.lookup(origin.user_id);
        return author.resolved ? author.name : 'a member';
    });

    /**
     * Open the actions menu at the pointer.
     *
     * The browser menu is suppressed on purpose — these actions are the useful ones here, and the
     * content is ciphertext the browser's own items cannot do anything sensible with. The Menu key
     * and Shift+F10 raise this same event, so the keyboard path comes free.
     */
    onContextMenu(event: MouseEvent): void {
        // Links and selected text keep the browser's menu (copy, open link, save as): those are
        // the useful actions there, and none of them is something this menu could do.
        if (event.defaultPrevented || this.wantsNativeMenu(event.target)) {
            return;
        }
        event.preventDefault();
        // Android raises `contextmenu` for the press the long-press handler already answered.
        if (Date.now() - this.lastMenuAt < MENU_DEDUPE_MS) {
            return;
        }

        // The Menu key and Shift+F10 raise this event with no pointer position.
        const fromKeyboard = event.clientX === 0 && event.clientY === 0 && event.detail === 0;
        const rect = this.elementRef.nativeElement.getBoundingClientRect();
        this.openMenu(
            fromKeyboard ? rect.left + Math.min(rect.width / 2, 120) : event.clientX,
            fromKeyboard ? rect.top + Math.min(rect.height / 2, 24) : event.clientY,
            fromKeyboard ? 'keyboard' : (event as PointerEvent).pointerType === 'touch' ? 'touch' : 'mouse',
            event.target
        );
    }

    /** A finger held on the message: the same menu as right-click, anchored under the finger. */
    onLongPress(event: LongPressEvent): void {
        if (this.wantsNativeMenu(event.target) || Date.now() - this.lastMenuAt < MENU_DEDUPE_MS) {
            return;
        }
        this.openMenu(event.x, event.y, 'touch', event.target);
    }

    private lastMenuAt = -Infinity;

    private openMenu(x: number, y: number, source: MenuSource, target: EventTarget | null): void {
        this.lastMenuAt = Date.now();
        const sticker = (target as Element | null)?.closest?.<HTMLElement>('[data-sticker-url]');
        const stickerUrl = sticker?.dataset['stickerUrl'];

        this.menuRequested.emit({
            message: this.message(),
            x,
            y,
            source,
            trigger: this.elementRef.nativeElement,
            extra: stickerUrl && this.canOpenStickerPack() ? this.stickerEntries(stickerUrl) : undefined,
        });
    }

    private wantsNativeMenu(target: EventTarget | null): boolean {
        if (!(target instanceof Element)) {
            return false;
        }
        if (target.closest('a[href]')) {
            return true;
        }
        const selection = window.getSelection();
        return (
            !!selection &&
            !selection.isCollapsed &&
            selection.toString().length > 0 &&
            selection.containsNode(target, true)
        );
    }

    /** What a sticker adds to the message menu: a way to see the pack it came from. */
    private stickerEntries(url: string): ContextMenuEntry[] {
        return [
            { icon: Layers, label: 'View Sticker Set', action: () => this.stickerPackRequested.emit(url) },
            { separator: true },
        ];
    }

    /**
     * Double-click replies, the way Telegram does.
     *
     * The default action is suppressed because a double-click would otherwise select a word, leaving
     * a stray highlight behind every reply. Suppressed only when it actually starts a reply, so
     * double-clicking to select a word still works while picking messages for a bulk action.
     */
    onDoubleClick(event: MouseEvent): void {
        if (this.selecting()) {
            return;
        }

        event.preventDefault();
        window.getSelection()?.removeAllRanges();
        this.replyRequested.emit(this.message());
    }

    openStickerPack(event: Event, file: MessageAttachment): void {
        // Space would scroll the conversation; the click must not reach the bubble's own handlers.
        event.preventDefault();
        event.stopPropagation();
        if (!this.canOpenStickerPack()) {
            return;
        }
        this.stickerPackRequested.emit(file.url);
    }

    /** While a selection is in progress a plain click picks messages rather than doing nothing. */
    onClick(): void {
        if (this.selecting()) {
            this.selectionToggled.emit(this.message().id);
        }
    }

    /** Touch and trackpad users who have no right button still need a way in. */
    openMenuFromButton(event: MouseEvent): void {
        event.stopPropagation();
        const button = event.currentTarget as HTMLElement;
        const rect = button.getBoundingClientRect();
        this.menuRequested.emit({
            message: this.message(),
            x: rect.left,
            y: rect.bottom + 4,
            source: event.detail === 0 ? 'keyboard' : 'mouse',
            trigger: button,
        });
    }

    /** Per-file download state, keyed by url. Absent means idle (or the last download succeeded). */
    readonly downloads = signal<ReadonlyMap<string, DownloadEntry>>(new Map());
    /** Blob URLs handed to the browser for a download and not yet revoked, with their revoke timers. */
    private readonly pendingDownloadUrls = new Map<string, ReturnType<typeof setTimeout>>();

    /** Why a file in this (unopened) message is shown but not offered. */
    readonly unavailableNote = computed(() => UNAVAILABLE_NOTES[this.message().status] ?? UNAVAILABLE_FALLBACK);

    /** An opened message that still carries no key for a file: the sender never sealed one. */
    readonly noKeyNote =
        'No decryption key for this file was sealed into the message, so it cannot be opened. ' +
        'The server holds only ciphertext.';

    downloadStatus(url: string): DownloadEntry['status'] | 'idle' {
        return this.downloads().get(url)?.status ?? 'idle';
    }

    downloadError(url: string): string | null {
        const entry = this.downloads().get(url);
        return entry?.status === 'error' ? (entry.error ?? 'Could not download this file.') : null;
    }

    /**
     * Fetch, decrypt and save one file attachment.
     *
     * The server stores only `nonce || ciphertext`, so linking straight to it would hand the user
     * a file nobody can open. Instead this goes through the same batch fetch + `decryptAttachment`
     * path images and voice notes use, wraps the plaintext in a blob URL, and clicks a detached
     * `<a download>` for it. Never cached: a file is fetched again on each click, so its plaintext
     * does not outlive the download.
     */
    async downloadFile(file: MessageAttachment, event?: Event): Promise<void> {
        // During a bulk selection a click picks the message; let it reach the host's handler.
        if (this.selecting()) {
            return;
        }
        event?.stopPropagation();

        if (this.downloadStatus(file.url) === 'decrypting') {
            return;
        }
        // The template never offers the button in these cases; refuse defensively all the same.
        if (!this.canRenderMedia()) {
            this.setDownload(file.url, { status: 'error', error: this.unavailableNote() });
            return;
        }
        if (!file.decryptionKey) {
            this.setDownload(file.url, { status: 'error', error: this.noKeyNote });
            return;
        }

        this.setDownload(file.url, { status: 'decrypting' });

        let ciphertext: ArrayBuffer;
        try {
            ciphertext = await this.attachmentBatch.fetch(this.message().chatId, file.url);
        } catch {
            this.setDownload(file.url, {
                status: 'error',
                error: 'Could not fetch this file from the server. Try again.',
            });
            return;
        }

        let plaintext: Uint8Array;
        try {
            plaintext = await decryptAttachment(new Uint8Array(ciphertext), file.decryptionKey);
        } catch {
            this.setDownload(file.url, {
                status: 'error',
                error: 'This file could not be decrypted. It may have been altered, or its key does not match.',
            });
            return;
        }

        try {
            this.saveBlob(plaintext, safeFileName(file.name));
            this.setDownload(file.url, null);
        } catch {
            this.setDownload(file.url, { status: 'error', error: 'The browser refused to save this file.' });
        }
    }

    /**
     * Hand decrypted bytes to the browser as a download.
     *
     * Always `application/octet-stream`, whatever the sender declared: a blob URL inherits this
     * page's origin, so a blob typed `text/html` would be same-origin markup if it were ever
     * navigated to rather than downloaded. The file name keeps its extension for the OS.
     */
    /** The attachment's name with anything that could misrepresent it removed; see `safeFileName`. */
    fileName(file: MessageAttachment): string {
        return safeFileName(file.name);
    }

    private saveBlob(plaintext: Uint8Array, name: string): void {
        const objectUrl = URL.createObjectURL(
            new Blob([plaintext as BufferSource], { type: 'application/octet-stream' })
        );
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = name || 'attachment';
        link.rel = 'noopener';
        link.style.display = 'none';
        document.body.appendChild(link);
        try {
            link.click();
        } finally {
            link.remove();
            // Revoking synchronously can cancel the download in some browsers before it has read
            // the blob, so the URL is kept briefly — and revoked on destroy if that comes first.
            this.pendingDownloadUrls.set(
                objectUrl,
                setTimeout(() => {
                    URL.revokeObjectURL(objectUrl);
                    this.pendingDownloadUrls.delete(objectUrl);
                }, DOWNLOAD_URL_TTL_MS)
            );
        }
    }

    private setDownload(url: string, entry: DownloadEntry | null): void {
        this.downloads.update((current) => {
            const next = new Map(current);
            if (entry) {
                next.set(url, entry);
            } else {
                next.delete(url);
            }
            return next;
        });
    }

    private revokeDownloadUrls(): void {
        for (const [objectUrl, timer] of this.pendingDownloadUrls) {
            clearTimeout(timer);
            URL.revokeObjectURL(objectUrl);
        }
        this.pendingDownloadUrls.clear();
    }

    readableSize(bytes: number): string {
        return formatBytes(bytes);
    }

    mediaStatus(url: string): MediaStatus {
        return this.mediaState().get(url)?.status ?? 'idle';
    }

    mediaObjectUrl(url: string): string | undefined {
        return this.mediaState().get(url)?.objectUrl;
    }

    /** Bound to `appVisibleOnce` on an image/video tile — starts its decrypt the first time it is scrolled into view. */
    onMediaVisible(file: MessageAttachment): void {
        void this.ensureDecrypted(file);
    }

    formatDuration(ms: number | null | undefined): string {
        const totalSeconds = Math.max(0, Math.round((ms ?? 0) / 1000));
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return `${minutes}:${seconds.toString().padStart(2, '0')}`;
    }

    /** A flat waveform when the attachment carries none — still looks like a waveform, not nothing. */
    waveform(file: MessageAttachment): number[] {
        return file.waveform && file.waveform.length > 0 ? file.waveform : new Array(24).fill(0.3);
    }

    barHeight(amplitude: number): number {
        return Math.max(12, Math.min(100, Math.round(amplitude * 100)));
    }

    toggleAudio(file: MessageAttachment): void {
        const audio = this.elementRef.nativeElement.querySelector<HTMLAudioElement>(
            `audio[data-audio-url="${CSS.escape(file.url)}"]`
        );
        if (!audio) {
            return;
        }

        if (this.playingUrl() === file.url) {
            audio.pause();
            this.playingUrl.set(null);
            return;
        }

        void audio.play();
        this.playingUrl.set(file.url);
    }

    onAudioEnded(file: MessageAttachment): void {
        if (this.playingUrl() === file.url) {
            this.playingUrl.set(null);
        }
    }

    /**
     * Fetch, decrypt and stage one attachment's plaintext as a blob url.
     *
     * Idempotent per url: a tile that has already started (or finished) decrypting is left alone,
     * so `appVisibleOnce` firing more than once, or the audio effect re-running on an unrelated
     * signal change, never re-issues the request.
     */
    private async ensureDecrypted(file: MessageAttachment): Promise<void> {
        // A message still being sent (or one that failed) references an object the server has not yet
        // tied to any message, and the server only serves an attachment to a chat member through a
        // message that references it - so the fetch is refused, and that refusal used to be recorded
        // as a decrypt error that outlived the acceptance (same url, same DOM node). Wait instead:
        // nothing is attempted, so nothing can be wrongly reported, and the effect above runs it once
        // the message is accepted.
        if (this.delivery() !== 'sent') {
            this.deferredDecrypts.add(file.url);
            return;
        }
        if (this.mediaState().has(file.url)) {
            return;
        }
        this.mediaState.update((current) => new Map(current).set(file.url, { status: 'decrypting' }));

        try {
            if (!file.decryptionKey) {
                throw new Error('no attachment key');
            }

            const ciphertext = await this.attachmentBatch.fetch(this.message().chatId, file.url);
            const plaintext = await decryptAttachment(new Uint8Array(ciphertext), file.decryptionKey);
            const mime = resolveImageType(file.content_type, file.name, plaintext) ?? undefined;
            const blob = new Blob([plaintext as BufferSource], { type: mime ?? file.content_type });
            const objectUrl = URL.createObjectURL(blob);

            this.mediaState.update((current) => new Map(current).set(file.url, { status: 'ready', objectUrl, mime }));
        } catch {
            this.mediaState.update((current) => new Map(current).set(file.url, { status: 'error' }));
        }
    }

    /** Urls whose decrypt was requested before the server accepted the message. */
    private readonly deferredDecrypts = new Set<string>();

    /** Try again after a decrypt error (a dropped connection reads the same as a bad key until retried). */
    retryMedia(file: MessageAttachment, event?: Event): void {
        event?.stopPropagation();
        this.mediaState.update((current) => {
            const next = new Map(current);
            next.delete(file.url);
            return next;
        });
        void this.ensureDecrypted(file);
    }

    private revokeMediaUrls(): void {
        for (const entry of this.mediaState().values()) {
            if (entry.objectUrl) {
                URL.revokeObjectURL(entry.objectUrl);
            }
        }
    }

    /** Who wrote the quoted message, resolved the same way any other sender is. */
    readonly quotedAuthor = computed(() => {
        const quoted = this.replyTo();
        if (!quoted) {
            return '';
        }
        return this.directory.isMe(quoted.senderId) ? 'You' : this.directory.lookup(quoted.senderId).name;
    });

    togglePicker(event: MouseEvent): void {
        event.stopPropagation();
        this.pickerOpen.update((open) => !open);
    }

    closePicker(): void {
        this.pickerOpen.set(false);
    }

    /** Clicking a pill toggles it: pick it again to remove your own, or add it if it is not yours. */
    onPillClick(emoji: string): void {
        this.reactionToggled.emit(emoji);
    }

    pickReaction(emoji: string): void {
        this.reactionToggled.emit(emoji);
        this.closePicker();
    }
}
