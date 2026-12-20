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
    signal,
    untracked,
    viewChild,
} from '@angular/core';
import { Router } from '@angular/router';
import {
    AlertTriangle,
    Archive,
    ArrowDown,
    ArrowLeft,
    CheckCheck,
    Copy,
    Forward,
    Info,
    Lock,
    LucideAngularModule,
    Pencil,
    Pin,
    PinOff,
    RefreshCw,
    Reply,
    ShieldAlert,
    ShieldOff,
    SkipForward,
    Trash2,
    Users,
    X,
} from 'lucide-angular';

import { Chat } from '../../../core/models/chat.model';
import { LocationPayload, PollPayload } from '../../../core/models/message-payload';
import { AppearanceStore } from '../../../core/services/appearance-store.service';
import { ChatPanelStoreService } from '../../../core/services/chat-panel-store.service';
import {
    ChatStoreService,
    ConversationItem,
    localDayKey,
    MessageReadReceipt,
    PendingMessage,
    PinnedPreview,
    pinnedPreview,
} from '../../../core/services/chat-store.service';
import { DirectoryService } from '../../../core/services/directory.service';
import { contentOf, DecryptedMessage } from '../../../core/services/message.service';
import { SessionService } from '../../../core/services/session.service';
import { VoiceRecorderService } from '../../../core/services/voice-recorder.service';
import { AvatarComponent } from '../../../shared/ui/avatar/avatar.component';
import { BrandMarkComponent } from '../../../shared/ui/brand-mark/brand-mark.component';
import { ContextMenuItem } from '../../../shared/ui/context-menu/context-menu.model';
import { ContextMenuService } from '../../../shared/ui/context-menu/context-menu.service';
import { DismissStackService } from '../../../shared/ui/dismiss/dismiss-layer.service';
import { DismissOnEscapeDirective } from '../../../shared/ui/dismiss/dismiss-on-escape.directive';
import { HelpTipComponent } from '../../../shared/ui/help-tip/help-tip.component';
import { SkeletonComponent } from '../../../shared/ui/skeleton/skeleton.component';
import { SkeletonRegionComponent } from '../../../shared/ui/skeleton/skeleton-region.component';
import { avatarKindFor, dayLabel,DELETED_USER_LABEL } from '../../../shared/utils/display';
import { SettingsService } from '../../settings/settings.service';
import { ChatBackgroundComponent } from '../chat-background/chat-background.component';
import { ComposedMessage, ComposerComponent } from '../composer/composer.component';
import { InfoDialogService } from '../info-dialog/info-dialog.service';
import { MessageBubbleComponent, MessageMenuRequest } from '../message-bubble/message-bubble.component';
import { PollActionsService } from '../poll-card/poll-actions.service';
import { StickerPackViewerService } from '../stickers/sticker-pack-dialog/sticker-pack-viewer';
import { canCopyText, canEditMedia } from './message-capabilities';
import { PinnedThumbComponent } from './pinned-thumb.component';
import { StickToBottom } from './stick-to-bottom';

/**
 * How far the pointer must travel before a press becomes a message sweep rather than a click.
 *
 * Small enough to feel immediate, large enough that an unsteady click is not mistaken for a drag.
 */
const DRAG_SELECT_THRESHOLD_PX = 8;

/** How long a transient notice stays up before it clears itself. */
export const NOTICE_MS = 7000;

/**
 * How much of a message must be on screen before it counts as read. A row taller than the pane can
 * never show this share of itself, so it counts once it fills this share of the pane instead.
 */
export const READ_VISIBLE_RATIO = 0.6;

/**
 * Whether a message row counts as seen: `READ_VISIBLE_RATIO` of it inside the pane, or - for a row
 * taller than the pane can show that share of - that share of the pane filled by it.
 */
function rowOnScreen(row: HTMLElement, pane: DOMRect): boolean {
    const rect = row.getBoundingClientRect();
    if (rect.height <= 0 || pane.height <= 0) {
        return false;
    }
    const shown = Math.min(rect.bottom, pane.bottom) - Math.max(rect.top, pane.top);
    return shown > 0 && (shown >= rect.height * READ_VISIBLE_RATIO || shown >= pane.height * READ_VISIBLE_RATIO);
}

/** Gap left above the unread divider when a chat opens on it. */
const UNREAD_TOP_GAP_PX = 8;

/** Further from the bottom than this, the "to latest" button appears. */
const TO_LATEST_THRESHOLD_PX = 240;

/** The floating date chip fades out this long after scrolling stops. */
export const DAY_CHIP_HIDE_MS = 1500;

/** A detached window starts fetching newer messages this close to its bottom. */
const NEWER_PREFETCH_PX = 400;

/** Small breathing space left above a day boundary when jumping to it. */
const DAY_JUMP_GAP_PX = 4;

@Component({
    selector: 'app-chat-view',
    imports: [HelpTipComponent, SkeletonComponent, SkeletonRegionComponent, NgTemplateOutlet, 
        DismissOnEscapeDirective,
        LucideAngularModule,
        AvatarComponent,
        BrandMarkComponent,
        MessageBubbleComponent,
        ComposerComponent,
        ChatBackgroundComponent,
        PinnedThumbComponent,
    ],
    templateUrl: './chat-view.component.html',
    styleUrl: './chat-view.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChatViewComponent {
    /** Placeholder bubbles for the history skeleton: varied widths, alternating sides, no text. */
    protected readonly historyBubbles: readonly { end: boolean; width: string; height: string }[] = [
        { end: false, width: '55%', height: '2.75rem' },
        { end: true, width: '38%', height: '2.25rem' },
        { end: false, width: '68%', height: '4rem' },
        { end: true, width: '48%', height: '2.75rem' },
        { end: false, width: '30%', height: '2.25rem' },
        { end: true, width: '60%', height: '3.5rem' },
    ];
    /**
     * How many placeholder bubbles fill the message area while the first page loads, measured from
     * the pane's height so a tall monitor and a phone are both covered from the bottom up.
     */
    protected readonly skeletonCount = signal(this.historyBubbles.length);

    /** The first `count` placeholders, repeating the pattern when more are wanted than it holds. */
    protected bubblesFor(count: number | null | undefined): readonly { end: boolean; width: string; height: string }[] {
        const total = count ?? this.historyBubbles.length;
        return Array.from({ length: total }, (_, i) => this.historyBubbles[i % this.historyBubbles.length]);
    }

    private readonly store = inject(ChatStoreService);
    private readonly directory = inject(DirectoryService);
    private readonly contextMenu = inject(ContextMenuService);
    protected readonly stickerViewer = inject(StickerPackViewerService);
    private readonly session = inject(SessionService);
    private readonly router = inject(Router);
    private readonly panel = inject(ChatPanelStoreService);
    private readonly infoDialog = inject(InfoDialogService);
    private readonly settings = inject(SettingsService);
    private readonly pollActions = inject(PollActionsService);
    // Root-scoped, like the composer's own instance — injected here too so edit-start can refuse
    // to fire while a voice note is in flight, rather than threading a new output through the
    // composer just to observe its recording state.
    private readonly voiceRecorder = inject(VoiceRecorderService);

    /** Bound from the `:chatId` route parameter. */
    readonly chatId = input<string | undefined>(undefined);

    readonly chat = this.store.activeChat;
    readonly conversation = this.store.conversation;
    readonly loading = this.store.messagesLoading;
    /** A jump to a message outside the loaded history is fetching it. */
    readonly jumpLoading = this.store.jumpLoading;
    /** Showing a window around a jumped-to message rather than the newest messages. */
    readonly detached = this.store.detachedFromLatest;
    /** A detached window is fetching the next page of newer messages. */
    readonly newerLoading = this.store.newerLoading;
    /** Messages from others not yet seen; everything above the newest one on screen is read. */
    readonly unreadBelow = computed(() => this.chat()?.unread_count ?? 0);
    /** The reader has scrolled away from the newest message. */
    readonly awayFromLatest = signal(false);

    /** Day of the message at the top of the pane, for the floating chip; null until one is known. */
    readonly dayChipLabel = signal<string | null>(null);
    /** The chip shows only while the list is moving. */
    readonly dayChipVisible = signal(false);
    /** Local day (YYYY-MM-DD) the chip currently names; what its click scrolls to. */
    private dayChipDay: string | null = null;
    private dayChipTimer: ReturnType<typeof setTimeout> | null = null;
    private dayChipFrame = 0;
    private readonly destroyRef = inject(DestroyRef);

    /** Send time by row id, for resolving the top row's day without touching the message objects. */
    private readonly rowTimes = computed(() => {
        const times = new Map<string, string>();
        for (const item of this.conversation()) {
            if (item.kind === 'message' || item.kind === 'pending') {
                const message = this.bubbleMessage(item);
                times.set(message.id, message.createdAt);
            }
        }
        return times;
    });
    /** The round "to latest" button: away from the bottom, or on a window that does not reach it. */
    readonly showToLatest = computed(() => !this.jumpLoading() && (this.detached() || this.awayFromLatest()));
    readonly hasMoreHistory = this.store.hasMoreHistory;
    readonly isRekeying = this.store.isRekeying;
    readonly canSend = this.store.canSend;
    /** Transient failures from the store (reaction limit, refused forward/edit/delete...). */
    readonly realtimeError = this.store.realtimeError;

    /** Seconds left of a rate-limited failed send's wait; re-evaluated each tick of the store clock. */
    secondsUntilRetry(item: PendingMessage): number {
        return this.store.secondsUntilRetry(item);
    }
    readonly memberVerificationError = this.store.memberVerificationError;
    readonly memberVerificationCode = this.store.memberVerificationCode;
    /**
     * Verified members whose key changed. Blocks sending like the roster alarm, but is its own
     * state: the roster is consistent, it just is not the person the user compared numbers with.
     * Resolved only from the safety-number screen, so the banner is not dismissible — hiding it
     * would leave a disabled composer with no way out.
     */
    readonly keyChangedPeers = this.store.keyChangedPeers;
    /** The change is in our own device list; the banner then must not blame the peers. */
    readonly ownDevicesChanged = this.store.ownDevicesChanged;
    /** A device was added to our account since unlock (non-blocking notice, linking to Devices). */
    readonly ownDevicesAdded = this.store.ownDevicesAdded;
    readonly keyChangedMembers = computed(() =>
        this.keyChangedPeers().map((userId) => ({ userId, name: this.directory.lookup(userId).name }))
    );
    readonly encryptionUnavailable = this.store.encryptionUnavailable;
    readonly sendBlockedReason = this.store.sendBlockedReason;
    readonly peerDeleted = this.store.peerDeleted;
    /**
     * We hold no keys for this encrypted chat, which is the only time "Refresh keys" can help. An
     * empty new chat has its keys already; offering the button there suggests something is broken.
     */
    readonly keysMissing = computed(
        () => this.chat()?.chat_type !== 'channel' && this.store.chatKeys() === null && !this.encryptionUnavailable()
    );
    readonly pinnedMessages = this.store.pinnedMessages;
    readonly canPinMessages = this.store.canPinMessages;

    readonly bannerDismissed = signal(false);
    /** The pinned-messages bar is dismissible per chat visit, not permanently. */
    readonly pinnedBannerDismissed = signal(false);
    readonly pinnedPanelOpen = signal(false);
    readonly replyingTo = signal<DecryptedMessage | null>(null);
    readonly editing = signal<DecryptedMessage | null>(null);

    readonly isSelecting = this.store.isSelecting;
    readonly selectedIds = this.store.selectedIds;
    readonly selectionCount = this.store.selectionCount;
    readonly forwardableCount = this.store.forwardableCount;
    readonly deletableCount = this.store.deletableCount;

    /** Open only while choosing where to forward to. */
    readonly forwardPickerOpen = signal(false);

    /**
     * Every conversation, including this one.
     *
     * Forwarding back into the same chat is a normal thing to want — quoting something from further
     * up so it lands at the bottom. The current chat is marked rather than removed.
     */
    readonly forwardTargets = computed(() => {
        const current = this.chatId();
        // A read-only chat (deleted peer) is not a target: the server would refuse every copy.
        return [...this.store.chats()]
            .filter((chat) => !(chat.chat_type === 'private' && chat.peer_is_deleted))
            .sort((a, b) => Number(b.id === current) - Number(a.id === current));
    });

    isCurrentChat(chat: Chat): boolean {
        return chat.id === this.chatId();
    }

    readonly avatarKindFor = avatarKindFor;
    readonly isChannel = computed(() => this.chat()?.chat_type === 'channel');
    readonly isGroupLike = computed(() => this.chat()?.chat_type !== 'private');

    readonly title = computed(() => {
        const chat = this.chat();
        if (!chat) {
            return '';
        }
        if (chat.chat_type === 'private' && chat.peer_is_deleted) {
            return DELETED_USER_LABEL;
        }
        return chat.title ?? (chat.chat_type === 'channel' ? 'Channel' : 'Untitled chat');
    });

    readonly subtitle = computed(() => {
        const chat = this.chat();
        if (!chat) {
            return '';
        }

        const typing = this.store.typingUserIds();
        if (typing.length === 1) {
            return `${this.directory.lookup(typing[0]).name} is typing…`;
        }
        if (typing.length > 1) {
            return `${typing.length} people are typing…`;
        }

        if (chat.chat_type === 'private' && chat.peer_is_deleted) {
            return 'Account deleted · read-only';
        }

        if (chat.chat_type === 'private') {
            const peer = chat.participants.find((p) => p.user_id !== this.session.user()?.id);
            return peer && this.store.onlineUserIds().includes(peer.user_id) ? 'Online' : 'Last seen recently';
        }

        const count = chat.participants.length;
        if (chat.chat_type === 'channel') {
            return count ? `${count} subscribers` : 'Channel';
        }
        return count ? `${count} members` : 'Group';
    });

    /** Channels are never end-to-end encrypted, so nothing about them may imply confidentiality. */
    readonly showChannelNotice = this.isChannel;

    private readonly appearance = inject(AppearanceStore);
    /** The picture behind the messages, only while the image background is the selected kind. */
    readonly backgroundImage = computed(() => {
        const background = this.appearance.value().background;
        return background.kind === 'image' ? (background.image ?? null) : null;
    });
    readonly backgroundVersion = computed(() => this.appearance.value().background_image_version);

    private readonly scroller = viewChild<ElementRef<HTMLElement>>('scroller');
    private readonly dismissStack = inject(DismissStackService);
    private readonly composerEl = viewChild(ComposerComponent, { read: ElementRef });
    /**
     * The composer's last measured height. The selection bar takes its place and is given the same
     * height, so entering or leaving selection mode does not resize the message list above it.
     */
    readonly composerHeight = signal(0);
    /** Keeps the pane on the newest message while the reader has not scrolled up, through late content growth. */
    private stick: StickToBottom | null = null;
    /** Set once the opening scroll has landed - on the newest message, or on the unread divider. */
    private openingLanded = false;
    /** Ids of the message rows currently on screen (`READ_VISIBLE_RATIO`), for progressive read. */
    private readonly visibleIds = new Set<string>();
    /**
     * Bumped on every chat switch. The landing callbacks run two frames later and check it, so a
     * scroll scheduled for one chat can never land, or mark anything read, in the next one.
     */
    private openToken = 0;
    /** Rows on screen when `loadNewer` was last asked for without a scroll, to avoid retrying a failure in a loop. */
    private newerAttemptRows = -1;

    readonly arrowLeftIcon = ArrowLeft;
    readonly infoIcon = Info;
    readonly archiveIcon = Archive;
    readonly arrowDownIcon = ArrowDown;
    /** True only while the panel is showing chat info, which is what the header button controls. */
    readonly profileOpen = computed(() => this.panel.open() && this.panel.view() === 'profile');
    readonly shieldAlertIcon = ShieldAlert;
    readonly shieldOffIcon = ShieldOff;
    readonly skipForwardIcon = SkipForward;
    readonly refreshIcon = RefreshCw;
    readonly alertIcon = AlertTriangle;
    readonly usersIcon = Users;
    readonly closeIcon = X;
    readonly replyIcon = Reply;
    readonly editIcon = Pencil;
    readonly forwardIcon = Forward;
    readonly trashIcon = Trash2;
    readonly pinOffIcon = PinOff;

    quotedName(message: DecryptedMessage): string {
        return this.directory.isMe(message.senderId) ? 'yourself' : this.directory.lookup(message.senderId).name;
    }

    constructor() {
        this.destroyRef.onDestroy(() => {
            this.clearDayChipTimer();
            cancelAnimationFrame(this.dayChipFrame);
        });

        // A notice nobody dismisses clears itself; a new one restarts the clock.
        effect((onCleanup) => {
            if (!this.realtimeError()) {
                return;
            }
            const timer = setTimeout(() => this.dismissNotice(), NOTICE_MS);
            onCleanup(() => clearTimeout(timer));
        });

        // Escape leaves selection mode (and, being a later layer, a forward picker above it closes first).
        effect((onCleanup) => {
            if (this.isSelecting()) {
                onCleanup(this.dismissStack.push({ close: () => this.cancelSelection() }));
            }
        });

        effect((onCleanup) => {
            const element = this.composerEl()?.nativeElement as HTMLElement | undefined;
            if (!element || typeof ResizeObserver === 'undefined') {
                return;
            }
            const observer = new ResizeObserver(() => this.composerHeight.set(element.offsetHeight));
            observer.observe(element);
            this.composerHeight.set(element.offsetHeight);
            onCleanup(() => observer.disconnect());
        });

        effect(() => {
            const id = this.chatId() ?? null;
            this.store.activeChatId.set(id);
            this.bannerDismissed.set(false);
            this.pinnedBannerDismissed.set(false);
            this.pinnedPanelOpen.set(false);
            this.stick?.reset();
            this.openToken += 1;
            this.openingLanded = false;
            this.visibleIds.clear();
            this.newerAttemptRows = -1;
            this.awayFromLatest.set(false);
        });

        // A forward page that settled with the pane still near the window's bottom (it was short, or
        // the reader never scrolled) must not leave paging stalled until the next scroll.
        effect(() => {
            if (this.newerLoading() || !this.detached()) {
                return;
            }
            untracked(() => requestAnimationFrame(() => this.maybeLoadNewer(false)));
        });

        // Size the opening skeleton to the pane: enough placeholders to cover it, so the shapes sit
        // where the messages will and nothing jumps when they arrive.
        effect(() => {
            const element = this.scroller()?.nativeElement;
            if (!element || !this.loading()) {
                return;
            }
            untracked(() => {
                const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
                const average =
                    this.historyBubbles.reduce((sum, bubble) => sum + parseFloat(bubble.height), 0) /
                    this.historyBubbles.length;
                // + 0.75rem gap per row, +1 so the top edge is never left bare.
                const rows = Math.ceil(element.clientHeight / ((average + 0.75) * rem)) + 1;
                this.skeletonCount.set(Math.max(this.historyBubbles.length, rows));
            });
        });

        // Attach once the scroll pane exists (it sits inside an @if on the loaded chat).
        effect((onCleanup) => {
            const element = this.scroller()?.nativeElement;
            if (!element) {
                return;
            }
            const stick = new StickToBottom(element);
            stick.attach();
            this.stick = stick;
            onCleanup(() => {
                stick.detach();
                this.stick = null;
            });
        });

        // Progressive read: a message counts as read once it has actually been on screen, while the
        // tab is visible and focused - never because the chat was opened. Rows are (re)observed as
        // they are rendered; a refocused tab re-reports what was on screen while it was away.
        effect((onCleanup) => {
            const element = this.scroller()?.nativeElement;
            if (!element || typeof IntersectionObserver === 'undefined') {
                return;
            }
            const observer = new IntersectionObserver((entries) => this.onRowsIntersect(entries), {
                root: element,
                threshold: [0, READ_VISIBLE_RATIO, 1],
            });
            const observed = new WeakSet<Element>();
            const observeRows = (records: readonly MutationRecord[] = []) => {
                // Rows leaving (a chat switch, a deletion, a reload) are let go of, so the observer
                // does not hold every bubble ever shown and a gone row is never reported as seen.
                for (const record of records) {
                    for (const node of Array.from(record.removedNodes)) {
                        if (node instanceof HTMLElement && node.id.startsWith('msg-')) {
                            observer.unobserve(node);
                            observed.delete(node);
                            this.visibleIds.delete(node.id.slice('msg-'.length));
                        }
                    }
                }
                for (const row of Array.from(element.querySelectorAll('app-message-bubble[id^="msg-"]'))) {
                    if (!observed.has(row)) {
                        observed.add(row);
                        observer.observe(row);
                    }
                }
            };
            const rows = typeof MutationObserver !== 'undefined' ? new MutationObserver(observeRows) : null;
            rows?.observe(element, { childList: true });
            observeRows();
            const refocus = () => this.flushRead();
            window.addEventListener('focus', refocus);
            document.addEventListener('visibilitychange', refocus);
            onCleanup(() => {
                observer.disconnect();
                rows?.disconnect();
                window.removeEventListener('focus', refocus);
                document.removeEventListener('visibilitychange', refocus);
                this.visibleIds.clear();
            });
        });

        // Keep the newest message in view - or, on a chat opened with unread messages, put the
        // unread divider at the top once.
        //
        // An effect rather than a lifecycle hook: the scroll pane is inside an @if on the loaded
        // chat, so the checks that run before it exists are useless, and the ones after it appears
        // are not guaranteed to coincide with the history arriving. This fires on the signal itself.
        effect(() => {
            const items = this.conversation();
            const rows = items.length;
            const newest = items.at(-1);
            // Only a row that arrived live glides; history, a page of older messages and a
            // reconnect re-fetch land with the instant snap they always had.
            const arrivedLive = newest !== undefined && 'live' in newest && newest.live;

            untracked(() => {
                if (rows === 0) {
                    return;
                }
                if (
                    !this.openingLanded &&
                    this.store.openAtUnread() &&
                    items.some((item) => item.kind === 'unread-divider')
                ) {
                    // Unpinned before the rows render, so following the newest message never
                    // carries the reader past what they have not read.
                    this.stick?.unpin();
                    this.scrollToUnreadAfterRender();
                    return;
                }
                if (this.stick?.isPinned ?? true) {
                    this.scrollToBottomAfterRender(arrivedLive && this.openingLanded);
                }
            });
        });
    }

    /**
     * Land a freshly opened chat on its unread divider: near the top of the pane, with the first
     * unread message below it in view. Instant rather than animated - gliding through the history
     * to get there would only show the reader what they already read - and so the same under
     * `prefers-reduced-motion`.
     */
    private scrollToUnreadAfterRender(): void {
        const token = this.openToken;
        requestAnimationFrame(() =>
            requestAnimationFrame(() => {
                const element = this.scroller()?.nativeElement;
                const divider = element?.querySelector<HTMLElement>('.unread-divider');
                if (!element || token !== this.openToken) {
                    return;
                }
                // Again here: on a first open the follow-the-bottom helper is created after the
                // effect that scheduled this, pinned, and would drag the pane down as content settles.
                this.stick?.unpin();
                if (divider) {
                    const offset = divider.getBoundingClientRect().top - element.getBoundingClientRect().top;
                    element.scrollTop = Math.max(0, element.scrollTop + offset - UNREAD_TOP_GAP_PX);
                }
                this.openingLanded = true;
                // Few unread may leave the pane at the bottom anyway: follow new arrivals then.
                if (!this.detached()) {
                    this.stick?.onScroll();
                }
                this.updateAwayFromLatest(element);
                // What the observer recorded so far describes where the pane was before this scroll -
                // at the bottom, if the follow-the-newest helper snapped it there first. Marking from
                // that would read the whole backlog the reader is about to start on.
                this.remeasureVisible(element);
                this.flushRead();
                this.maybeLoadNewer(false);
            })
        );
    }

    /**
     * Scroll once the browser has laid the new rows out.
     *
     * Two frames, not one: the first runs before layout has been recalculated for the rows just
     * rendered, so `scrollHeight` is still the old value and scrolling to it lands short.
     */
    private scrollToBottomAfterRender(smooth = false): void {
        const token = this.openToken;
        requestAnimationFrame(() =>
            requestAnimationFrame(() => {
                const element = this.scroller()?.nativeElement;
                if (!element || token !== this.openToken) {
                    return;
                }

                if (smooth) {
                    this.stick?.scrollToBottomSmooth();
                } else {
                    this.stick?.scrollToBottomNow();
                }
                this.openingLanded = true;
                this.awayFromLatest.set(false);
                this.remeasureVisible(element);
                this.flushRead();
            })
        );
    }

    /**
     * Record which message rows are on screen, then report the newest one seen.
     *
     * The entries only say *which* rows to look at. Whether each is on screen is measured now:
     * entries are computed a frame earlier and delivered later, so one taken before a programmatic
     * scroll can arrive after it and describe a position the pane has already left.
     */
    private onRowsIntersect(entries: readonly IntersectionObserverEntry[]): void {
        const element = this.scroller()?.nativeElement;
        if (!element) {
            return;
        }
        const pane = element.getBoundingClientRect();
        for (const entry of entries) {
            const row = entry.target as HTMLElement;
            const id = row.id.slice('msg-'.length);
            if (row.isConnected && rowOnScreen(row, pane)) {
                this.visibleIds.add(id);
            } else {
                this.visibleIds.delete(id);
            }
        }
        this.flushRead();
    }

    /** Rebuild the on-screen set from the layout as it is right now. */
    private remeasureVisible(element: HTMLElement): void {
        const pane = element.getBoundingClientRect();
        this.visibleIds.clear();
        for (const row of Array.from(element.querySelectorAll<HTMLElement>('app-message-bubble[id^="msg-"]'))) {
            if (rowOnScreen(row, pane)) {
                this.visibleIds.add(row.id.slice('msg-'.length));
            }
        }
    }

    /**
     * Page forward when a detached window's bottom is near. `force` is a real scroll; otherwise (after
     * landing, after a page settles) it only asks again when the last attempt changed the list, so a
     * failing request is not retried in a loop.
     */
    private maybeLoadNewer(force: boolean): void {
        const element = this.scroller()?.nativeElement;
        if (!element || !this.openingLanded || !this.detached() || this.newerLoading()) {
            return;
        }
        const rows = this.conversation().length;
        if (!force && rows === this.newerAttemptRows) {
            return;
        }
        const fromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
        if (fromBottom < NEWER_PREFETCH_PX) {
            this.newerAttemptRows = rows;
            void this.store.loadNewer();
        }
    }

    /**
     * Mark read up to the newest message on screen.
     *
     * Not before the opening scroll lands (the pane briefly sits at the top of the history, over
     * messages nobody looked at), not in a hidden or unfocused tab, and never an unsent row. The
     * store moves the mark forward only and debounces what it sends.
     */
    flushRead(): void {
        if (!this.openingLanded || !this.readingActive()) {
            return;
        }
        let newest: string | null = null;
        for (const id of this.visibleIds) {
            if (!id.startsWith('local-') && (newest === null || id > newest)) {
                newest = id;
            }
        }
        if (newest !== null) {
            this.store.markReadUpTo(newest);
        }
    }

    /** Someone is actually looking: the tab is visible and the window has focus. */
    protected readingActive(): boolean {
        return document.visibilityState === 'visible' && document.hasFocus();
    }

    private clearDayChipTimer(): void {
        if (this.dayChipTimer !== null) {
            clearTimeout(this.dayChipTimer);
            this.dayChipTimer = null;
        }
    }

    /** At most one measurement per frame, however fast the scroll events arrive. */
    private scheduleDayChip(element: HTMLElement): void {
        if (this.dayChipFrame) {
            return;
        }
        this.dayChipFrame = requestAnimationFrame(() => {
            this.dayChipFrame = 0;
            this.updateDayChip(element);
        });
    }

    /**
     * Label the chip with the day of the first row still showing at the top of the pane. Rows are in
     * time order in the DOM, so a binary search finds it in O(log n) measurements. Hidden at the very
     * bottom, where the newest messages are plainly "now" and the chip would only cover them.
     */
    private updateDayChip(element: HTMLElement): void {
        this.clearDayChipTimer();
        const fromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
        const rows = element.querySelectorAll<HTMLElement>('[id^="msg-"]');
        if (rows.length === 0 || fromBottom < 8) {
            this.dayChipVisible.set(false);
            return;
        }

        const top = element.getBoundingClientRect().top;
        let low = 0;
        let high = rows.length - 1;
        while (low < high) {
            const mid = (low + high) >> 1;
            if (rows[mid].getBoundingClientRect().bottom > top) {
                high = mid;
            } else {
                low = mid + 1;
            }
        }

        const iso = this.rowTimes().get(rows[low].id.slice('msg-'.length));
        const label = iso ? dayLabel(iso) : '';
        if (!label) {
            this.dayChipVisible.set(false);
            return;
        }
        this.dayChipLabel.set(label);
        this.dayChipDay = localDayKey(iso!);
        this.dayChipVisible.set(true);
        this.armDayChipHide();
    }

    private armDayChipHide(): void {
        this.clearDayChipTimer();
        this.dayChipTimer = setTimeout(() => {
            this.dayChipTimer = null;
            this.dayChipVisible.set(false);
        }, DAY_CHIP_HIDE_MS);
    }

    /** Keeps the floating chip up while it is hovered or focused, so it can actually be clicked. */
    holdDayChip(hold: boolean): void {
        if (!this.dayChipVisible()) {
            return;
        }
        if (hold) {
            this.clearDayChipTimer();
        } else {
            this.armDayChipHide();
        }
    }

    /**
     * The floating chip's click: scroll to the first loaded message of the day it names. The day's
     * boundary row is the first loaded row of that day, so if the real start is above the loaded window
     * this lands on the topmost loaded one; nothing is fetched.
     */
    jumpToChipDay(): void {
        const day = this.dayChipDay;
        const scroller = this.scroller()?.nativeElement;
        if (!day || !scroller) {
            return;
        }
        const target = scroller.querySelector<HTMLElement>(`.day-row[data-day="${day}"]`);
        if (target) {
            this.scrollRowToTop(scroller, target);
        }
    }

    /**
     * Scrolls only the message pane so a row sits at its top. `scrollIntoView` would also scroll every
     * scrollable ancestor, which can shift the whole page on a small screen.
     */
    private scrollRowToTop(scroller: HTMLElement, row: HTMLElement): void {
        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const offset = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        scroller.scrollTo({
            top: Math.max(0, scroller.scrollTop + offset - DAY_JUMP_GAP_PX),
            behavior: reduced ? 'auto' : 'smooth',
        });
    }

    private updateAwayFromLatest(element: HTMLElement): void {
        const fromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
        this.awayFromLatest.set(fromBottom > TO_LATEST_THRESHOLD_PX);
    }

    /**
     * The round button: to the newest message. From a detached window that means loading the newest
     * page (`returnToLatest`); otherwise a glide to the bottom (instant under reduced motion). Either
     * way the view follows new arrivals again, and what scrolls past on the way is marked read.
     */
    async scrollToLatest(): Promise<void> {
        this.awayFromLatest.set(false);
        this.stick?.reset();
        if (this.detached()) {
            await this.store.returnToLatest();
            return;
        }
        this.stick?.scrollToBottomSmooth();
    }

    /**
     * A stable identity per row.
     *
     * Index tracking would recycle a bubble onto a different message whenever older history is
     * prepended, which matters now that a bubble carries its own state — its `no_key` grace timer
     * would end up attached to the wrong message.
     */
    /**
     * Present an unsent message in the same shape a delivered one has.
     *
     * We wrote it, so its content is known and its authorship is not in question — status `ok` and
     * `senderVerified` are statements of fact here, not claims about a signature we checked.
     */
    pendingAsMessage(pending: PendingMessage): DecryptedMessage {
        return {
            id: pending.localId,
            chatId: this.chat()?.id ?? '',
            senderId: this.session.user()?.id ?? '',
            createdAt: pending.createdAt,
            text: pending.content ? null : pending.text,
            status: 'ok',
            isEdited: false,
            replyToId: pending.replyTo ?? null,
            forwardedFrom: null,
            // Carried from the start: without them a sticker or file being sent had neither text nor
            // attachment, and the bubble fell back to its empty-post placeholder until acceptance.
            attachments: pending.attachments ?? [],
            senderVerified: true,
            reactions: [],
            isPinned: false,
            // A poll or location being sent renders through the same bubble as a delivered one.
            content: pending.content,
        };
    }

    /** What the bubble shows for a row: the delivered message, or the unsent one in the same shape. */
    bubbleMessage(item: ConversationItem): DecryptedMessage {
        return item.kind === 'pending'
            ? this.pendingAsMessage(item.pending)
            : (item as { message: DecryptedMessage }).message;
    }

    /** Own messages enter from the right, everyone else's from the left. */
    isOwnRow(item: ConversationItem): boolean {
        return item.kind === 'pending' || this.directory.isMe(this.bubbleMessage(item).senderId);
    }

    /** A sticker pops rather than slides; it has no bubble to carry the slide. */
    isStickerRow(item: ConversationItem): boolean {
        const attachments = this.bubbleMessage(item).attachments;
        return attachments.length > 0 && attachments.every((file) => file.kind === 'sticker');
    }

    /**
     * Scrolls the pane so the clicked day boundary is at its top: the first message of that day sits
     * right below it. The boundary is only rendered for loaded rows, so this never pages history.
     */
    jumpToDay(event: Event): void {
        const row = (event.currentTarget as HTMLElement).closest<HTMLElement>('.day-row');
        const scroller = this.scroller()?.nativeElement;
        if (row && scroller) {
            this.scrollRowToTop(scroller, row);
        }
    }

    /** The label of an in-flow day boundary: Today, Yesterday or a date. */
    dayRowLabel(iso: string): string {
        return dayLabel(iso);
    }

    itemKey(item: ConversationItem, index: number): string {
        switch (item.kind) {
            // One namespace for both: the store hands a delivered message the key of the pending row
            // it replaced, so acceptance keeps the same DOM node rather than destroying one bubble
            // and creating another (which replayed the enter animation and flickered).
            case 'message':
            case 'pending':
                return `m:${item.key}`;
            case 'day':
                return `day:${item.day}`;
            default:
                return `${item.kind}:${index}`;
        }
    }

    /** Loading older pages must not yank the view; only stay pinned if the user already is. */
    onScroll(): void {
        const element = this.scroller()?.nativeElement;

        // Until the opening scroll has landed we are sitting at the top by accident, not by
        // intention. Reading that as "the user scrolled up" would unpin the view and start paging
        // in older history, which is how a freshly opened chat ends up stuck at its beginning.
        if (!element || !this.openingLanded) {
            return;
        }

        // A detached window's bottom is not the newest message. Pinning there would chase each
        // forward page to its end and carry the reader past everything in it, unread.
        if (this.detached()) {
            this.stick?.unpin();
        } else {
            this.stick?.onScroll();
        }
        this.updateAwayFromLatest(element);
        this.scheduleDayChip(element);

        this.maybeLoadNewer(true);

        if (element.scrollTop < 120 && this.hasMoreHistory() && !this.loading()) {
            const before = element.scrollHeight;
            void this.store.loadOlder().then(() => {
                const after = this.scroller()?.nativeElement;
                if (after) {
                    after.scrollTop += after.scrollHeight - before;
                }
            });
        }
    }

    /** How many other participants have read up to this message. Only meaningful on our own sends. */
    readReceipt(message: DecryptedMessage): MessageReadReceipt | null {
        return this.store.readReceipt(message);
    }

    /** The message a reply quotes, if it is among the ones we have loaded and opened. */
    quotedFor(message: DecryptedMessage): DecryptedMessage | null {
        if (!message.replyToId) {
            return null;
        }
        return (
            this.conversation()
                .filter((item) => item.kind === 'message')
                .map((item) => (item as { message: DecryptedMessage }).message)
                .find((candidate) => candidate.id === message.replyToId) ?? null
        );
    }

    /**
     * Build the menu for one message.
     *
     * Composed from what is actually possible rather than shown-then-disabled: copy needs plaintext,
     * editing needs a message we wrote and could open, deleting needs to be ours. An item that would
     * be rejected is worse than an absent one.
     */
    openMessageMenu(request: MessageMenuRequest): void {
        const items = [...(request.extra ?? []), ...this.buildMessageMenu(request.message)];
        this.contextMenu.open(
            items,
            { x: request.x, y: request.y },
            { source: request.source, trigger: request.trigger }
        );
    }

    /**
     * The entries for one message — the single builder behind the right-click menu, the overflow
     * button and the Menu key, so the three can never drift apart.
     */
    buildMessageMenu(message: DecryptedMessage): ContextMenuItem[] {
        const items: ContextMenuItem[] = [{ icon: Reply, label: 'Reply', action: () => this.startReply(message) }];

        if (canCopyText(message)) {
            items.push({ icon: Copy, label: 'Copy text', action: () => void this.copyText(message) });
        }

        // Only plain text can be re-sealed by the composer; a poll or location is not editable.
        if (this.canEditMessage(message)) {
            items.push({ icon: Pencil, label: 'Edit', action: () => this.startEdit(message) });
        }

        // Absent, not inert, for everyone but the author, for a closed poll and for an unsent one.
        if (this.pollActions.canClose(message)) {
            items.push({ icon: Lock, label: 'Close poll', action: () => void this.pollActions.close(message) });
        }

        items.push({ icon: CheckCheck, label: 'Select', action: () => this.store.toggleSelected(message.id) });

        // Server-enforced role gate — this is UX only, so a member simply does not see the option
        // rather than seeing it fail.
        if (this.canPinMessages()) {
            items.push(
                message.isPinned
                    ? { icon: PinOff, label: 'Unpin', action: () => void this.store.unpinMessage(message.id) }
                    : { icon: Pin, label: 'Pin', action: () => void this.store.pinMessage(message.id) }
            );
        }

        if (this.canDelete(message.senderId)) {
            items.push({
                icon: Trash2,
                label: 'Delete',
                danger: true,
                action: () => void this.deleteMessage(message.id),
            });
        }

        return items;
    }

    toggleSelected(messageId: string): void {
        this.store.toggleSelected(messageId);
    }

    /**
     * Press and drag across messages to select a range.
     *
     * The threshold is what keeps this from stealing text selection: nothing happens until the
     * pointer has travelled past it *and* reached a different message. Below that it is an ordinary
     * click, and a small drag inside one message still highlights words as usual. Only a deliberate
     * sweep across messages is read as picking them.
     */
    onListPointerDown(event: MouseEvent): void {
        if (event.button !== 0) {
            return;
        }

        const anchor = this.messageIdAt(event.clientX, event.clientY);
        if (!anchor) {
            return;
        }

        const startY = event.clientY;
        const before = new Set(this.store.selectedIds());
        let dragging = false;

        const onMove = (move: MouseEvent) => {
            const over = this.messageIdAt(move.clientX, move.clientY);
            if (!over) {
                return;
            }

            if (!dragging) {
                if (Math.abs(move.clientY - startY) < DRAG_SELECT_THRESHOLD_PX || over === anchor) {
                    return;
                }
                dragging = true;
                // The browser has already begun highlighting text by now; drop it so the sweep does
                // not leave a selection behind the picked messages.
                window.getSelection()?.removeAllRanges();
            }

            move.preventDefault();
            this.selectRange(before, anchor, over);
        };

        const onUp = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
        };

        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    }

    /** Which message the pointer is over, if any. */
    private messageIdAt(x: number, y: number): string | null {
        const element = document.elementFromPoint(x, y)?.closest<HTMLElement>('app-message-bubble');
        return element?.id?.startsWith('msg-') ? element.id.slice(4) : null;
    }

    /**
     * Replace the drag's contribution on every move.
     *
     * Recomputed from the selection as it stood when the drag began, so sweeping back up unselects
     * what overshooting had picked instead of leaving it stuck on.
     */
    private selectRange(before: ReadonlySet<string>, anchorId: string, currentId: string): void {
        const ids = this.conversation()
            .filter((item) => item.kind === 'message')
            .map((item) => (item as { message: DecryptedMessage }).message.id);

        const from = ids.indexOf(anchorId);
        const to = ids.indexOf(currentId);
        if (from < 0 || to < 0) {
            return;
        }

        const span = ids.slice(Math.min(from, to), Math.max(from, to) + 1);
        this.store.selectedIds.set(new Set([...before, ...span]));
    }

    dismissNotice(): void {
        this.store.realtimeError.set(null);
    }

    cancelSelection(): void {
        this.forwardPickerOpen.set(false);
        this.store.clearSelection();
    }

    async deleteSelected(): Promise<void> {
        await this.store.deleteSelected();
    }

    async forwardTo(targetChatId: string): Promise<void> {
        const sent = await this.store.forwardSelected(targetChatId);
        this.forwardPickerOpen.set(false);

        if (sent === 0) {
            this.store.realtimeError.set('Nothing could be forwarded.');
        }
    }

    titleOfChat(chat: Chat): string {
        if (chat.chat_type === 'private' && chat.peer_is_deleted) {
            return DELETED_USER_LABEL;
        }
        return chat.title ?? (chat.chat_type === 'channel' ? 'Channel' : 'Untitled chat');
    }

    private async copyText(message: DecryptedMessage): Promise<void> {
        try {
            await navigator.clipboard.writeText(message.text ?? '');
        } catch {
            this.store.realtimeError.set('Could not copy that message.');
        }
    }

    /**
     * Scroll to a quoted message and flash it.
     *
     * Landing somewhere mid-history without a cue leaves the reader hunting for what moved, so the
     * target is highlighted briefly. Jumping also unpins the view — arriving at an older message and
     * then being dragged back to the newest one would undo the navigation.
     */
    async jumpToMessage(messageId: string): Promise<void> {
        const find = () => this.scroller()?.nativeElement.querySelector<HTMLElement>(`#msg-${CSS.escape(messageId)}`);
        let target = find();
        if (!target) {
            // Outside the loaded history: fetch the window around it. Unpinned first, so landing in
            // the new window is not undone by the follow-the-newest scroll.
            this.stick?.unpin();
            if (!(await this.store.revealMessage(messageId))) {
                return;
            }
            // Two frames: the rows are rendered, then laid out.
            await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
            target = find();
            if (!target) {
                return;
            }
        }

        this.stick?.unpin();
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });

        target.classList.add('is-highlighted');
        setTimeout(() => target.classList.remove('is-highlighted'), 1600);
    }

    startReply(message: DecryptedMessage): void {
        this.editing.set(null);
        this.replyingTo.set(message);
    }

    /** Our own, decrypted, plain-text-or-captioned-media message; never a sticker, voice note, poll or location. */
    private canEditMessage(message: DecryptedMessage): boolean {
        return (
            this.directory.isMe(message.senderId) &&
            message.status === 'ok' &&
            contentOf(message).kind === 'text' &&
            canEditMedia(message)
        );
    }

    /**
     * Load the message back into the composer. Sending replaces it rather than posting anew.
     *
     * Refuses to start while a voice note is mid-recording: the composer's recording row stays up
     * regardless of `editing()`, so without this check a confirmed recording would route into
     * `editMessage` against whatever message this just switched to, silently replacing its text
     * and attachments with the unrelated voice note. Cancelling the recording first is a safer
     * default than quietly discarding the edit request, since the user explicitly asked to edit.
     */
    startEdit(message: DecryptedMessage): void {
        // The menu already hides Edit for these; refuse here too so no other caller can route a sticker into an edit.
        if (!this.canEditMessage(message)) {
            return;
        }
        if (this.voiceRecorder.recordingState() === 'recording') {
            this.voiceRecorder.cancel();
        }
        this.replyingTo.set(null);
        this.editing.set(message);
    }

    cancelCompose(): void {
        this.replyingTo.set(null);
        this.editing.set(null);
    }

    async send(composed: ComposedMessage): Promise<void> {
        this.stick?.reset();

        const editing = this.editing();
        const replyTo = this.replyingTo();

        // An edit is sealed on the sending chain, so whatever blocks sending blocks it too. Checked
        // before the compose state is cleared: the edited text stays in the composer, and the user is
        // told, rather than the edit silently vanishing.
        if (editing && !this.canSend()) {
            this.store.realtimeError.set('Not edited: sending is blocked in this chat.');
            return;
        }
        this.cancelCompose();

        if (editing) {
            try {
                await this.store.editMessage(editing.id, composed.text, composed.attachments);
            } catch (error) {
                if (this.store.notifyRateLimited(error)) {
                    // Back into edit mode with what the user wrote, so nothing is lost.
                    this.editing.set({
                        ...editing,
                        text: composed.text,
                        attachments: composed.attachments ?? editing.attachments,
                    });
                    return;
                }
                this.store.realtimeError.set('Could not edit that message.');
            }
            return;
        }

        await this.store.send(composed.text, replyTo?.id, composed.attachments);
    }

    async sendPoll(poll: PollPayload): Promise<void> {
        this.stick?.reset();
        await this.store.sendPoll(poll);
    }

    async sendLocation(location: LocationPayload): Promise<void> {
        this.stick?.reset();
        await this.store.sendLocation(location);
    }

    onTyping(active: boolean): void {
        this.store.sendTyping(active);
    }

    retry(localId: string): void {
        void this.store.retry(localId);
    }

    discard(localId: string): void {
        this.store.discardPending(localId);
    }

    refreshKeys(): void {
        void this.store.refreshKeys();
    }

    async deleteMessage(messageId: string): Promise<void> {
        await this.store.deleteMessage(messageId);
    }

    canDelete(senderId: string): boolean {
        return this.directory.isMe(senderId);
    }

    react(messageId: string, emoji: string): void {
        // The endpoint itself toggles — the same emoji from the same user removes it — so both
        // "add" and "remove your own" go through this one call.
        void this.store.react(messageId, emoji);
    }

    /** The most recently pinned message, for the collapsed banner. */
    readonly latestPinned = computed(() => this.pinnedMessages().at(-1) ?? null);

    /**
     * What each pin says, from the locally decrypted message. Computed once per list rather than per
     * change detection: the thumbnail reacts to a new preview object, so a fresh one every pass
     * would re-decrypt the picture continually.
     */
    readonly pinnedPreviews = computed(() => {
        const previews = new Map<string, PinnedPreview>();
        for (const message of this.pinnedMessages()) {
            previews.set(message.id, pinnedPreview(message));
        }
        return previews;
    });

    previewOf(id: string): PinnedPreview {
        return this.pinnedPreviews().get(id) ?? { kind: 'unreadable', label: 'Unreadable message', attachment: null };
    }

    dismissPinnedBanner(): void {
        this.pinnedBannerDismissed.set(true);
    }

    openPinnedPanel(): void {
        this.pinnedPanelOpen.set(true);
    }

    closePinnedPanel(): void {
        this.pinnedPanelOpen.set(false);
    }

    jumpToPinned(messageId: string): void {
        this.pinnedPanelOpen.set(false);
        void this.jumpToMessage(messageId);
    }

    async unpinFromPanel(messageId: string): Promise<void> {
        await this.store.unpinMessage(messageId);
    }

    toggleProfile(): void {
        this.panel.toggleProfile();
    }

    /**
     * The chat-info entry points (header identity, member-verification banner) open the side panel
     * on its chat-info view. The `/chats/:id/info` deep link opens the same thing as a dialog.
     */
    openProfile(): void {
        this.panel.showProfile();
    }

    /** Devices live on the Security tab of the settings dialog. */
    reviewDevices(): void {
        this.settings.open('security');
    }

    /** The "Archived" hint's button: the chat goes back into the lists, pin and position intact. */
    unarchive(): void {
        const id = this.chat()?.id;
        if (id) {
            void this.store.setArchived(id, false);
        }
    }

    /** Hide the added-device notice until a device not yet acknowledged turns up. */
    dismissOwnDevicesAdded(): void {
        this.store.dismissOwnDevicesAdded();
    }

    /** A "Re-check" from the key-changed banner is in flight. */
    readonly rechecking = signal(false);

    /** Re-run the open chat's roster check (`ChatStoreService.recheckKeyChange`). */
    async recheckKeys(): Promise<void> {
        this.rechecking.set(true);
        try {
            await this.store.recheckKeyChange();
        } finally {
            this.rechecking.set(false);
        }
    }

    /** The key-changed banner's way out: the existing safety-number screen, on that person. */
    reviewSafetyNumber(userId: string): void {
        const chatId = this.chat()?.id;
        if (chatId) {
            this.infoDialog.openSafety(chatId, userId);
        }
    }

    async backToList(): Promise<void> {
        await this.router.navigate(['/chats']);
    }
}
