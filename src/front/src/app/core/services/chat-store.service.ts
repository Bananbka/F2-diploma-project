import { HttpErrorResponse } from '@angular/common/http';
import { computed, effect, inject, Injectable, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { v4 as uuidv4 } from 'uuid';

import { unreadTotal } from '../../features/chat/chat-views';
import { rosterMatchesCommitment, rosterWithinMembers } from '../../features/chat/roster-commitment';
import { retryAfterSeconds } from '../http/rate-limit';
import { Chat, ParticipantReadState } from '../models/chat.model';
import { ChatKeys, MessageAttachment, MessageResponse } from '../models/crypto.model';
import {
    LocationPayload,
    MessageContent,
    PollPayload,
    summarizeContent,
    TypedContent,
} from '../models/message-payload';
import { ChatApiService } from './chat-api.service';
import { mergeChatDetail } from './chat-merge';
import { mergeVisibleOrder, pinnedIdsInOrder, sameOrder } from './chat-order';
import { CryptoApiService } from './crypto-api.service';
import {
    isAlreadyEnabled,
    isCryptoNotEnabled,
    isEnableForbidden,
    isEncryptionRefused,
    isKeyChanged,
    isMembershipUnconfirmed,
    isRetryLimitExceeded,
    isRosterVerificationFailure,
    RosterFailureCode,
    RosterVerificationError,
} from './crypto-errors';
import { DirectoryService } from './directory.service';
import { KeyChangeStateService } from './key-change-state.service';
import { KeyStoreService } from './key-store.service';
import { GroupMembersSink, MembershipGuardService, relabelledAsChannel } from './membership-guard.service';
import { contentOf, DecryptedMessage, MessageService } from './message.service';
import { PollStoreService } from './poll-store.service';
import { SessionService } from './session.service';
import { ToastService } from './toast.service';
import { TrustStoreService } from './trust-store.service';
import { WebSocketService } from './websocket.service';

/** Bookkeeping for optimistic per-chat mutations that may overlap; see `ChatStoreService.enter`. */
interface FlightState<T> {
    snapshot: T;
    count: number;
    seq: number;
}

const PAGE_SIZE = 50;

/**
 * Unread counts up to this open the newest page, as a chat with nothing unread does: the first unread
 * is almost certainly in it. Above it the chat opens on the window around the read position instead.
 */
const UNREAD_FITS_PAGE = PAGE_SIZE / 2;

/**
 * Extra pages fetched backwards to find the first unread when there is no read position to centre a
 * window on (the user never read anything here). Bounded: past it the divider marks the oldest unread
 * loaded, and scrolling up pages the rest in as usual.
 */
const UNREAD_SEEK_PAGES = 4;

/**
 * The window asked for when paging forwards. There is no `after_id`; `GET .../messages/around/{id}`
 * returns up to `limit // 2` messages newer than its target, so this is a forward page of 50.
 */
const NEWER_WINDOW = 100;

/** A forward refused because a verified member of the target chat has a changed key. */
export const FORWARD_KEY_CHANGED_NOTICE =
    'Not forwarded: the security key of a verified member of that chat changed. Review their safety number first.';

/** A forward refused because the target chat's members could not be confirmed or contradict its pin. */
export const FORWARD_MEMBERSHIP_NOTICE = 'Not forwarded: the members of that chat could not be verified.';

/**
 * A just-created private chat was refused (`adoptCreatedPrivateChat` threw `MembershipMismatchError`):
 * the server's answer is not a private chat with the person the user picked. Shown by every screen
 * that starts a private chat, so the alarm reads the same wherever it is raised.
 */
/**
 * `POST /chats/private` answers 403 `CHAT_NOT_ALLOWED` in both directions when either person has blocked the
 * other, so the wording does not say who did.
 */
export const CHAT_NOT_ALLOWED_NOTICE = 'You cannot start a private chat with this person.';

export const PRIVATE_CHAT_MISMATCH_NOTICE = 'That chat is not with the person you chose, so it was not opened.';

/** The key-changed banner's re-check could not confirm the chat's members (MEMBERSHIP_UNCONFIRMED). */
export const RECHECK_MEMBERSHIP_NOTICE =
    'Could not re-check the keys: the members of this chat could not be confirmed. Try again in a moment.';

/** The key-changed banner's re-check could not publish a key after several tries (RETRY_LIMIT_EXCEEDED). */
export const RECHECK_PUBLISH_NOTICE =
    'Could not re-check the keys: your key could not be shared with this chat after several tries.';

/** Shown in the composer when the other party of a private chat has deleted their account. */
export const PEER_DELETED_NOTICE =
    'The other person deleted their account. This conversation is read-only: you can still read and verify the history, but you cannot send new messages.';

/**
 * Backoff for pulling grants after a `no_key`, in milliseconds.
 *
 * Front-loaded because the common case — a peer who just reloaded and re-published — resolves within
 * a second or two. It then gives up rather than polling forever: a sender who has genuinely not
 * wrapped for this device cannot be made to by asking the server again.
 */
const GRANT_RETRY_DELAYS = [400, 1500, 4000, 10000];

/** A message we are sending. Kept out of the decrypted history until the server accepts it. */
export interface PendingMessage {
    localId: string;
    text: string;
    /** Local send time, so the pending row can show the same stamp the delivered one will. */
    createdAt: string;
    /**
     * Where the row sits in the history: the id of the newest delivered message when the user sent it
     * (`null` in an empty chat). The row is drawn after the last delivered message at or before this,
     * so a later message - ours, once accepted, or anyone's - lands below it rather than above.
     * A position, not a clock reading: the client's and the server's clocks need not agree.
     */
    afterId: string | null;
    /**
     * Monotonic send order within this session, assigned once when the user sends and kept across
     * retries. Orders rows that share a slot and decides which rows were sent after which; two sends
     * in the same millisecond tie on `createdAt`, so the clock cannot be used for either.
     */
    seq: number;
    status: 'sending' | 'failed';
    /** True when the failure survived the automatic EPOCH_STALE re-encrypt-and-retry. */
    rekeyFailure: boolean;
    /**
     * Publishing our sender key kept failing (RETRY_LIMIT_EXCEEDED). Nothing is wrong with the
     * roster - the send just did not go through - so it is a retryable failure with its own wording.
     */
    keyPublishFailure?: boolean;
    /**
     * Refused with KEY_CHANGED: a verified member's key changed and nothing was encrypted to it.
     * Kept as a failed row rather than dropped, so the draft survives while the user reviews the
     * safety number; Retry is refused until the block lifts.
     */
    keyChangedFailure?: boolean;
    /**
     * Refused with MEMBERSHIP_UNCONFIRMED: this client could not establish who the chat's members
     * are, so nothing was distributed. Not an alarm and retryable, but worded for what happened
     * rather than as a generic "Send failed." (docs/ui-states.md).
     */
    membershipFailure?: boolean;
    /**
     * Refused with 429: the server asked us to slow down. The message was never accepted, so the
     * row is a plain retryable failure; this is the wall-clock time (ms) the server said to wait
     * until. Retry stays available before then - the countdown is advice, not a lock.
     */
    rateLimitedUntil?: number;
    /**
     * Idempotency key for this logical message, minted once and kept across every retry — the
     * automatic EPOCH_STALE one and the user-pressed "Retry" alike.
     */
    clientMessageId: string;
    /** Kept so a manual retry re-sends the same message, not a stripped-down copy of it. */
    replyTo?: string;
    attachments?: MessageAttachment[];
    /** A poll or location being sent. Present instead of `text`. */
    content?: TypedContent;
}

/** Authors of `messages`, plus whoever a forward names as its origin, for one batch name lookup. */
export function authorIdsOf(messages: readonly DecryptedMessage[]): string[] {
    return messages.flatMap((m) => (m.forwardedFrom ? [m.senderId, m.forwardedFrom.user_id] : [m.senderId]));
}

/** History order: ObjectIds sort chronologically, the same key the server pages on. */
function byId(a: { id: string }, b: { id: string }): number {
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The later of two read positions, either of which may be absent. */
function laterId(a: string | null, b: string | null): string | null {
    if (a === null) {
        return b;
    }
    return b !== null && b > a ? b : a;
}

/**
 * Where the unread messages start in `loaded` (ascending), or null when nothing in it is unread.
 *
 * With a read position inside the loaded range the answer is exact: the first message from someone
 * else above it, which is what the server's unread count counts. Without one (never read, or the
 * position is older than what is loaded) it counts back `unread` messages from others instead - or,
 * when no count is known but the position is older than everything loaded, every message from
 * others in it is unread.
 */
export function firstUnreadId(
    loaded: readonly DecryptedMessage[],
    lastRead: string | null,
    unread: number,
    isOwn: (senderId: string) => boolean
): string | null {
    const others = loaded.filter((m) => !isOwn(m.senderId));
    if (lastRead !== null && loaded.length > 0 && loaded[0].id <= lastRead) {
        return others.find((m) => m.id > lastRead)?.id ?? null;
    }
    if (others.length === 0) {
        return null;
    }
    if (unread <= 0) {
        return lastRead !== null && loaded.length > 0 ? others[0].id : null;
    }
    return others[Math.max(0, others.length - unread)].id;
}

/** What the sidebar says about a message we could read, or null when it has no readable summary. */
export function readablePreviewText(message: DecryptedMessage): string | null {
    const content: MessageContent = contentOf(message);
    const summary = summarizeContent(content);
    if (summary !== null) {
        return summary;
    }
    if (message.text === null) {
        return null;
    }
    if (message.text.trim().length > 0) {
        return message.text;
    }
    // Attachment-only messages (a sticker, a voice note) have an empty text. Rendering that as the
    // preview made the row's second line vanish the moment the chat was opened.
    const first = message.attachments[0];
    switch (first?.kind) {
        case 'sticker':
            return 'Sticker';
        case 'audio':
            return 'Voice message';
        case 'image':
            return 'Photo';
        case 'video':
            return 'Video';
        case 'gif':
            return 'GIF';
        default:
            return first ? first.name || 'File' : '';
    }
}

export type PinnedPreviewKind =
    | 'text'
    | 'sticker'
    | 'photo'
    | 'gif'
    | 'video'
    | 'voice'
    | 'file'
    | 'poll'
    | 'location'
    | 'unsupported'
    | 'empty'
    | 'unreadable';

/** Attachment kinds that have a picture to show beside a pinned message, even when it carries a caption. */
const PICTURE_KINDS: Partial<Record<string, PinnedPreviewKind>> = {
    sticker: 'sticker',
    image: 'photo',
    gif: 'gif',
    video: 'video',
};

/** One line describing a pinned message, with the attachment (if any) a thumbnail can be drawn from. */
export interface PinnedPreview {
    kind: PinnedPreviewKind;
    label: string;
    attachment: MessageAttachment | null;
}

/**
 * What the pinned bar and list say about a pinned message.
 *
 * Built from the locally decrypted message only - never from anything the server stores about the
 * pin - so an encrypted message cannot leak through pin metadata. A message we could not open is
 * `unreadable`, which is a different thing from one that is open but has no text (`empty`).
 */
export function pinnedPreview(message: DecryptedMessage): PinnedPreview {
    const unreadable: PinnedPreview = { kind: 'unreadable', label: 'Unreadable message', attachment: null };
    if (message.status !== 'ok' && message.status !== 'plaintext') {
        return unreadable;
    }
    const content: MessageContent = contentOf(message);
    if (content.kind === 'poll' || content.kind === 'location' || content.kind === 'unsupported') {
        return { kind: content.kind, label: summarizeContent(content) ?? '', attachment: null };
    }
    if (message.text === null) {
        return unreadable;
    }
    const text = message.text.replace(/\s+/g, ' ').trim();
    const first = message.attachments[0];
    if (text) {
        // A caption names the message, but a picture attached to it is still what a thumbnail should show.
        const pictured = (first?.kind && PICTURE_KINDS[first.kind]) || null;
        return pictured
            ? { kind: pictured, label: text, attachment: first }
            : { kind: 'text', label: text, attachment: null };
    }
    switch (first?.kind) {
        case 'sticker':
            return { kind: 'sticker', label: 'Sticker', attachment: first };
        case 'audio':
            return { kind: 'voice', label: 'Voice message', attachment: first };
        case 'image':
            return { kind: 'photo', label: 'Photo', attachment: first };
        case 'gif':
            return { kind: 'gif', label: 'GIF', attachment: first };
        case 'video':
            return { kind: 'video', label: 'Video', attachment: first };
        default:
            return first
                ? { kind: 'file', label: first.name || 'File', attachment: first }
                : { kind: 'empty', label: 'Empty message', attachment: null };
    }
}

/** The viewer's local calendar day of a timestamp as YYYY-MM-DD, or null when it does not parse. */
export function localDayKey(iso: string): string | null {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
        return null;
    }
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * What the message list renders, in order.
 *
 * The dividers are items rather than flags because they belong at a position in the history, not at
 * the top of the pane — the encryption boundary in particular sits between two real messages.
 */
export type ConversationItem =
    | { kind: 'history-floor' }
    | { kind: 'encryption-boundary' }
    /** Before the first message that was unread when the chat was opened; fixed for that visit. */
    | { kind: 'unread-divider' }
    /**
     * A calendar-day boundary: emitted before the first row of each local day, delivered or still
     * pending. `day` is the viewer's local date (YYYY-MM-DD); `iso` is that first row's send time,
     * for labelling.
     */
    | { kind: 'day'; day: string; iso: string }
    | { kind: 'message'; message: DecryptedMessage; key: string; live: boolean }
    | { kind: 'pending'; pending: PendingMessage; key: string; live: boolean };

/** A sidebar preview. `readable` is false whenever we are not entitled or not yet able to read it. */
export interface ChatPreview {
    text: string;
    readable: boolean;
}

/**
 * How many of the *other* participants have read up to a given message, derived from the active
 * chat's read-state map.
 *
 * `total` is the chat's other-participant count, not the whole roster — a private chat has one
 * counterpart, and a group's own sender never needs to read their own message. `readCount` never
 * includes the sender.
 */
export interface MessageReadReceipt {
    readCount: number;
    total: number;
}

/**
 * The conversation state the UI reads.
 *
 * Most of this service exists to keep the states in `docs/ui-states.md` distinguishable. The
 * temptation in a messenger store is to reduce everything to a list of strings plus an error flag;
 * doing that here would make the interface claim guarantees the protocol does not provide.
 */
@Injectable({ providedIn: 'root' })
export class ChatStoreService {
    private readonly chatApi = inject(ChatApiService);
    private readonly cryptoApi = inject(CryptoApiService);
    private readonly messages_ = inject(MessageService);
    private readonly directory = inject(DirectoryService);
    private readonly session = inject(SessionService);
    private readonly ws = inject(WebSocketService);
    private readonly router = inject(Router);
    private readonly polls = inject(PollStoreService);
    private readonly toast = inject(ToastService);
    private readonly keyChange = inject(KeyChangeStateService);
    private readonly trust = inject(TrustStoreService);
    private readonly keyStore = inject(KeyStoreService);
    private readonly membership = inject(MembershipGuardService);

    readonly chats = signal<Chat[]>([]);
    readonly chatsLoading = signal(false);
    readonly chatsError = signal<string | null>(null);

    /** The chats the user archived. Still loaded and still counted as unread; just out of every other view. */
    readonly archivedChats = computed(() => this.chats().filter((c) => c.is_archived === true));

    /** What the "Archived chats" row badges: a new message in an archived chat must not go unseen. */
    readonly archivedUnread = computed(() => unreadTotal(this.archivedChats()));

    readonly activeChatId = signal<string | null>(null);
    readonly activeChat = computed(() => this.chats().find((c) => c.id === this.activeChatId()) ?? null);

    readonly messages = signal<DecryptedMessage[]>([]);
    readonly pending = signal<PendingMessage[]>([]);
    /**
     * Ids of messages that arrived after the open conversation was rendered, so the list animates
     * only those. Cleared whenever a conversation opens, which is what keeps first load, chat
     * switches, paging and the reconnect re-fetch (none of which go through `appendDecrypted`) still.
     */
    readonly liveIds = signal<ReadonlySet<string>>(new Set());
    /**
     * Server id -> the `localId` of the pending row it replaced. The list keys a row by this, so
     * acceptance swaps the content under the same DOM node instead of replacing it (which would
     * replay the enter animation and flicker). Plain map: it is written in the same synchronous
     * block as the signal updates that make the list recompute.
     */
    private readonly localIdOf = new Map<string, string>();
    private pendingSeq = 0;
    readonly messagesLoading = signal(false);
    readonly hasMoreHistory = signal(false);
    /** A jump to an old message is fetching its window. */
    readonly jumpLoading = signal(false);
    /**
     * The loaded history is a window around a jump target that does not connect to the newest
     * messages. New arrivals are held back (the list would otherwise have a hole in it) until the
     * user returns to the latest.
     */
    readonly detachedFromLatest = signal(false);
    /** A detached window is fetching the next page of newer messages (`loadNewer`). */
    readonly newerLoading = signal(false);

    /**
     * The first message that was unread when this chat was opened, or null when nothing was.
     *
     * Fixed for the visit, like Telegram's divider: reading past it does not move it, and returning
     * to the latest keeps it. Recomputed only when the chat is opened again, from the read position
     * the server then holds - so a chat read to the end opens without it.
     */
    readonly unreadAnchorId = signal<string | null>(null);

    /**
     * This open should land on the unread divider rather than the newest message. Set before the
     * history is published, so the first render that has rows already knows where to scroll.
     */
    readonly openAtUnread = signal(false);

    /**
     * Our own read high-water mark for the open chat: the newest message id we told the server we
     * have seen (or the server's own value, if further along). Only `markReadUpTo` moves it.
     */
    private readonly activeReadMark = signal<string | null>(null);

    /**
     * Read marks this session sent, per chat. `sendRead` is debounced, so a chat reopened within that
     * window would otherwise fetch a read-state that does not have the mark yet and show the divider
     * above messages the user just read.
     */
    private readonly sentReadMarks = new Map<string, string>();

    /**
     * Bumped by every `openChat`. Each open checks it after every await and writes nothing - no
     * signal, no ciphertext cache - once a later open (another chat, or the same one again via
     * "to latest" or a key refresh) has started.
     */
    private openSeq = 0;

    /**
     * Bumped whenever the loaded history is replaced wholesale (open, reset, a jump that does not
     * touch what is loaded). A forward page fetched for one window must not be spliced into another.
     */
    private windowSeq = 0;

    /**
     * Messages that arrived over the socket while the view was detached. They cannot be appended (that
     * would leave a hole), and a forward page fetched before they were written does not contain them,
     * so they are held and merged when the window re-attaches. Bounded; a reopen clears it.
     */
    private heldArrivals: MessageResponse[] = [];

    /** The `loadChats` request in flight, so a cold deep link can wait for the unread counts. */
    private chatsInFlight: Promise<void> | null = null;

    /**
     * Pinned messages for the open chat, newest pin last. Loaded alongside the conversation and
     * refreshed on `message_pinned`/`message_unpinned` for whichever chat is active.
     */
    readonly pinnedMessages = signal<DecryptedMessage[]>([]);

    /**
     * Every participant's own read high-water mark for the open chat, keyed by user id.
     *
     * Loaded alongside the conversation and refreshed on `message_read` broadcasts for whichever
     * chat is active — the same "refetch/patch on the WS event, scoped to the active chat" pattern
     * `loadPinned` follows. A missing entry means we have not fetched read-state for that user yet;
     * `null` means they have genuinely never marked anything read, which `readReceipt` treats the
     * same way (nothing counts as read).
     */
    readonly readState = signal<Map<string, string | null>>(new Map());

    /**
     * Whether the current user could pin a message in the active chat.
     *
     * Private chats have no admin/owner distinction — either participant may pin. Groups and
     * channels restrict it to admin/owner, matching the server; this is UX only, the real
     * enforcement is `PIN_FORBIDDEN` from the API.
     */
    readonly canPinMessages = computed(() => {
        const chat = this.activeChat();
        if (!chat) {
            return false;
        }
        if (chat.chat_type === 'private') {
            return true;
        }
        const me = this.session.user()?.id;
        const role = chat.participants.find((p) => p.user_id === me)?.role;
        return role === 'admin' || role === 'owner';
    });

    readonly chatKeys = signal<ChatKeys | null>(null);

    /**
     * The client recomputed `member_set_hash` from the roster and it disagreed with the epoch
     * commitment. The server may have inserted a device that would receive future messages, so key
     * distribution is refused and sending is blocked. This is the highest-severity state in the app.
     */
    readonly memberVerificationError = signal<string | null>(null);

    /**
     * Which of the two roster refusals fired. Kept beside the message because the binding-signature
     * failure is the stronger signal and the banner says so (docs/ui-states.md).
     */
    readonly memberVerificationCode = signal<RosterFailureCode | null>(null);

    /**
     * Encryption could not be enabled for this chat — the group exceeds the member ceiling that
     * sender-key distribution can carry, or the server refused for another permanent reason.
     *
     * Its own state rather than a generic error: the chat is readable and its history is intact, but
     * nothing new can be sealed. Sending is blocked instead of falling back to plaintext, because a
     * chat the user believes is encrypted must never quietly stop being so.
     */
    readonly encryptionUnavailable = signal<string | null>(null);

    /** A new epoch opened — membership changed and chains are being re-minted. Transient. */
    readonly isRekeying = signal(false);

    readonly typingUserIds = signal<string[]>([]);
    readonly onlineUserIds = signal<string[]>([]);

    /** The last error the socket reported, if any. Cleared when a chat is opened. */
    readonly realtimeError = signal<string | null>(null);

    readonly isOnline = this.ws.isConnected;

    /**
     * Members of the open chat whom the user verified out of band and whose key has since changed.
     *
     * Derived, not set: `KeyStoreService` notes every safety number it derives — before wrapping a
     * chain key to the roster, when ingesting a peer's distribution, and on the safety-number
     * screen — in `KeyChangeStateService`, and this compares those observations with the confirmed
     * records. Being derived is what lets sending resume the moment the user accepts the new
     * number in the safety-number screen, with no reload and nothing for this service to clear.
     *
     * Distinct from `memberVerificationError`. That alarm says the roster is *inconsistent*; this
     * one says the roster is perfectly consistent and still not the person the user compared
     * numbers with — which is precisely the shape a substituted device takes.
     *
     * Also unions in the peers this chat has an outstanding refusal for (`KeyChangeStateService`),
     * so the block and its banner never depend on the server-supplied participant list alone: if
     * `GET /chats/{id}` failed or omitted the peer, the refusal would otherwise leave no trace.
     */
    readonly keyChangedPeers = computed<string[]>(() => {
        const chatId = this.activeChatId();
        return chatId ? this.keyChangedPeersFor(chatId) : [];
    });

    /**
     * After `POST /chats/private`: pin the person the user chose before anything else can name the
     * counterpart (`MembershipGuardService.pinCreatedPrivateChat`). Throws `MembershipMismatchError`
     * when the response disagrees; the caller must then not open the chat.
     */
    adoptCreatedPrivateChat(chat: Chat, targetUserId: string): void {
        this.membership.pinCreatedPrivateChat(chat, targetUserId);
    }

    /** A device was added to our account since unlock (`KeyStoreService.ownDevicesAdded`). */
    readonly ownDevicesAdded = this.keyStore.ownDevicesAdded;

    /** The user dismissed the added-device notice; see `KeyStoreService.acknowledgeOwnDevicesAdded`. */
    dismissOwnDevicesAdded(): void {
        this.keyStore.acknowledgeOwnDevicesAdded();
    }

    /**
     * The open chat's key change involves *our own* device list, not (only) the peers'. A device
     * under our own user id changes the number with every verified peer at once; the banner must
     * not blame them for it.
     */
    readonly ownDevicesChanged = computed(() => {
        const chatId = this.activeChatId();
        const me = this.session.user()?.id;
        return !!chatId && !!me && this.keyChange.ownDevicesChangedIn(chatId, me) && this.keyChangedPeers().length > 0;
    });

    /**
     * Sending is impossible while the member set is in doubt, while a verified member's key has
     * changed, or while there is no key to seal with. Refusing in every case is the whole point.
     */
    readonly canSend = computed(
        () =>
            this.memberVerificationError() === null &&
            this.keyChangedPeers().length === 0 &&
            !this.peerDeleted() &&
            this.encryptionUnavailable() === null
    );

    /**
     * The open chat is a private chat whose other party deleted their account.
     *
     * A third read-only reason alongside the other two, and deliberately not collapsed into them:
     * nothing is wrong with anyone's keys and no limit was hit. The history is intact and still
     * verifies; there is simply no one left to send to. Driven by `Chat.peer_is_deleted`, the
     * `chat_updated` push, and a 409 `PEER_DELETED` from a send that raced the deletion.
     */
    readonly peerDeleted = computed(() => {
        const chat = this.activeChat();
        return chat?.chat_type === 'private' && chat.peer_is_deleted === true;
    });

    /** Why sending is blocked, if it is. Ordered by severity. */
    readonly sendBlockedReason = computed<string | null>(() => {
        if (this.memberVerificationError()) {
            return 'Blocked: the member set for this chat could not be verified.';
        }
        const changed = this.keyChangedPeers();
        if (changed.length > 0 && this.ownDevicesChanged()) {
            return 'Your own device list changed, so your safety numbers changed. Review them before sending.';
        }
        if (changed.length > 0) {
            const names = changed.map((id) => this.directory.lookup(id).name);
            const subject =
                names.length === 1 ? `The security key of ${names[0]}` : `The security keys of ${names.join(', ')}`;
            return `${subject} changed. Review ${names.length === 1 ? 'their' : 'each'} safety number before sending.`;
        }
        if (this.peerDeleted()) {
            return PEER_DELETED_NOTICE;
        }
        if (this.encryptionUnavailable()) {
            return this.encryptionUnavailable();
        }
        return null;
    });

    /**
     * Previews for chats we have opened this session, keyed by chat id.
     *
     * Only these can be shown as text. Decrypting every chat's newest message on list load would
     * mean one grant-ingestion round trip per chat, so an unopened chat honestly reports that its
     * preview is sealed rather than rendering a blank line.
     */
    private readonly previewOverrides = signal(new Map<string, ChatPreview>());

    /**
     * The ciphertext behind each rendered message, kept so an undecryptable one can be retried once
     * its grant arrives. Without it, recovering from `no_key` would mean refetching the history.
     */
    private readonly rawMessages = new Map<string, MessageResponse>();

    /**
     * The history floor.
     *
     * `history_visibility: 'joined'` means the server withheld pre-join ciphertext outright — not
     * just the keys — so that sender, timing, size and reply structure cannot leak. It is permanent,
     * and it is only shown once we have actually paged back to the start of what we can see.
     */
    readonly hasHistoryFloor = computed(() => {
        const keys = this.chatKeys();
        if (!keys || keys.history_visibility !== 'joined' || keys.my_join_epoch === null) {
            return false;
        }
        return keys.epochs.some((epoch) => epoch.epoch < keys.my_join_epoch!);
    });

    readonly conversation = computed<ConversationItem[]>(() => {
        const messages = this.messages();
        const isChannel = this.activeChat()?.chat_type === 'channel';
        const live = this.liveIds();
        const items: ConversationItem[] = [];

        if (this.hasHistoryFloor() && !this.hasMoreHistory()) {
            items.push({ kind: 'history-floor' });
        }

        // Group history from before encryption was switched on stays plaintext forever; it is never
        // retroactively sealed. The boundary marks where the guarantee actually begins.
        let boundaryEmitted = isChannel;
        let sawUnencrypted = false;

        // Before the first loaded message at or after the anchor (the anchor itself may have been
        // deleted since). Not above the first loaded message unless that is the anchor or nothing
        // older exists: otherwise unloaded history sits between it and the real first unread.
        const anchor = this.unreadAnchorId();
        let unreadEmitted = anchor === null;
        const moreAbove = this.hasMoreHistory();

        for (const [index, message] of messages.entries()) {
            const unencrypted = message.status === 'plaintext' || message.status === 'legacy';

            if (!boundaryEmitted && sawUnencrypted && !unencrypted) {
                items.push({ kind: 'encryption-boundary' });
                boundaryEmitted = true;
            }

            if (!unreadEmitted && message.id >= anchor!) {
                unreadEmitted = true;
                if (index > 0 || message.id === anchor || !moreAbove) {
                    items.push({ kind: 'unread-divider' });
                }
            }

            sawUnencrypted ||= unencrypted;
            items.push({
                kind: 'message',
                message,
                key: this.localIdOf.get(message.id) ?? message.id,
                live: live.has(message.id),
            });
        }

        // Unsent rows keep the place they were sent from instead of trailing every delivered message:
        // a failed send must not jump below the message that went through after it.
        const pendingRows = this.pending();
        if (pendingRows.length) {
            const rows = pendingRows.map((pending) => ({
                kind: 'pending' as const,
                pending,
                // A row being sent was by definition created after the conversation was rendered.
                key: pending.localId,
                live: true,
            }));
            const firstMessage = items.findIndex((i) => i.kind === 'message');
            const slot = (afterId: string | null): number => {
                if (firstMessage === -1) {
                    return items.length;
                }
                let at = -1;
                if (afterId !== null) {
                    items.forEach((item, index) => {
                        if (item.kind === 'message' && item.message.id <= afterId) {
                            at = index;
                        }
                    });
                }
                // Nothing at or before the anchor: it was sent before the first loaded message.
                return at === -1 ? firstMessage : at + 1;
            };
            // Insert from the last row to the first at their own slots, preserving send order among
            // rows that share a slot.
            const placed = rows.map((row) => ({ row, order: row.pending.seq, at: slot(row.pending.afterId) }));
            placed.sort((a, b) => b.at - a.at || b.order - a.order);
            for (const { row, at } of placed) {
                items.splice(at, 0, row);
            }
        }

        // Day boundaries last, once pending rows have their final slots: a message sent just after
        // midnight is compared with whichever row really sits above it, delivered or not, in the
        // viewer's local days (never UTC, which would put the boundary at the wrong hour).
        const withDays: ConversationItem[] = [];
        let currentDay: string | null = null;
        for (const item of items) {
            const iso =
                item.kind === 'message'
                    ? item.message.createdAt
                    : item.kind === 'pending'
                      ? item.pending.createdAt
                      : null;
            const day = iso === null ? null : localDayKey(iso);
            if (iso !== null && day !== null && day !== currentDay) {
                currentDay = day;
                // The unread divider belongs to the first unread row, so the day it starts comes first.
                const dayRow: ConversationItem = { kind: 'day', day, iso };
                if (withDays.at(-1)?.kind === 'unread-divider') {
                    withDays.splice(withDays.length - 1, 0, dayRow);
                } else {
                    withDays.push(dayRow);
                }
            }
            withDays.push(item);
        }

        return withDays;
    });

    private rekeyTimer: ReturnType<typeof setTimeout> | null = null;
    private grantRetryTimer: ReturnType<typeof setTimeout> | null = null;
    private wsBound = false;

    constructor() {
        // Reloading on chat change keeps the component free of imperative fetch orchestration.
        // Session-scoped bookkeeping must not outlive the account that produced it.
        effect(() => {
            if (!this.session.user()) {
                untracked(() => {
                    this.deletedIds.clear();
                    this.chatQueues.clear();
                    this.countedUnread.clear();
                    this.polls.clear();
                    this.keyChange.clearSession();
                });
            }
        });

        effect(() => {
            const chatId = this.activeChatId();
            untracked(() => {
                if (chatId) {
                    void this.openChat(chatId);
                } else {
                    this.resetConversation();
                }
            });
        });

        // What the user has confirmed changed, here or in another tab. A distribution vouched for by
        // a device that moved a verified peer's safety number is refused at ingest and its messages
        // stay `no_key` (`KeyStoreService.ingestDistributions`); once the user confirms the new
        // number that refusal no longer applies, and nothing else would fetch the grants again - the
        // earlier retries have run out by the time anyone has compared sixty digits. Restart them.
        // A no-op unless the open chat is showing something it could not open.
        effect(() => {
            this.trust.revision();
            untracked(() => {
                const chatId = this.activeChatId();
                if (chatId) {
                    this.scheduleGrantRetry(chatId);
                }
            });
        });
    }

    /**
     * Ids of messages deleted this session. A decrypt or reload that finishes after the deletion
     * must not bring the message back, and a replayed `new_message` for it must be ignored.
     * Cleared on logout.
     */
    private readonly deletedIds = new Set<string>();

    /** Per-chat tail of the event-handling chain, so replayed events apply in the order received. */
    private readonly chatQueues = new Map<string, Promise<void>>();

    private rememberDeleted(id: string): void {
        this.deletedIds.add(id);
        if (this.deletedIds.size > 5000) {
            this.deletedIds.delete(this.deletedIds.values().next().value as string);
        }
    }

    /** Run `work` after everything already queued for this chat has settled. Never rejects. */
    private enqueue(chatId: string | null, work: () => Promise<void> | void): void {
        const key = chatId ?? '';
        const next = (this.chatQueues.get(key) ?? Promise.resolve()).then(work).catch(() => undefined);
        this.chatQueues.set(key, next);
        void next.then(() => {
            if (this.chatQueues.get(key) === next) {
                this.chatQueues.delete(key);
            }
        });
    }

    /**
     * Resolves once every event queued so far, in every chat, has been applied. Lets callers (and
     * specs) wait on the work itself instead of sleeping for an arbitrary time.
     */
    async whenIdle(): Promise<void> {
        while (this.chatQueues.size > 0) {
            await Promise.all([...this.chatQueues.values()]);
        }
    }

    /** Message ids already counted as unread while their chat was closed; makes replay idempotent. */
    private readonly countedUnread = new Set<string>();

    /** Subscribe to the realtime stream once. Safe to call from every shell instantiation. */
    bindRealtime(): void {
        if (this.wsBound) {
            return;
        }
        this.wsBound = true;

        // A plain reconnect reloads over HTTP even though the server may have replayed what we
        // missed: replay is bounded and unacknowledged, so the reload stays the safety net.
        this.ws.reconnected.subscribe(() => void this.reloadAfterGap());

        this.ws.messages.subscribe((event) => {
            switch (event.event_type) {
                case 'resync_required':
                    // The cursor was already adopted or cleared by the socket service.
                    void this.reloadAfterGap();
                    break;
                case 'new_message':
                    this.enqueue(event.chat_id, () => this.onIncomingMessage(event.chat_id, event.payload));
                    break;
                case 'message_edited':
                    this.enqueue(event.chat_id, () => this.onMessageEdited(event.chat_id, event.payload));
                    break;
                case 'message_deleted':
                    this.enqueue(event.chat_id, () => this.onMessageDeleted(event.payload));
                    break;
                case 'messages_purged':
                    // A deleted account's author asked for every message they sent to go.
                    this.enqueue(event.chat_id, () => this.onMessagesPurged(event.chat_id, event.payload));
                    break;
                case 'error':
                    this.onServerError(event.payload);
                    break;
                case 'key_epoch_started':
                    this.onEpochStarted(event.chat_id);
                    break;
                case 'message_reaction_added':
                case 'message_reaction_removed':
                    this.onMessageMetaChanged(event.chat_id, event.payload);
                    break;
                case 'message_pinned':
                case 'message_unpinned':
                    this.onMessageMetaChanged(event.chat_id, event.payload);
                    if (event.chat_id && event.chat_id === this.activeChatId()) {
                        void this.loadPinned(event.chat_id);
                    }
                    break;
                case 'message_read':
                    this.onReadReceipt(event.chat_id, event.user_id, event.payload);
                    break;
                case 'typing_start':
                    this.setTyping(event.chat_id, event.user_id, true);
                    break;
                case 'typing_stop':
                    this.setTyping(event.chat_id, event.user_id, false);
                    break;
                case 'user_online':
                    this.setPresence(event.user_id, true);
                    break;
                case 'user_offline':
                    this.setPresence(event.user_id, false);
                    break;
                case 'chat_updated':
                    if (this.applyOwnArrangement(event.chat_id, event.payload)) {
                        // Pin / manual-unread / cleared-history echoes for this user's other devices.
                        break;
                    }
                    if (event.payload?.['peer_deleted'] === true) {
                        // The peer's account is gone. Patched in place rather than refetched: the
                        // composer must go read-only at once, and a refetch is only a round trip
                        // away from a send that would be refused.
                        this.onPeerDeleted(event.chat_id, event.payload['user_id']);
                    } else {
                        void this.loadChats();
                    }
                    break;
                case 'chat_archive_changed':
                    this.onArchiveChanged(event.chat_id ?? event.payload?.['chat_id'], event.payload?.['is_archived']);
                    break;
                case 'pinned_order_changed':
                    this.onPinnedOrderChanged(event.payload?.['chat_ids']);
                    break;
                case 'chat_created':
                case 'participants_added':
                case 'participants_removed':
                    void this.loadChats();
                    break;
                case 'chat_deleted':
                    this.onChatDeleted(event.chat_id);
                    break;
            }
        });
    }

    /**
     * Re-fetch what may have changed while the socket was down: the chat list and the open
     * conversation's newest page. Existing state is merged, not reset, so failed sends, selection and
     * scroll context survive. Safe to run alongside replayed events, which are idempotent by id.
     */
    async reloadAfterGap(): Promise<void> {
        // A read frame "sent" while the socket was down went nowhere. The server only moves a mark
        // forward, so sending each again is harmless, and it is the only way the read survives.
        for (const [chatId, mark] of this.sentReadMarks) {
            this.ws.sendRead(chatId, mark);
        }

        await this.loadChats();

        const chatId = this.activeChatId();
        if (!chatId) {
            return;
        }

        try {
            const { raw, messages: loaded } = await this.messages_.loadMessages(chatId, PAGE_SIZE);
            if (this.activeChatId() !== chatId) {
                return;
            }
            const fresh = loaded.filter((m) => !this.deletedIds.has(m.id) && !m.isControl);
            raw.forEach((message) => this.rawMessages.set(message._id, message));
            await this.directory.resolveMissing(authorIdsOf(fresh));

            const oldest = fresh[0]?.id;
            // A detached window does not reach the newest page; merging it in would leave a silent
            // gap between the two. Paging forward or "back to latest" fetches it instead.
            if (!this.detachedFromLatest()) {
                this.messages.update((current) =>
                    oldest === undefined ? current : [...current.filter((m) => m.id < oldest), ...fresh]
                );
            }
            this.cachePreview(chatId, fresh);
            this.scheduleGrantRetry(chatId);
            void this.loadPinned(chatId);
            void this.loadReadState(chatId);
            // Votes may have been cast while the socket was down.
            void this.polls.reloadRequested(
                chatId,
                this.messages()
                    .filter((m) => contentOf(m).kind === 'poll')
                    .map((m) => m.id)
            );
        } catch {
            // The list is still what it was; the next event or reconnect tries again.
        }
    }

    /** Flip a private chat to read-only and remember the peer as deleted. */
    private onPeerDeleted(chatId: string | null, userId: unknown): void {
        if (chatId) {
            this.markPeerDeleted(chatId);
        }
        if (typeof userId === 'string') {
            this.directory.markDeleted(userId);
        }
    }

    private markPeerDeleted(chatId: string): void {
        this.chats.update((list) =>
            list.map((chat) => (chat.id === chatId ? { ...chat, peer_is_deleted: true } : chat))
        );
    }

    /**
     * The chat is gone — deleted by its owner, or we were removed from it.
     *
     * Both arrive as the same event on purpose: from this client's side the outcome is identical,
     * and there is nothing useful to distinguish. Previously nothing was sent at all, so a
     * removed member's client went on displaying a conversation it could no longer read or post
     * to, and only a manual reload revealed it was gone.
     */
    private onChatDeleted(chatId: string | null): void {
        if (!chatId) {
            return;
        }

        this.chats.update((chats) => chats.filter((chat) => chat.id !== chatId));

        if (this.activeChatId() === chatId) {
            // Navigate away before clearing, so the conversation pane never renders against a
            // chat that no longer exists.
            void this.router.navigate(['/chats']);
            this.activeChatId.set(null);
        }
    }

    async loadChats(): Promise<void> {
        const run = this.fetchChats();
        this.chatsInFlight = run;
        try {
            await run;
        } finally {
            if (this.chatsInFlight === run) {
                this.chatsInFlight = null;
            }
        }
    }

    private async fetchChats(): Promise<void> {
        this.chatsLoading.set(true);
        this.chatsError.set(null);

        try {
            const chats = await firstValueFrom(this.chatApi.getChats());
            const merged = this.preserveKnownParticipants(chats);
            this.chats.set(merged);
            // The server's count can lag what this session has read (`sendRead` is debounced, and a
            // frame sent while the socket was down never arrived): recount the open chat locally.
            this.recountActiveUnread();
            // Every listed private chat and group is recorded as encrypted now, not when it is first
            // opened: otherwise one never opened here could be relabelled as a channel unnoticed.
            this.membership.noteEncryptedChats(chats);
            this.warmDirectoryFromChats(chats);
            // A chat opened earlier this session (or one we just wrote to) still has its plaintext.
            for (const chat of chats) {
                if (chat.last_message && !this.previewOverrides().has(chat.id)) {
                    this.previewFromOpened(chat.id, chat.last_message);
                }
            }
        } catch {
            this.chatsError.set('Could not load your chats.');
        } finally {
            this.chatsLoading.set(false);
        }
    }

    /**
     * `GET /chats/` always returns `participants: []` (see the doc comment on `Chat.participants`) —
     * `enrich_chats_with_mongo_data` builds plain dicts with no participants key, so Pydantic falls
     * back to the field default. A prior `hydrateChat`/`openChat` may have already populated the real
     * roster for a chat via `GET /chats/{id}`; without this, any `loadChats()` refresh — including the
     * one triggered by `participants_added`/`participants_removed` — would clobber that roster back to
     * empty, silently breaking read receipts (and anything else keyed on `activeChat().participants`)
     * for the currently open chat.
     */
    private preserveKnownParticipants(chats: Chat[]): Chat[] {
        const known = this.chats();

        return chats.map((chat) => {
            if (chat.participants.length > 0) {
                return chat;
            }

            const existing = known.find((c) => c.id === chat.id);
            if (existing && existing.participants.length > 0) {
                return { ...chat, participants: existing.participants };
            }

            return chat;
        });
    }

    /**
     * A private chat's title is its counterpart's display name, so the chat list doubles as the only
     * id-keyed name source for DM peers.
     */
    private warmDirectoryFromChats(chats: Chat[]): void {
        const me = this.session.user()?.id;

        for (const chat of chats) {
            if (chat.chat_type !== 'private') {
                continue;
            }
            const peer = chat.participants.find((p) => p.user_id !== me);
            if (peer) {
                this.directory.rememberPrivateChatPeer(
                    peer.user_id,
                    chat.title,
                    chat.avatar_url,
                    chat.peer_is_deleted === true
                );
            }
        }
    }

    private resetConversation(): void {
        if (this.grantRetryTimer) {
            clearTimeout(this.grantRetryTimer);
            this.grantRetryTimer = null;
        }

        this.rawMessages.clear();
        // Votes cast while this conversation was not open were never decrypted; poll cards reload
        // them when they render again.
        this.polls.markAllStale();
        this.messages.set([]);
        this.pending.set([]);
        this.liveIds.set(new Set());
        this.localIdOf.clear();
        this.pinnedMessages.set([]);
        this.readState.set(new Map());
        this.realtimeError.set(null);
        this.clearSelection();
        this.chatKeys.set(null);
        this.encryptionUnavailable.set(null);
        this.memberVerificationError.set(null);
        this.memberVerificationCode.set(null);
        this.typingUserIds.set([]);
        this.hasMoreHistory.set(false);
        this.detachedFromLatest.set(false);
        this.newerLoading.set(false);
        this.jumpLoading.set(false);
        this.unreadAnchorId.set(null);
        this.openAtUnread.set(false);
        this.activeReadMark.set(null);
        this.heldArrivals = [];
        this.windowSeq += 1;
    }

    /**
     * Leave a jump or unread window and show the newest messages again.
     *
     * Always the newest page, never the unread position: this is what "back to latest" and sending
     * from a window ask for. The unread divider of this visit stays where it was.
     */
    async returnToLatest(): Promise<void> {
        const chatId = this.activeChatId();
        if (chatId) {
            await this.openChat(chatId, true);
        }
    }

    /**
     * Page forwards from a detached window, towards the newest message.
     *
     * The API has no `after_id`, so this asks for the window around the newest loaded message: its
     * newer half is the next page, its older half is already held and is dropped by id. A newer half
     * shorter than the server's cap means the newest message has been reached, and the view
     * re-attaches - new arrivals are appended again from then on.
     */
    async loadNewer(): Promise<void> {
        const chatId = this.activeChatId();
        const newest = this.messages().at(-1);
        if (
            !chatId ||
            !newest ||
            !this.detachedFromLatest() ||
            this.newerLoading() ||
            this.messagesLoading() ||
            this.jumpLoading()
        ) {
            return;
        }

        // Still the same window, still ending where it did: anything else replaced or extended it
        // while this page was in flight, and splicing the page in would be wrong.
        const windowSeq = this.windowSeq;
        const unchanged = () =>
            this.activeChatId() === chatId &&
            this.windowSeq === windowSeq &&
            this.detachedFromLatest() &&
            this.messages().at(-1)?.id === newest.id;

        this.newerLoading.set(true);
        try {
            const { raw, messages: window } = await this.messages_.loadMessages(
                chatId,
                NEWER_WINDOW,
                undefined,
                undefined,
                newest.id
            );
            if (!unchanged()) {
                return;
            }
            const candidates = window.filter((m) => m.id > newest.id && !m.isControl);
            await this.directory.resolveMissing(authorIdsOf(candidates));
            if (!unchanged()) {
                return;
            }

            raw.forEach((message) => this.rawMessages.set(message._id, message));
            const known = new Set(this.messages().map((m) => m.id));
            const newer = candidates.filter((m) => !known.has(m.id) && !this.deletedIds.has(m.id));
            if (newer.length > 0) {
                this.messages.update((current) => [...current, ...newer].sort(byId));
            }
            if (raw.filter((m) => m._id > newest.id).length < NEWER_WINDOW / 2) {
                await this.reattach(chatId, windowSeq);
            }
            this.scheduleGrantRetry(chatId);
        } catch {
            // Still detached; the next scroll to the bottom tries again.
        } finally {
            this.newerLoading.set(false);
        }
    }

    /**
     * The forward pages reached the newest message: follow new arrivals again, after merging the
     * ones that came in while detached. Those were never appended, and a page fetched before they
     * were written does not hold them either, so without this they would be a silent gap.
     */
    private async reattach(chatId: string, windowSeq: number): Promise<void> {
        const held = this.heldArrivals.sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
        this.heldArrivals = [];
        for (const raw of held) {
            if (this.activeChatId() !== chatId || this.windowSeq !== windowSeq) {
                return;
            }
            if (this.deletedIds.has(raw._id) || this.messages().some((m) => m.id === raw._id)) {
                continue;
            }
            this.rawMessages.set(raw._id, raw);
            // Sequential and oldest first: the ratchet is ordered.
            const decrypted = await this.messages_.decrypt(chatId, raw);
            if (this.activeChatId() !== chatId || this.windowSeq !== windowSeq) {
                return;
            }
            this.messages.update((current) =>
                current.some((m) => m.id === decrypted.id) ? current : [...current, decrypted].sort(byId)
            );
        }
        this.detachedFromLatest.set(false);
        this.cachePreview(chatId, this.messages());
        this.recountActiveUnread();
    }

    /**
     * The user has seen everything up to `messageId` (the view reports the newest message actually
     * on screen). Moves the read mark forward only - never back - sends it through the debounced
     * `sendRead`, and recounts what is still unread.
     *
     * Attached to the newest message, the count is exact: everything newer than the mark is loaded,
     * and the server counts the same thing (others' messages above the mark). Detached, the messages
     * just passed are subtracted instead.
     */
    markReadUpTo(messageId: string): void {
        const chatId = this.activeChatId();
        // Only a message of the open conversation: an id reported for a row of another chat (a late
        // observer callback across a switch) must never move this chat's mark.
        if (!chatId || messageId.startsWith('local-') || !this.messages().some((m) => m.id === messageId)) {
            return;
        }
        const previous = this.activeReadMark();
        if (previous !== null && messageId <= previous) {
            return;
        }

        this.activeReadMark.set(messageId);
        this.sentReadMarks.set(chatId, messageId);
        this.ws.sendRead(chatId, messageId);

        if (!this.detachedFromLatest()) {
            this.recountActiveUnread();
            return;
        }
        // Detached, newer messages are not loaded, so subtract the ones just passed. With no earlier
        // mark there is no lower bound to count from; leave the count for the re-attach to correct.
        if (previous === null) {
            return;
        }
        const chat = this.chats().find((c) => c.id === chatId);
        const passed = this.messages().filter(
            (m) => m.id > previous && m.id <= messageId && !this.isOwnSender(m.senderId)
        ).length;
        this.setUnread(chatId, Math.max(0, (chat?.unread_count ?? 0) - passed));
    }

    /**
     * Attached to the newest message, what is unread is exactly the loaded messages from others above
     * the read mark - the same thing the server counts. A no-op detached or before a mark is known.
     */
    private recountActiveUnread(): void {
        const chatId = this.activeChatId();
        const mark = this.activeReadMark();
        if (!chatId || mark === null || this.detachedFromLatest() || this.messagesLoading()) {
            return;
        }
        this.setUnread(chatId, this.messages().filter((m) => m.id > mark && !this.isOwnSender(m.senderId)).length);
    }

    private setUnread(chatId: string, count: number): void {
        const chat = this.chats().find((c) => c.id === chatId);
        if (chat && chat.unread_count !== count) {
            this.chats.update((list) => list.map((c) => (c.id === chatId ? { ...c, unread_count: count } : c)));
        }
    }

    /** In the open chat: already on the list, or at or below the read mark (a replay after reconnect). */
    private alreadySeen(messageId: string): boolean {
        const mark = this.activeReadMark();
        return (mark !== null && messageId <= mark) || this.messages().some((m) => m.id === messageId);
    }

    private isOwnSender(senderId: string): boolean {
        const me = this.keyStore.currentIdentity?.userId ?? this.session.user()?.id;
        return !!me && senderId === me;
    }

    /**
     * Make sure `messageId` is in the loaded history, fetching the window around it if not.
     *
     * Resolves true once it is on the list. A message that no longer exists (404) toasts and resolves
     * false. When the window touches what is loaded the two are merged by id; when it does not, the
     * window replaces the list and the view is marked detached rather than showing a silent gap.
     */
    async revealMessage(messageId: string): Promise<boolean> {
        const chatId = this.activeChatId();
        if (!chatId) {
            return false;
        }
        if (this.messages().some((m) => m.id === messageId)) {
            return true;
        }
        if (this.jumpLoading()) {
            return false;
        }

        this.jumpLoading.set(true);
        try {
            const { raw, messages: window } = await this.messages_.loadMessages(
                chatId,
                PAGE_SIZE,
                undefined,
                undefined,
                messageId
            );
            if (this.activeChatId() !== chatId) {
                return false;
            }
            raw.forEach((message) => this.rawMessages.set(message._id, message));
            const incoming = window.filter((m) => !m.isControl && !this.deletedIds.has(m.id));
            await this.directory.resolveMissing(authorIdsOf(incoming));

            const current = this.messages();
            const touches =
                current.length > 0 && incoming.length > 0 && incoming[incoming.length - 1].id >= current[0].id;
            if (touches) {
                const known = new Set(current.map((m) => m.id));
                const merged = [...current, ...incoming.filter((m) => !known.has(m.id))].sort((a, b) =>
                    a.id < b.id ? -1 : a.id > b.id ? 1 : 0
                );
                this.messages.set(merged);
                if (incoming[0].id < current[0].id) {
                    this.hasMoreHistory.set(window.length >= PAGE_SIZE);
                }
            } else {
                this.liveIds.set(new Set());
                this.windowSeq += 1;
                this.messages.set(incoming);
                this.hasMoreHistory.set(window.length >= PAGE_SIZE);
                this.detachedFromLatest.set(true);
            }
            this.scheduleGrantRetry(chatId);
            return this.messages().some((m) => m.id === messageId);
        } catch (error) {
            if (error instanceof HttpErrorResponse && error.status === 404) {
                this.toast.info('That message is no longer available');
            } else {
                this.toast.info('Could not load that message.');
            }
            return false;
        } finally {
            this.jumpLoading.set(false);
        }
    }

    /**
     * Load a conversation.
     *
     * Unless `latest` is asked for, it finds our read position first and opens on the first unread
     * message rather than on the newest one (`loadUnreadWindow`). `latest` forces the newest page, for
     * "back to latest" and a key refresh, and keeps this visit's divider.
     *
     * Every await is followed by a check that this is still the current open: a slow open of one chat
     * must not write its history, keys or read position into another, and two opens of the same chat
     * (a refresh racing "to latest") must not interleave.
     */
    private async openChat(chatId: string, latest = false): Promise<void> {
        const seq = ++this.openSeq;
        const current = () => seq === this.openSeq && this.activeChatId() === chatId;
        const keptAnchor = latest ? this.unreadAnchorId() : null;
        const keptMark = latest ? this.activeReadMark() : null;
        this.resetConversation();
        this.unreadAnchorId.set(keptAnchor);
        this.activeReadMark.set(keptMark);
        this.messagesLoading.set(true);

        try {
            // A cold deep link can get here before the chat list: `GET /chats/{id}` carries no unread
            // count, so wait for the list rather than read a 0 that only means "not loaded yet".
            if (!latest && this.chatsInFlight && !this.chats().some((c) => c.id === chatId)) {
                await this.chatsInFlight;
                if (!current()) {
                    return;
                }
            }

            const chat = await this.hydrateChat(chatId);
            if (!current()) {
                return;
            }

            // Channels are signed rather than encrypted, so they have no epochs, no roster and no
            // grants. Asking for their keys always 404s.
            //
            // `knownKeys` starts `undefined` (a channel never fetched its keys at all) rather than
            // `null`, so `loadMessages` falls back to fetching for itself — it still needs to know
            // whether a non-channel chat has crypto settings, which only `ensureEncryptionEnabled`
            // below has actually checked for this open.
            let knownKeys: ChatKeys | null | undefined;
            if (chat?.chat_type !== 'channel') {
                // Fetched before the history so the roster and grants are in place; otherwise every
                // message from a sender we have not ingested yet would report no_key on first paint.
                knownKeys = await this.ensureEncryptionEnabled(chatId);
                if (!current()) {
                    return;
                }
                this.chatKeys.set(knownKeys);
                if (knownKeys && (chat?.chat_type === 'private' || chat?.chat_type === 'group')) {
                    // Seen with keys: from here on this chat can never receive a readable channel
                    // post, whatever type the server reports for it later.
                    this.membership.noteEncrypted(chatId, chat.chat_type);
                }
            }

            // The same roster check the info panel runs, so the two never disagree about this chat.
            // Not awaited: the history does not depend on it, and it only ever adds a block.
            if (chat && chat.chat_type !== 'channel' && knownKeys) {
                void this.verifyRosterOnOpen(chatId, chat);
            }

            // Opening never marks the chat read: the view reports what actually scrolls into sight
            // (`markReadUpTo`). Marking the newest message here is how a thousand unread messages
            // used to vanish the moment the chat was clicked, unseen.
            const opened = latest
                ? { ...(await this.loadLatestPage(chatId, knownKeys)), anchor: null, detached: false }
                : await this.loadUnreadWindow(chatId, knownKeys, current);
            if (!current()) {
                return;
            }
            const decrypted = opened.messages;

            // Authors who have since left (or deleted their account) are no longer participants, so
            // the roster lookup in `hydrateChat` never named them.
            await this.directory.resolveMissing(authorIdsOf(decrypted));
            if (!current()) {
                return;
            }

            opened.raw.forEach((message) => this.rawMessages.set(message._id, message));
            if ('readRows' in opened && opened.readRows) {
                this.readState.set(new Map(opened.readRows.map((row) => [row.user_id, row.last_read_message_id])));
            }
            if ('lastRead' in opened) {
                this.activeReadMark.set(opened.lastRead);
            }
            // The first render of history is never animated, including anything that raced it.
            this.liveIds.set(new Set());
            // The divider and the scroll intent go first, so the first render with rows has both.
            if (!latest) {
                this.unreadAnchorId.set(opened.anchor);
                this.openAtUnread.set(opened.anchor !== null);
            }
            this.hasMoreHistory.set(opened.hasMore);
            this.detachedFromLatest.set(opened.detached);
            this.windowSeq += 1;
            this.messages.set(decrypted);
            if (!opened.detached) {
                this.cachePreview(chatId, decrypted);
            }
            this.scheduleGrantRetry(chatId);
            void this.loadPinned(chatId);
            if (latest) {
                // The unread path already fetched it, to find the read position.
                void this.loadReadState(chatId);
            }

            await this.clearManualUnread(chatId);
        } catch {
            if (current()) {
                this.messages.set([]);
            }
        } finally {
            if (seq === this.openSeq) {
                this.messagesLoading.set(false);
            }
        }
    }

    /**
     * The newest page, as every open without unread messages loads it. Writes nothing: the caller
     * stores the ciphertext once it knows the open is still current.
     *
     * Passes through what `ensureEncryptionEnabled` just fetched instead of asking `loadMessages` to
     * fetch the same chat's keys again — this used to fire the identical `GET /crypto/chats/{id}/keys`
     * request twice on every chat open.
     */
    private async loadLatestPage(
        chatId: string,
        keys: ChatKeys | null | undefined
    ): Promise<{ raw: MessageResponse[]; messages: DecryptedMessage[]; hasMore: boolean }> {
        const { raw, messages: page } = await this.messages_.loadMessages(chatId, PAGE_SIZE, undefined, keys);
        // The server never returns control messages here; a vote that slipped through is dropped
        // rather than shown as a message.
        return { raw, messages: page.filter((m) => !m.isControl), hasMore: page.length === PAGE_SIZE };
    }

    /**
     * The history to open a chat on, and where its unread messages start (null when nothing is).
     *
     * Decided from our read position and the messages themselves, not from the list's unread count
     * alone, which a cold deep link may not have yet: a message from someone else above the read
     * position is unread whatever the count says.
     *
     * Many unread: the window around our read position (`GET .../messages/around/{id}`), decrypted
     * oldest first like any page. It reaches the newest message only when its newer half came back
     * short; otherwise the view is detached and `loadNewer` pages forwards. Otherwise - few unread,
     * no read position, or one the server no longer has (deleted, below a cleared history) - the
     * newest page, paged back a bounded number of times until the first unread is in it.
     *
     * Writes nothing; `current` stops it as soon as the open is superseded.
     */
    private async loadUnreadWindow(
        chatId: string,
        keys: ChatKeys | null | undefined,
        current: () => boolean
    ): Promise<{
        raw: MessageResponse[];
        messages: DecryptedMessage[];
        hasMore: boolean;
        detached: boolean;
        anchor: string | null;
        lastRead: string | null;
        readRows: ParticipantReadState[] | null;
    }> {
        const { lastRead, rows: readRows } = await this.fetchOwnReadMark(chatId);
        const unread = this.chats().find((c) => c.id === chatId)?.unread_count ?? 0;
        const isOwn = (senderId: string) => this.isOwnSender(senderId);
        const superseded = { raw: [], messages: [], hasMore: false, detached: false, anchor: null, lastRead, readRows };
        if (!current()) {
            return superseded;
        }

        if (lastRead !== null && unread > UNREAD_FITS_PAGE) {
            try {
                const { raw, messages: page } = await this.messages_.loadMessages(
                    chatId,
                    PAGE_SIZE,
                    undefined,
                    keys,
                    lastRead
                );
                if (!current()) {
                    return superseded;
                }
                const window = page.filter((m) => !m.isControl);
                const anchor = firstUnreadId(window, lastRead, unread, isOwn);
                if (anchor !== null) {
                    const newer = raw.filter((m) => m._id > lastRead).length;
                    const older = raw.filter((m) => m._id < lastRead).length;
                    const olderCap = PAGE_SIZE - 1 - newer;
                    return {
                        raw,
                        messages: window,
                        hasMore: olderCap > 0 && older >= olderCap,
                        detached: newer >= PAGE_SIZE / 2,
                        anchor,
                        lastRead,
                        readRows,
                    };
                }
            } catch (error) {
                if (!(error instanceof HttpErrorResponse && error.status === 404)) {
                    throw error;
                }
            }
        }

        const latestPage = await this.loadLatestPage(chatId, keys);
        let { messages, hasMore } = latestPage;
        const raw = [...latestPage.raw];
        // Paging back only when the count says there is unread to find above the page: a read position
        // older than it, or (without one) more unread than it holds.
        const reached = () =>
            lastRead !== null
                ? messages.length > 0 && messages[0].id <= lastRead
                : messages.filter((m) => !isOwn(m.senderId)).length >= unread;
        for (
            let pages = 0;
            unread > 0 && hasMore && messages.length > 0 && !reached() && pages < UNREAD_SEEK_PAGES;
            pages += 1
        ) {
            if (!current()) {
                return superseded;
            }
            const older = await this.messages_.loadMessages(chatId, PAGE_SIZE, messages[0].id, keys);
            raw.push(...older.raw);
            messages = [...older.messages.filter((m) => !m.isControl), ...messages];
            hasMore = older.messages.length === PAGE_SIZE;
        }
        return {
            raw,
            messages,
            hasMore,
            detached: false,
            anchor: firstUnreadId(messages, lastRead, unread, isOwn),
            lastRead,
            readRows,
        };
    }

    /**
     * Our own read position in `chatId`: the server's, or the one this session last sent if that is
     * further along (it may still be inside `sendRead`'s debounce). Writes nothing.
     */
    private async fetchOwnReadMark(
        chatId: string
    ): Promise<{ lastRead: string | null; rows: ParticipantReadState[] | null }> {
        let server: string | null = null;
        let rows: ParticipantReadState[] | null = null;
        try {
            rows = await firstValueFrom(this.chatApi.getReadState(chatId));
            const me = this.keyStore.currentIdentity?.userId ?? this.session.user()?.id;
            server = rows.find((row) => row.user_id === me)?.last_read_message_id ?? null;
        } catch {
            // Unknown: the open falls back to counting back from the newest message.
        }
        return { lastRead: laterId(server, this.sentReadMarks.get(chatId) ?? null), rows };
    }

    /**
     * Fill in the parts of a chat that only `GET /chats/{id}` returns, and merge them into the list.
     *
     * The two endpoints are complementary and neither is sufficient alone. The list computes a
     * display title for private chats but returns `participants: []`, because
     * `enrich_chats_with_mongo_data` builds plain dicts with no participants key and Pydantic falls
     * back to the field default. The detail endpoint has the real roster but a NULL title.
     *
     * Without the merge there is no counterpart id for a private chat, so the safety number — the
     * only defence against a substituted key — would have nothing to point at.
     */
    private async hydrateChat(chatId: string, checkMembership = true): Promise<Chat | null> {
        try {
            const detail = await firstValueFrom(this.chatApi.getChat(chatId));

            this.chats.update((list) => {
                const index = list.findIndex((c) => c.id === chatId);
                if (index < 0) {
                    return [...list, detail];
                }

                // The list's resolved values win (title, avatar, preview, unread); the detail adds the roster.
                const merged = mergeChatDetail(list[index], detail);
                return [...list.slice(0, index), merged, ...list.slice(index + 1)];
            });

            this.warmDirectoryFromChats(this.chats());

            // Names for anyone in this chat we cannot already identify. Awaited so the first paint
            // of the conversation has them, rather than showing ids and correcting itself.
            await this.directory.resolveMissing(detail.participants.map((p) => p.user_id));

            // Pins a private chat's counterpart as of the moment it was opened — or raises the
            // membership alarm at once if this chat contradicts the pin, rather than at first send.
            if (checkMembership) {
                await this.checkMembership(chatId);
            }

            return this.chats().find((c) => c.id === chatId) ?? detail;
        } catch {
            return this.chats().find((c) => c.id === chatId) ?? null;
        }
    }

    /**
     * Verify the open chat's roster against its epoch commitment before anyone sends.
     *
     * Until now only a send ran this, so a roster the info panel flagged left the chat itself looking
     * fine with an active composer (docs/ui-states.md: both places must agree). A failure raises the
     * same blocking banner a failed send does. Nothing is claimed when the roster cannot be fetched:
     * that is a missing check, not a passed one, and the send path still runs it.
     */
    private async verifyRosterOnOpen(chatId: string, chat: Chat): Promise<void> {
        try {
            const roster = await firstValueFrom(this.cryptoApi.getRoster(chatId));
            if (this.activeChatId() !== chatId) {
                return;
            }
            if (!rosterMatchesCommitment(roster)) {
                this.memberVerificationError.set(
                    'Member verification failed: the member list does not match the commitment for the current key epoch.'
                );
                this.memberVerificationCode.set('MEMBER_SET_MISMATCH');
                return;
            }
            let participants = this.chats().find((c) => c.id === chatId)?.participants ?? chat.participants;
            if (
                participants.length > 0 &&
                !rosterWithinMembers(
                    roster,
                    participants.map((p) => p.user_id)
                )
            ) {
                // The cached participants may simply be stale (a member added over the socket or by
                // another admin). Re-read them once, as the send path does, before accusing the server.
                // A genuine mismatch survives the refetch and still fails closed.
                const fresh = await this.hydrateChat(chatId, false);
                if (this.activeChatId() !== chatId) {
                    return;
                }
                participants = fresh?.participants ?? participants;
            }
            if (
                participants.length > 0 &&
                !rosterWithinMembers(
                    roster,
                    participants.map((p) => p.user_id)
                )
            ) {
                this.memberVerificationError.set(
                    'Member verification failed: the roster names someone who is not a member of this chat.'
                );
                this.memberVerificationCode.set('MEMBERSHIP_MISMATCH');
            }
        } catch {
            // Could not check; see above.
        }
    }

    /**
     * Fetch the chat's keys, turning encryption on first if it has never been enabled.
     *
     * `POST /chats/private` and `POST /chats/group` do not create a `ChatCryptoSettings` row, so a
     * brand-new chat has no epoch and `GET .../keys` answers 404 CRYPTO_NOT_ENABLED. Enabling on
     * first open is what makes a private chat encrypted from its first message without requiring the
     * creator to have done anything special.
     *
     * A refusal — too many members — is recorded rather than swallowed. Sending stays blocked, which
     * is correct: quietly falling back to plaintext in a chat the user believes is encrypted is the
     * worst outcome available.
     */
    private async ensureEncryptionEnabled(chatId: string): Promise<ChatKeys | null> {
        try {
            return await firstValueFrom(this.cryptoApi.getChatKeys(chatId));
        } catch (error) {
            if (!isCryptoNotEnabled(error)) {
                throw error;
            }
        }

        try {
            await firstValueFrom(this.cryptoApi.enableEncryption(chatId));
        } catch (error) {
            // A race with another device is fine — the row we wanted now exists either way.
            if (isAlreadyEnabled(error)) {
                return firstValueFrom(this.cryptoApi.getChatKeys(chatId));
            }

            if (isEnableForbidden(error)) {
                // A group whose owner has not switched encryption on. Not our failure to report as
                // one: there is nothing here for this user to fix.
                this.encryptionUnavailable.set(
                    'Encryption has not been enabled for this chat. Only its owner can turn it on.'
                );
                return null;
            }

            this.encryptionUnavailable.set(isEncryptionRefused(error) ?? 'Could not enable encryption for this chat.');
            return null;
        }

        return firstValueFrom(this.cryptoApi.getChatKeys(chatId));
    }

    /** Page backwards. ObjectId monotonicity is the ordering key, so the oldest id is the cursor. */
    async loadOlder(): Promise<void> {
        const chatId = this.activeChatId();
        const oldest = this.messages()[0];

        if (!chatId || !oldest || this.messagesLoading()) {
            return;
        }

        this.messagesLoading.set(true);
        try {
            const { raw, messages: page } = await this.messages_.loadMessages(chatId, PAGE_SIZE, oldest.id);
            raw.forEach((message) => this.rawMessages.set(message._id, message));
            const older = page.filter((m) => !m.isControl);
            await this.directory.resolveMissing(authorIdsOf(older));

            this.messages.update((current) => [...older, ...current]);
            this.hasMoreHistory.set(page.length === PAGE_SIZE);
            this.scheduleGrantRetry(chatId);
        } finally {
            this.messagesLoading.set(false);
        }
    }

    /**
     * Verified members of `chatId` whose key changed: those observed changed among the known
     * participants, plus those with an outstanding refusal in this chat. Reactive.
     */
    private keyChangedPeersFor(chatId: string): string[] {
        const me = this.session.user()?.id;
        if (!me) {
            return [];
        }
        const chat = this.chats().find((c) => c.id === chatId);
        const fromObservations = this.keyChange.changedAmong(
            me,
            (chat?.participants ?? []).map((p) => p.user_id).filter((id) => id !== me)
        );
        // Refusals are recorded per chat by the key store when it refuses, so they hold whatever the
        // participant list says — including when it failed to load or omits the member.
        const fromRefusals = this.keyChange.refusedPeers(chatId, me);
        return [...new Set([...fromObservations, ...fromRefusals])];
    }

    /**
     * Tell the key store who may appear in this chat's roster before anything is sealed for it —
     * `MembershipGuardService.register`, which throws `MembershipMismatchError` or
     * `MembershipUnconfirmedError` when it cannot. A private chat's participants are loaded first
     * when they are not (the chat list never carries them); that load skips its own membership check,
     * so the check runs exactly once, here.
     */
    private async ensureMembership(chatId: string, hydrate = true): Promise<void> {
        let chat = this.chats().find((c) => c.id === chatId);
        if (!chat) {
            return;
        }
        if (hydrate && chat.chat_type === 'private' && chat.participants.length === 0) {
            chat = (await this.hydrateChat(chatId, false)) ?? chat;
        }
        this.membership.register(chat, this.adoptGroupMembers);
    }

    /** The participant list a group publish was checked against becomes the one the member list shows. */
    private readonly adoptGroupMembers: GroupMembersSink = (chatId, participants) => {
        this.chats.update((list) => list.map((c) => (c.id === chatId ? { ...c, participants } : c)));
    };

    /**
     * `ensureMembership` outside a send: a contradiction raises the membership alarm for the open
     * chat straight away; an unconfirmed membership is left for the send path to report.
     */
    private async checkMembership(chatId: string): Promise<void> {
        try {
            await this.ensureMembership(chatId, false);
        } catch (error) {
            if (isRosterVerificationFailure(error) && this.activeChatId() === chatId) {
                this.memberVerificationError.set(error.message);
                this.memberVerificationCode.set(error.code);
            }
        }
    }

    /**
     * Send, tracking the outcome as its own state.
     *
     * `MessageService.sendText` already re-encrypts and retries once on EPOCH_STALE — that path is
     * invisible on purpose. Only a failure that survives the retry surfaces, which is what
     * `docs/ui-states.md` asks for.
     */
    async send(
        text: string,
        replyTo?: string,
        attachments?: MessageAttachment[],
        clientMessageId: string = uuidv4(),
        content?: TypedContent,
        /** A retry of a failed row: the same row, in the same place, rather than a new one at the end. */
        resume?: { localId: string; createdAt: string; afterId: string | null; seq: number }
    ): Promise<void> {
        const chatId = this.activeChatId();
        const chat = this.activeChat();
        if (!chatId || !chat || (!content && !text.trim() && !attachments?.length) || this.peerDeleted()) {
            return;
        }
        // A key change already on record blocks before any sealing. `ensureSenderChain` only
        // re-checks the roster when it has no cached chain for the epoch, so a send here would
        // otherwise go out on a chain whose key the substituted device already holds.
        if (this.keyChangedPeers().length > 0) {
            return;
        }
        // Channel posts are signed text; there is no sealed payload to carry a poll or a location.
        if (content && chat.chat_type === 'channel') {
            return;
        }
        // Nor a key for an attachment: files are encrypted for the chat, and a channel has no envelope
        // to hold the key. Sending the post anyway would publish an empty message, so refuse out loud.
        if (attachments?.length && chat.chat_type === 'channel') {
            this.realtimeError.set('Channels cannot carry attachments yet.');
            return;
        }

        // Our own message belongs at the newest end; a jump window does not reach it.
        if (this.detachedFromLatest()) {
            await this.returnToLatest();
        }

        const localId = resume?.localId ?? `local-${uuidv4()}`;
        const row: PendingMessage = {
            localId,
            text,
            createdAt: resume?.createdAt ?? new Date().toISOString(),
            afterId: resume ? resume.afterId : (this.messages().at(-1)?.id ?? null),
            seq: resume ? resume.seq : ++this.pendingSeq,
            status: 'sending',
            rekeyFailure: false,
            clientMessageId,
            replyTo,
            attachments,
            content,
        };
        // A retry puts the row back where it was (nothing about its failure is carried over); a new
        // send goes to the end of the unsent rows.
        this.pending.update((p) =>
            resume && p.some((item) => item.localId === localId)
                ? p.map((item) => (item.localId === localId ? row : item))
                : [...p, row]
        );

        try {
            // Every type, channels included: a private chat re-labelled as a channel would otherwise
            // turn the user's next message into a readable post. `ensureMembership` refuses that.
            await this.ensureMembership(chatId);
            const sent =
                chat.chat_type === 'channel'
                    ? await this.postToChannel(chatId, text, clientMessageId)
                    : await this.messages_.sendText(
                          chatId,
                          text,
                          replyTo,
                          attachments,
                          undefined,
                          clientMessageId,
                          content
                      );

            // Before the pending row goes: the message that replaces it takes over its list identity.
            this.adoptPending(sent._id, localId);
            this.rawMessages.set(sent._id, sent);

            // Bump before recording: bumping clears the preview override, and our own message is one
            // we can always read, so it should end up as the override rather than be wiped by it.
            this.bumpChatPreview(chatId, sent);
            // Which chat and whose message this is comes from here, never from the response: see
            // `MessageService.recordOutgoing`. The key store's id is the one proven at unlock; a send
            // cannot have succeeded without it, so the fallbacks only matter to a stubbed key store.
            const senderId = this.keyStore.currentIdentity?.userId ?? this.session.user()?.id ?? '';
            this.appendDecrypted(this.messages_.recordOutgoing({ chatId, senderId }, sent, text, attachments, content));
        } catch (error) {
            if (this.isPeerDeleted(error)) {
                // Not a failed send to retry: the conversation has become read-only. The draft is
                // dropped from the pending list and the composer's banner explains why.
                this.pending.update((p) => p.filter((item) => item.localId !== localId));
                this.markPeerDeleted(chatId);
                return;
            }

            if (this.isMemberVerificationFailure(error)) {
                // Blocking, not retryable: we refused to hand keys to a roster we cannot verify.
                this.memberVerificationError.set((error as Error).message);
                this.memberVerificationCode.set((error as RosterVerificationError).code);
                this.pending.update((p) => p.filter((item) => item.localId !== localId));
                return;
            }

            if (isMembershipUnconfirmed(error)) {
                // Nothing distributed and nothing known to be wrong: a retryable row that says what
                // actually happened instead of a bare "Send failed.".
                this.pending.update((p) =>
                    p.map((item) =>
                        item.localId === localId
                            ? { ...item, status: 'failed' as const, membershipFailure: true }
                            : item
                    )
                );
                return;
            }

            if (isKeyChanged(error)) {
                // Blocking, and only the user can lift it: a verified member's key changed, so no
                // chain key was handed out. `KeyStoreService` recorded the refusal per chat as it
                // threw, so the block and its banner hold even if the participant list is missing
                // or omits that member.
                //
                // The draft is kept as a failed row, not dropped: retrying now cannot change the
                // answer, but the user's words must survive while they re-compare the number, and
                // Retry goes through once the new number is accepted.
                this.pending.update((p) =>
                    p.map((item) =>
                        item.localId === localId
                            ? { ...item, status: 'failed' as const, keyChangedFailure: true }
                            : item
                    )
                );
                return;
            }

            const waitSeconds = retryAfterSeconds(error);
            if (waitSeconds !== null) {
                // Not a fault in the message: the server wants us slower. Kept as a failed row with
                // its text and idempotency key intact, and a countdown the row renders.
                this.pending.update((p) =>
                    p.map((item) =>
                        item.localId === localId
                            ? { ...item, status: 'failed' as const, rateLimitedUntil: Date.now() + waitSeconds * 1000 }
                            : item
                    )
                );
                this.startRateLimitTicker();
                this.toastSendThrottled(waitSeconds);
                return;
            }

            this.pending.update((p) =>
                p.map((item) =>
                    item.localId === localId
                        ? {
                              ...item,
                              status: 'failed' as const,
                              rekeyFailure: this.looksLikeRekey(error),
                              keyPublishFailure: isRetryLimitExceeded(error),
                              // The server refused this id because it already belongs to different
                              // content. Retrying under it can only be refused again, so the next
                              // attempt gets a fresh one; every other failure keeps its id.
                              clientMessageId: this.isIdempotencyKeyReused(error) ? uuidv4() : item.clientMessageId,
                          }
                        : item
                )
            );
        }
    }

    /**
     * The delivered message `messageId` replaces the pending row `localId`: it takes over the row's
     * list identity (same DOM node, no replayed animation), the row goes, and every row sent after
     * this one - still in flight or failed - is anchored below the new message so it cannot end up
     * above something it was sent after.
     */
    private adoptPending(messageId: string, localId: string): void {
        this.localIdOf.set(messageId, localId);
        this.pending.update((rows) => {
            const mine = rows.find((item) => item.localId === localId);
            return rows
                .filter((item) => item.localId !== localId)
                .map((item) =>
                    mine && item.seq > mine.seq && (item.afterId ?? '') < messageId
                        ? { ...item, afterId: messageId }
                        : item
                );
        });
    }

    /** Wall clock for the failed-send countdown. Only ticks while a rate-limited row exists. */
    readonly now = signal(Date.now());
    private rateLimitTicker: ReturnType<typeof setInterval> | null = null;
    private lastSendThrottleToastAt = 0;

    /** Whole seconds left of the server's requested wait for a pending row; 0 once it has passed. */
    secondsUntilRetry(item: PendingMessage): number {
        return item.rateLimitedUntil ? Math.max(0, Math.ceil((item.rateLimitedUntil - this.now()) / 1000)) : 0;
    }

    private startRateLimitTicker(): void {
        this.now.set(Date.now());
        if (this.rateLimitTicker) {
            return;
        }
        this.rateLimitTicker = setInterval(() => {
            this.now.set(Date.now());
            const waiting = this.pending().some((p) => p.rateLimitedUntil && p.rateLimitedUntil > Date.now());
            if (!waiting && this.rateLimitTicker) {
                clearInterval(this.rateLimitTicker);
                this.rateLimitTicker = null;
            }
        }, 1000);
    }

    /** At most one toast per burst: the rows carry the detail, so later refusals stay quiet. */
    private toastSendThrottled(seconds: number): void {
        const at = Date.now();
        if (at - this.lastSendThrottleToastAt < 10_000) {
            return;
        }
        this.lastSendThrottleToastAt = at;
        this.toast.info(`Sending too fast — retry in ${seconds} s.`);
    }

    /**
     * Toast for a rate-limited edit, delete or reaction. Returns true when `error` was one, so the
     * caller can skip its generic failure wording. Nothing is applied locally before the server
     * answers, so there is no optimistic state to undo.
     */
    notifyRateLimited(error: unknown): boolean {
        const seconds = retryAfterSeconds(error);
        if (seconds === null) {
            return false;
        }
        this.toast.info(`Too many requests — try again in ${seconds} s.`);
        return true;
    }

    async retry(localId: string): Promise<void> {
        const item = this.pending().find((p) => p.localId === localId);
        if (!item) {
            return;
        }

        // Refused outright while sending is blocked: `send` would return early, and removing the row
        // first would silently discard the draft the failed row exists to keep.
        if (!this.canSend()) {
            return;
        }

        // Nothing newer than the place it was sent from: it goes back there. Otherwise the message
        // is a new send in everything but its text and idempotency key, and joins the end.
        const newest = this.messages().at(-1)?.id ?? null;
        const stale = newest !== null && (item.afterId === null || newest > item.afterId);
        if (stale) {
            this.pending.update((p) => p.filter((entry) => entry.localId !== localId));
        }
        await this.send(
            item.text,
            item.replyTo,
            item.attachments,
            item.clientMessageId,
            item.content,
            stale ? undefined : { localId, createdAt: item.createdAt, afterId: item.afterId, seq: item.seq }
        );
    }

    /** Send a poll the user composed. */
    async sendPoll(poll: PollPayload): Promise<void> {
        await this.send('', undefined, undefined, uuidv4(), { kind: 'poll', poll });
    }

    /** Send a location the user confirmed. */
    async sendLocation(location: LocationPayload): Promise<void> {
        await this.send('', undefined, undefined, uuidv4(), { kind: 'location', location });
    }

    /**
     * Cast (or replace) our vote. Throws on failure so the poll card can say so; nothing is
     * counted locally until the server has accepted the control message.
     */
    async votePoll(pollId: string, options: number[]): Promise<void> {
        await this.sendControlMessage({ kind: 'poll_vote', vote: { pollId, options } });
    }

    /** Close a poll. The tally ignores this unless we are its author, so the UI offers it only to them. */
    async closePoll(pollId: string): Promise<void> {
        await this.sendControlMessage({ kind: 'poll_close', close: { pollId } });
    }

    private async sendControlMessage(content: TypedContent): Promise<void> {
        const chatId = this.activeChatId();
        if (!chatId || !this.canSend()) {
            throw new Error('sending is blocked');
        }
        try {
            await this.ensureMembership(chatId);
            const { sent, message } = await this.messages_.sendControl(chatId, content);
            this.polls.ingestSent(sent, message);
        } catch (error) {
            this.noteBlockingRefusal(error);
            throw error;
        }
    }

    /**
     * Raise the roster alarm for a send that has no pending row of its own (vote, edit). A key
     * change needs nothing here: the key store recorded the refusal as it threw.
     */
    private noteBlockingRefusal(error: unknown): void {
        if (isRosterVerificationFailure(error)) {
            this.memberVerificationError.set(error.message);
            this.memberVerificationCode.set(error.code);
        }
    }

    discardPending(localId: string): void {
        this.pending.update((p) => p.filter((entry) => entry.localId !== localId));
    }

    /** Ids picked for a bulk action. Empty means selection mode is off. */
    readonly selectedIds = signal(new Set<string>());

    readonly selectionCount = computed(() => this.selectedIds().size);
    readonly isSelecting = computed(() => this.selectedIds().size > 0);

    /** Only messages we could open can be forwarded — forwarding re-encrypts the plaintext. */
    readonly forwardableCount = computed(() => {
        const picked = this.selectedIds();
        return this.messages().filter((m) => picked.has(m.id) && m.text !== null).length;
    });

    /** Only our own messages can be deleted; the server rejects the rest. */
    readonly deletableCount = computed(() => {
        const picked = this.selectedIds();
        return this.messages().filter((m) => picked.has(m.id) && this.directory.isMe(m.senderId)).length;
    });

    toggleSelected(messageId: string): void {
        this.selectedIds.update((current) => {
            const next = new Set(current);
            if (!next.delete(messageId)) {
                next.add(messageId);
            }
            return next;
        });
    }

    clearSelection(): void {
        this.selectedIds.set(new Set());
    }

    /** Delete every selected message of ours, skipping any that are not. */
    async deleteSelected(): Promise<void> {
        const picked = this.selectedIds();
        const mine = this.messages().filter((m) => picked.has(m.id) && this.directory.isMe(m.senderId));

        for (const message of mine) {
            try {
                if (!(await this.deleteMessage(message.id))) {
                    // Rate limited: stop here and keep the selection, so nothing is lost or hammered.
                    return;
                }
            } catch {
                this.realtimeError.set('Some messages could not be deleted.');
            }
        }

        this.clearSelection();
    }

    /**
     * Forward the selected messages into another chat.
     *
     * Under E2E this can only be a re-send: the originals are sealed to this chat's keys, so relaying
     * the ciphertext would produce something the recipient cannot open. Each message is decrypted
     * here and encrypted afresh for the target.
     *
     * Two consequences the UI has to be honest about. Only messages we could read can go — there is
     * no plaintext to re-seal otherwise. And the copy is signed by **us**, not the original author,
     * so the attribution is a line of text rather than anything a recipient can verify. That is a
     * property of forwarding under E2E, not a shortcut taken here.
     */
    async forwardSelected(targetChatId: string): Promise<number> {
        const picked = this.selectedIds();
        let target = this.chats().find((c) => c.id === targetChatId);

        // The target is usually not the open chat, so its participants may never have been loaded;
        // without them neither the key-change check below nor the member expectation has anything
        // to go on. Loaded without the hydrate's own membership check: it runs once, just below.
        if (target && target.chat_type !== 'channel' && target.participants.length === 0) {
            target = (await this.hydrateChat(targetChatId, false)) ?? target;
        }

        // Membership first, for every target type. Gating it on "not a channel" let a pinned private
        // chat the server re-labels as a channel receive the forward as a readable post.
        try {
            await this.ensureMembership(targetChatId, false);
        } catch (error) {
            this.refuseForward(targetChatId, error);
            return 0;
        }

        // The same block `send` applies to the open chat. A forward is a send into the target, so a
        // verified member there whose key changed must stop it before anything is sealed — the
        // target's cached chain could otherwise carry it to the substituted device. The selection
        // is kept so the user can forward again once the number is reviewed.
        if (this.keyChangedPeersFor(targetChatId).length > 0) {
            this.realtimeError.set(FORWARD_KEY_CHANGED_NOTICE);
            return 0;
        }

        const readable = this.messages()
            .filter((m) => picked.has(m.id) && m.text !== null)
            .sort((a, b) => a.id.localeCompare(b.id));

        let sent = 0;
        for (const message of readable) {
            // Forwarding a forward keeps pointing at whoever wrote it first rather than chaining.
            // The old text prefix stacked a line per hop, which was both noise and wrong: the second
            // hop did not originate with the first forwarder.
            const origin = message.forwardedFrom ?? { user_id: message.senderId, created_at: message.createdAt };

            try {
                if (target?.chat_type === 'channel') {
                    // Channel posts carry no forward metadata, so attribution would be dropped
                    // silently. Sending the text unchanged is honest: it is a post by us, and that is
                    // what the recipient sees.
                    await this.postToChannel(targetChatId, message.text!);
                } else {
                    const forwarded = await this.messages_.sendText(
                        targetChatId,
                        message.text!,
                        undefined,
                        undefined,
                        origin
                    );
                    // Our own plaintext never needs the ratchet; keeping it also gives the target's row
                    // a real preview instead of "Encrypted message" for something we just wrote.
                    const senderId = this.keyStore.currentIdentity?.userId ?? this.session.user()?.id ?? '';
                    this.messages_.recordOutgoing({ chatId: targetChatId, senderId }, forwarded, message.text!);
                    this.bumpChatPreview(targetChatId, forwarded);
                    this.previewFromOpened(targetChatId, forwarded);
                }
                sent += 1;
            } catch (error) {
                // Every later message would be refused the same way, so stop at the first blocking
                // refusal and keep the selection for another try after review.
                if (isKeyChanged(error)) {
                    this.realtimeError.set(FORWARD_KEY_CHANGED_NOTICE);
                    return sent;
                }
                if (isRosterVerificationFailure(error) || isMembershipUnconfirmed(error)) {
                    this.refuseForward(targetChatId, error);
                    return sent;
                }
                this.realtimeError.set('Some messages could not be forwarded.');
            }
        }

        this.clearSelection();
        return sent;
    }

    /** Say why a forward was refused; a roster alarm for the open chat also shows as its banner. */
    private refuseForward(targetChatId: string, error: unknown): void {
        if (isRosterVerificationFailure(error) && this.activeChatId() === targetChatId) {
            this.memberVerificationError.set(error.message);
            this.memberVerificationCode.set(error.code);
        }
        this.realtimeError.set(FORWARD_MEMBERSHIP_NOTICE);
    }

    /**
     * The one way this store publishes a signed, readable channel post. Refuses a chat ever seen as
     * encrypted — pinned as private, or opened as a private chat or group with keys — whatever type it
     * is reported as now: `ensureMembership` already refuses that, and this is the second line, so a
     * future caller that forgets the first cannot publish an encrypted chat's message in the clear.
     */
    private postToChannel(chatId: string, text: string, clientMessageId?: string): Promise<MessageResponse> {
        const was = this.membership.encryptedTypeOf(chatId);
        if (was) {
            return Promise.reject(relabelledAsChannel(was));
        }
        return this.messages_.sendChannelPost(chatId, text, clientMessageId);
    }

    /**
     * The key-changed banner's "Re-check": re-run the open chat's roster check now. A refusal blocks
     * the composer, so no send could ever re-check it — if the peer's key changed again, or the user
     * confirmed the new number elsewhere, the chat would otherwise stay blocked on a stale number.
     * Success lifts the block; a roster that still differs is refused again, on its current number.
     */
    async recheckKeyChange(): Promise<void> {
        const chatId = this.activeChatId();
        if (!chatId) {
            return;
        }
        try {
            await this.ensureMembership(chatId);
            const keys = await firstValueFrom(this.cryptoApi.getChatKeys(chatId));
            await this.keyStore.recheckRoster(chatId, keys.current_epoch);
        } catch (error) {
            if (isKeyChanged(error)) {
                // Still refused; the key store re-recorded it on the number in force now.
                return;
            }
            if (isRosterVerificationFailure(error)) {
                this.memberVerificationError.set(error.message);
                this.memberVerificationCode.set(error.code);
                return;
            }
            // Worded for what happened, as `send` words its failed rows — not a bare "could not".
            this.realtimeError.set(
                isMembershipUnconfirmed(error)
                    ? RECHECK_MEMBERSHIP_NOTICE
                    : isRetryLimitExceeded(error)
                      ? RECHECK_PUBLISH_NOTICE
                      : 'Could not re-check the keys for this chat.'
            );
        }
    }

    /**
     * Edit one of our own messages. Only the sender may, and only in an encrypted chat.
     *
     * `attachments`, when passed, is the composer's current attachment list for this edit session
     * — reflecting whatever was added or removed while editing — and replaces the stored list
     * wholesale. When omitted, the message's existing attachments travel unchanged, which keeps
     * callers that only ever change text (there are none left, but the parameter stays optional)
     * from having to resupply a list they never touched.
     */
    async editMessage(messageId: string, text: string, attachments?: MessageAttachment[]): Promise<void> {
        const chatId = this.activeChatId();
        if (!chatId || !text.trim()) {
            return;
        }
        // An edit is sealed on the same sending chain as a new message, so whatever blocks sending
        // blocks it too — loudly, so the caller can say so instead of the edit silently vanishing.
        if (!this.canSend()) {
            throw new Error('sending is blocked');
        }

        const existing = this.messages().find((m) => m.id === messageId);
        // Only text can be re-sealed from the composer. A poll or location edited this way would
        // silently turn into a text message.
        if (existing && contentOf(existing).kind !== 'text') {
            return;
        }
        let edited: DecryptedMessage;
        try {
            await this.ensureMembership(chatId);
            edited = await this.messages_.editText(
                chatId,
                messageId,
                text.trim(),
                attachments ?? existing?.attachments
            );
        } catch (error) {
            this.noteBlockingRefusal(error);
            throw error;
        }
        this.messages.update((list) => list.map((m) => (m.id === edited.id ? edited : m)));
        this.cachePreview(chatId, [edited]);
    }

    /** Resolves false when the server asked us to slow down: nothing was deleted, a toast says so. */
    async deleteMessage(messageId: string): Promise<boolean> {
        try {
            await firstValueFrom(this.chatApi.deleteMessage(messageId));
        } catch (error) {
            // The message stays exactly where it was; say why and move on.
            if (this.notifyRateLimited(error)) {
                return false;
            }
            throw error;
        }
        this.rememberDeleted(messageId);
        this.polls.forget(messageId);
        this.polls.removeControl(messageId);
        this.messages.update((list) => list.filter((m) => m.id !== messageId));
        return true;
    }

    /**
     * Toggle the caller's reaction: the same emoji again removes it, a different one adds another.
     *
     * The per-message caps are enforced by the API alone and reported here. There is deliberately
     * no client-side pre-check: the server removes an existing reaction before it ever consults a
     * cap, so toggling one off always works, and a local guard counting reactions from a possibly
     * stale message could only get that wrong.
     */
    async react(messageId: string, emoji: string): Promise<void> {
        try {
            const raw = await firstValueFrom(this.chatApi.toggleReaction(messageId, emoji));
            this.applyMeta(raw);
        } catch (error) {
            if (this.notifyRateLimited(error)) {
                return;
            }
            this.realtimeError.set(this.reactErrorMessage(error));
        }
    }

    private reactErrorMessage(error: unknown): string {
        const code =
            error instanceof HttpErrorResponse && typeof error.error?.error_code === 'string'
                ? error.error.error_code
                : null;
        if (code === 'REACTION_LIMIT_REACHED') {
            return 'You can add at most 3 reactions to a message. Remove one of yours first.';
        }
        if (code === 'REACTION_EMOJI_LIMIT_REACHED') {
            return 'This message already has the maximum of 20 different reactions. Pick one of the existing ones.';
        }
        return 'Could not react to that message.';
    }

    /** Explicit removal — used by the "remove your reaction" affordance rather than the toggle. */
    async unreact(messageId: string, emoji: string): Promise<void> {
        try {
            const raw = await firstValueFrom(this.chatApi.removeReaction(messageId, emoji));
            this.applyMeta(raw);
        } catch (error) {
            if (this.notifyRateLimited(error)) {
                return;
            }
            this.realtimeError.set('Could not remove that reaction.');
        }
    }

    /**
     * Pin a message. `canPinMessages` is the UX gate; `PIN_FORBIDDEN`/`PIN_LIMIT_REACHED` from the
     * API are the real one and are surfaced here rather than swallowed.
     */
    async pinMessage(messageId: string): Promise<void> {
        try {
            const raw = await firstValueFrom(this.chatApi.pinMessage(messageId));
            this.applyMeta(raw);
            await this.loadPinned(raw.chat_id);
        } catch (error) {
            this.realtimeError.set(this.pinErrorMessage(error));
        }
    }

    async unpinMessage(messageId: string): Promise<void> {
        try {
            const raw = await firstValueFrom(this.chatApi.unpinMessage(messageId));
            this.applyMeta(raw);
            await this.loadPinned(raw.chat_id);
        } catch {
            this.realtimeError.set('Could not unpin that message.');
        }
    }

    private pinErrorMessage(error: unknown): string {
        const code =
            error instanceof HttpErrorResponse && typeof error.error?.error_code === 'string'
                ? error.error.error_code
                : null;
        if (code === 'PIN_LIMIT_REACHED') {
            return 'This chat already has the maximum number of pinned messages. Unpin one first.';
        }
        if (code === 'PIN_FORBIDDEN') {
            return 'You do not have permission to pin messages in this chat.';
        }
        return 'Could not pin that message.';
    }

    /** Mute this chat until a future timestamp, or unmute by passing `null`. */
    async setMuted(chatId: string, mutedUntil: string | null): Promise<boolean> {
        try {
            const result = await firstValueFrom(this.chatApi.muteChat(chatId, mutedUntil));
            this.chats.update((list) =>
                list.map((c) =>
                    c.id === chatId
                        ? {
                              ...c,
                              muted_until: result.muted_until,
                              is_muted: result.muted_until !== null && new Date(result.muted_until) > new Date(),
                          }
                        : c
                )
            );
            return true;
        } catch {
            this.realtimeError.set('Could not update mute for this chat.');
            return false;
        }
    }

    private patchChat(chatId: string, patch: Partial<Chat>): void {
        this.chats.update((list) => list.map((c) => (c.id === chatId ? { ...c, ...patch } : c)));
    }

    /**
     * Pin or unpin a chat in this user's own list.
     *
     * Applied optimistically and rolled back on failure: the row jumps at once, and a refusal (the
     * five-pin limit above all) puts it back with a reason rather than leaving a pin that is not
     * there on the server.
     */
    async setPinned(chatId: string, pinned: boolean): Promise<void> {
        const before = this.chats().find((c) => c.id === chatId);
        if (!before) {
            return;
        }
        const flight = this.enter(this.pinFlights, chatId, {
            is_pinned: before.is_pinned ?? false,
            pinned_at: before.pinned_at ?? null,
            pin_position: before.pin_position ?? null,
        });

        // A new pin goes to the END of the block (the server's rule), so the row lands where it will stay.
        this.patchChat(chatId, {
            is_pinned: pinned,
            pinned_at: pinned ? new Date().toISOString() : null,
            pin_position: pinned ? this.nextPinPosition(chatId) : null,
        });
        try {
            const result = await firstValueFrom(this.chatApi.pinChat(chatId, pinned));
            if (flight.isLatest()) {
                this.patchChat(chatId, {
                    is_pinned: pinned,
                    pinned_at: result.pinned_at,
                    pin_position: pinned ? (result.pin_position ?? this.chatById(chatId)?.pin_position ?? null) : null,
                });
            }
        } catch (error) {
            // A failure of an earlier toggle must not undo a later one that is still in flight or
            // already succeeded; only the latest request owns the rollback, to the state from
            // before the FIRST toggle.
            if (!flight.isLatest()) {
                return;
            }
            this.patchChat(chatId, flight.snapshot);
            const code = error instanceof HttpErrorResponse ? error.error?.error_code : undefined;
            this.toast.error(
                code === 'PINNED_CHAT_LIMIT'
                    ? 'You can pin up to 5 chats. Unpin one first.'
                    : pinned
                      ? 'Could not pin that chat.'
                      : 'Could not unpin that chat.'
            );
        } finally {
            flight.leave();
        }
    }

    /**
     * One in-flight mutation record per chat and field. `snapshot` is taken before the first toggle
     * and kept until none is outstanding; `isLatest` says whether this call is still the newest.
     */
    private readonly pinFlights = new Map<
        string,
        FlightState<{ is_pinned: boolean; pinned_at: string | null; pin_position: number | null }>
    >();
    private readonly unreadFlights = new Map<string, FlightState<{ marked_unread: boolean }>>();
    private readonly archiveFlights = new Map<string, FlightState<{ is_archived: boolean }>>();

    /** Reorder requests currently outstanding; while one is, echoes of the order are ignored. */
    private reorderInFlight = 0;
    private reorderSeq = 0;

    private chatById(chatId: string): Chat | undefined {
        return this.chats().find((c) => c.id === chatId);
    }

    /** One past the last pinned position, counting archived pins (they keep their slot). */
    private nextPinPosition(excluding: string): number {
        const positions = this.chats()
            .filter((c) => c.is_pinned === true && c.id !== excluding)
            .map((c) => c.pin_position)
            .filter((p): p is number => typeof p === 'number');
        return positions.length > 0 ? Math.max(...positions) + 1 : 0;
    }

    /**
     * Archive or unarchive a chat in this user's own list.
     *
     * Optimistic like pinning: the row leaves the list at once, and any failure puts it back, reloads
     * the list (so what is shown is what the server holds) and says so. Archiving offers an Undo,
     * because a row vanishing from under the pointer is easy to do by accident.
     */
    async setArchived(chatId: string, archived: boolean): Promise<boolean> {
        const before = this.chatById(chatId);
        if (!before) {
            return false;
        }
        if ((before.is_archived ?? false) === archived && !this.archiveFlights.has(chatId)) {
            return true;
        }
        const flight = this.enter(this.archiveFlights, chatId, { is_archived: before.is_archived ?? false });

        this.patchChat(chatId, { is_archived: archived });
        try {
            const result = await firstValueFrom(
                archived ? this.chatApi.archiveChat(chatId) : this.chatApi.unarchiveChat(chatId)
            );
            if (flight.isLatest()) {
                this.patchChat(chatId, { is_archived: result.is_archived });
                if (archived) {
                    this.toast.info('Chat archived', {
                        label: 'Undo',
                        run: () => void this.setArchived(chatId, false),
                    });
                }
            }
            return true;
        } catch {
            if (flight.isLatest()) {
                this.patchChat(chatId, flight.snapshot);
                this.toast.error(archived ? 'Could not archive that chat.' : 'Could not unarchive that chat.');
                void this.loadChats();
            }
            return false;
        } finally {
            flight.leave();
        }
    }

    /** A `chat_archive_changed` echo from another of this user's devices. Equal to what we hold: ignored. */
    private onArchiveChanged(chatId: unknown, archived: unknown): void {
        if (typeof chatId !== 'string' || typeof archived !== 'boolean') {
            return;
        }
        const current = this.chatById(chatId);
        if (!current) {
            void this.loadChats();
            return;
        }
        // Our own request is outstanding: its answer is the authority, not an echo of it.
        if (this.archiveFlights.has(chatId) || (current.is_archived ?? false) === archived) {
            return;
        }
        this.patchChat(chatId, { is_archived: archived });
    }

    /**
     * Put the pinned chats in a new order. `visibleOrder` is the order of the pinned chats the user is
     * looking at; pinned chats they are not (archived, or outside the open view) keep their slots, and
     * the FULL order is what is sent, because that is what the server replaces.
     *
     * Applied at once and rolled back on any failure with a reload, a 409 (the view was stale) included.
     */
    async reorderPinned(visibleOrder: readonly string[]): Promise<boolean> {
        const full = pinnedIdsInOrder(this.chats());
        const next = mergeVisibleOrder(full, visibleOrder);
        if (next === null || sameOrder(full, next)) {
            return next !== null;
        }

        const snapshot = new Map(this.chats().map((c) => [c.id, c.pin_position ?? null]));
        this.applyPinOrder(next);
        const seq = ++this.reorderSeq;
        this.reorderInFlight += 1;
        try {
            const result = await firstValueFrom(this.chatApi.setPinnedOrder(next));
            if (seq === this.reorderSeq && Array.isArray(result?.chat_ids)) {
                this.applyPinOrder(result.chat_ids);
            }
            return true;
        } catch (error) {
            if (seq === this.reorderSeq) {
                this.chats.update((list) =>
                    list.map((c) => (snapshot.has(c.id) ? { ...c, pin_position: snapshot.get(c.id)! } : c))
                );
                const code = error instanceof HttpErrorResponse ? error.error?.error_code : undefined;
                this.toast.error(
                    code === 'PINNED_ORDER_MISMATCH'
                        ? 'Your pinned chats changed on another device. The list was refreshed, try again.'
                        : 'Could not reorder your pinned chats.'
                );
                void this.loadChats();
            }
            return false;
        } finally {
            this.reorderInFlight -= 1;
        }
    }

    /** Positions 0..n-1 in `order`; every chat the order does not name is not pinned. */
    private applyPinOrder(order: readonly string[]): void {
        const position = new Map(order.map((id, index) => [id, index]));
        this.chats.update((list) =>
            list.map((c) => {
                const index = position.get(c.id);
                if (index === undefined) {
                    return c.is_pinned || c.pin_position != null
                        ? { ...c, is_pinned: false, pinned_at: null, pin_position: null }
                        : c;
                }
                return {
                    ...c,
                    is_pinned: true,
                    pinned_at: c.pinned_at ?? new Date().toISOString(),
                    pin_position: index,
                };
            })
        );
    }

    /** `pinned_order_changed`: the full order, top first. Ours already (or our own request is out): ignored. */
    private onPinnedOrderChanged(raw: unknown): void {
        if (!Array.isArray(raw) || !raw.every((id) => typeof id === 'string')) {
            return;
        }
        const order = raw as string[];
        if (this.reorderInFlight > 0 || this.pinFlights.size > 0) {
            return;
        }
        if (sameOrder(pinnedIdsInOrder(this.chats()), order)) {
            return;
        }
        const known = new Set(this.chats().map((c) => c.id));
        this.applyPinOrder(order.filter((id) => known.has(id)));
        if (order.some((id) => !known.has(id))) {
            void this.loadChats();
        }
    }

    private enter<T>(registry: Map<string, FlightState<T>>, chatId: string, snapshot: T) {
        let state = registry.get(chatId);
        if (!state) {
            state = { snapshot, count: 0, seq: 0 };
            registry.set(chatId, state);
        }
        state.count += 1;
        const mine = ++state.seq;
        const current = state;
        return {
            snapshot: current.snapshot,
            isLatest: () => current.seq === mine,
            leave: () => {
                current.count -= 1;
                if (current.count === 0 && registry.get(chatId) === current) {
                    registry.delete(chatId);
                }
            },
        };
    }

    /** Flag a chat as unread (or clear the flag) without touching the read position. */
    async setMarkedUnread(chatId: string, marked: boolean): Promise<void> {
        const before = this.chats().find((c) => c.id === chatId);
        if (!before) {
            return;
        }
        const flight = this.enter(this.unreadFlights, chatId, { marked_unread: before.marked_unread ?? false });

        this.patchChat(chatId, { marked_unread: marked });
        try {
            const result = await firstValueFrom(this.chatApi.markChatUnread(chatId, marked));
            if (flight.isLatest()) {
                this.patchChat(chatId, { marked_unread: result.marked_unread });
            }
        } catch {
            if (flight.isLatest()) {
                this.patchChat(chatId, flight.snapshot);
                this.toast.error(marked ? 'Could not mark that chat as unread.' : 'Could not mark that chat as read.');
            }
        } finally {
            flight.leave();
        }
    }

    /**
     * Clear this user's view of a chat. Others keep their history; the server records a floor for
     * the caller only, and the same floor arrives on the caller's other devices as a `chat_updated`.
     */
    async clearHistory(chatId: string): Promise<boolean> {
        try {
            const result = await firstValueFrom(this.chatApi.clearHistory(chatId));
            this.applyHistoryFloor(chatId, result.history_start_message_id);
            return true;
        } catch {
            this.toast.error('Could not clear the history of that chat.');
            return false;
        }
    }

    /** Leave a group or channel; the chat disappears from this user's list. */
    async leaveChat(chatId: string): Promise<boolean> {
        try {
            await firstValueFrom(this.chatApi.leaveChat(chatId));
            this.onChatDeleted(chatId);
            return true;
        } catch (error) {
            const code = error instanceof HttpErrorResponse ? error.error?.error_code : undefined;
            this.toast.error(
                code === 'OWNER_CANNOT_LEAVE'
                    ? 'Transfer ownership before leaving, or delete the chat.'
                    : 'Could not leave that chat.'
            );
            return false;
        }
    }

    /** Delete a group or channel for everyone. Owner only; the server refuses anyone else. */
    async deleteChat(chatId: string): Promise<boolean> {
        try {
            await firstValueFrom(this.chatApi.deleteChat(chatId));
            this.onChatDeleted(chatId);
            return true;
        } catch {
            this.toast.error('Could not delete that chat.');
            return false;
        }
    }

    /**
     * `chat_updated` payloads addressed to this user's own devices. Returns true when the payload
     * was one of them (and so needs no refetch).
     */
    private applyOwnArrangement(chatId: string | null, payload: Record<string, unknown> | undefined): boolean {
        if (!chatId || !payload) {
            return false;
        }
        let handled = false;
        if (typeof payload['pinned'] === 'boolean') {
            const pinned = payload['pinned'];
            const pinnedAt = typeof payload['pinned_at'] === 'string' ? payload['pinned_at'] : null;
            const current = this.chats().find((c) => c.id === chatId);
            // While our own request is outstanding its response is the authority; an echo is either
            // that same change or an older one. Otherwise last writer wins by pin time, so a stale
            // pin cannot overwrite a newer one. (An unpin carries no time and is always applied.)
            const stale =
                this.pinFlights.has(chatId) ||
                (pinned &&
                    pinnedAt !== null &&
                    !!current?.pinned_at &&
                    Date.parse(pinnedAt) < Date.parse(current.pinned_at));
            if (!stale) {
                this.patchChat(chatId, {
                    is_pinned: pinned,
                    pinned_at: pinned ? (pinnedAt ?? new Date().toISOString()) : null,
                    // The authoritative position follows in `pinned_order_changed`; until then a new
                    // pin sits at the end of the block, where the server puts it.
                    pin_position: pinned ? (current?.pin_position ?? this.nextPinPosition(chatId)) : null,
                });
            }
            handled = true;
        }
        if (typeof payload['marked_unread'] === 'boolean') {
            if (!this.unreadFlights.has(chatId)) {
                this.patchChat(chatId, { marked_unread: payload['marked_unread'] });
            }
            handled = true;
        }
        if (payload['history_cleared'] === true) {
            const floor = payload['floor'];
            this.applyHistoryFloor(chatId, typeof floor === 'string' ? floor : null);
            handled = true;
        }
        return handled;
    }

    /** Hide everything at or before `floor` from this user's view of the chat. */
    private applyHistoryFloor(chatId: string, floor: string | null): void {
        if (floor === null) {
            return;
        }
        this.chats.update((list) =>
            list.map((c) =>
                c.id === chatId
                    ? {
                          ...c,
                          unread_count: 0,
                          marked_unread: false,
                          last_message: c.last_message && c.last_message._id > floor ? c.last_message : null,
                      }
                    : c
            )
        );
        this.previewOverrides.update((map) => {
            const next = new Map(map);
            next.delete(chatId);
            return next;
        });

        if (this.activeChatId() === chatId) {
            this.messages.update((list) => list.filter((m) => m.id > floor));
            this.pinnedMessages.update((list) => list.filter((m) => m.id > floor));
            for (const id of [...this.rawMessages.keys()]) {
                if (id <= floor) {
                    this.rawMessages.delete(id);
                }
            }
            this.hasMoreHistory.set(false);
        }
    }

    /** Refresh the pinned-messages list for one chat, decrypting through the usual cache. */
    private async loadPinned(chatId: string): Promise<void> {
        try {
            const raw = await firstValueFrom(this.chatApi.getPinnedMessages(chatId));
            const decrypted: DecryptedMessage[] = [];
            for (const message of raw) {
                decrypted.push(await this.messages_.decrypt(chatId, message));
            }
            this.pinnedMessages.set(decrypted);
        } catch {
            this.pinnedMessages.set([]);
        }
    }

    /** Refresh the read-state map for one chat. */
    private async loadReadState(chatId: string): Promise<void> {
        try {
            const rows = await firstValueFrom(this.chatApi.getReadState(chatId));
            this.readState.set(
                new Map(rows.map((row: ParticipantReadState) => [row.user_id, row.last_read_message_id]))
            );
            if (chatId === this.activeChatId()) {
                // Another device may have read further; nothing at or below that needs sending again.
                const me = this.keyStore.currentIdentity?.userId ?? this.session.user()?.id;
                const own = rows.find((row) => row.user_id === me)?.last_read_message_id ?? null;
                this.activeReadMark.update((mark) => laterId(mark, own));
            }
        } catch {
            this.readState.set(new Map());
        }
    }

    /**
     * A participant's own read mark genuinely advanced — the server gates this broadcast on that,
     * so every arrival here is real progress, never a no-op re-announcement.
     */
    private onReadReceipt(chatId: string | null, userId: string | null, payload: Record<string, unknown>): void {
        if (!chatId || !userId || chatId !== this.activeChatId()) {
            return;
        }

        const lastReadId = payload['last_read_message_id'];
        if (typeof lastReadId !== 'string') {
            return;
        }

        this.readState.update((map) => {
            const next = new Map(map);
            next.set(userId, lastReadId);
            return next;
        });
    }

    /**
     * How many of the chat's other participants have read up to `message`, derived from
     * `readState`.
     *
     * ObjectId strings sort correctly under plain `>=` only when both sides are the same case and
     * length — `GET /chats/{id}/read-state` and the `message_read` broadcast both carry the
     * canonical lowercase-hex form the server now guarantees, and message ids come from the same
     * Mongo documents, so the comparison is safe here without re-canonicalizing.
     */
    readReceipt(message: DecryptedMessage): MessageReadReceipt | null {
        const chat = this.activeChat();
        const me = this.session.user()?.id;
        if (!chat || !me) {
            return null;
        }

        const others = chat.participants.filter((p) => p.user_id !== me);
        if (others.length === 0) {
            return null;
        }

        const state = this.readState();
        const readCount = others.filter((p) => {
            const lastRead = state.get(p.user_id);
            return lastRead != null && lastRead >= message.id;
        }).length;

        return { readCount, total: others.length };
    }

    /**
     * Apply a reaction/pin change returned by our own request, without re-decrypting the message.
     *
     * `MessageService.patchMeta` updates the plaintext cache in place; this mirrors that onto the
     * signal the conversation renders, and onto the raw cache retries read from.
     */
    private applyMeta(raw: MessageResponse): void {
        this.rawMessages.set(raw._id, raw);
        const patched = this.messages_.patchMeta(raw);
        if (patched) {
            this.messages.update((list) => list.map((m) => (m.id === patched.id ? patched : m)));
        }
        this.pinnedMessages.update((list) => list.map((m) => (m.id === raw._id ? (patched ?? m) : m)));
    }

    /** A reaction or pin changed elsewhere — patch the message in place if we hold it. */
    private onMessageMetaChanged(chatId: string | null, payload: Record<string, unknown>): void {
        const raw = payload as unknown as MessageResponse;
        if (!chatId || !raw?._id || chatId !== this.activeChatId()) {
            return;
        }
        this.applyMeta(raw);
    }

    /** Retry key ingestion for a chat — the usual cure for a screen full of `no_key`. */
    async refreshKeys(): Promise<void> {
        const chatId = this.activeChatId();
        if (!chatId) {
            return;
        }

        this.memberVerificationError.set(null);
        this.memberVerificationCode.set(null);
        // The newest page, as before: a key refresh must not move the reader to the unread divider.
        await this.openChat(chatId, true);
    }

    /**
     * Make `no_key` actually resolve on its own, as the UI says it does.
     *
     * A sender mints a fresh chain whenever their in-memory state is gone — after a reload, or when
     * an epoch opens — and publishes it as a new distribution. Their next message carries a `skid` we
     * hold no chain for, so it decrypts to `no_key`, and nothing on the socket announces the new
     * grant. Only pulling it fixes that, which is why the state used to persist until a reload
     * happened to refetch the keys.
     *
     * Retries are bounded and backed off: if a sender genuinely has not wrapped for us yet, no amount
     * of polling will conjure a grant, and a tight loop would just hammer the endpoint.
     */
    private scheduleGrantRetry(chatId: string, attempt = 0): void {
        if (attempt >= GRANT_RETRY_DELAYS.length || !this.messages().some((m) => m.status === 'no_key')) {
            return;
        }

        if (this.grantRetryTimer) {
            clearTimeout(this.grantRetryTimer);
        }

        this.grantRetryTimer = setTimeout(async () => {
            this.grantRetryTimer = null;

            if (this.activeChatId() !== chatId) {
                return;
            }

            try {
                await this.messages_.refreshGrants(chatId);
                await this.redecryptUnreadable(chatId);
            } catch {
                // Offline or a transient failure; the next attempt covers it.
            }

            this.scheduleGrantRetry(chatId, attempt + 1);
        }, GRANT_RETRY_DELAYS[attempt]);
    }

    /** Re-run decryption for messages we could not open, using ciphertext we already hold. */
    private async redecryptUnreadable(chatId: string): Promise<void> {
        // Oldest first. A receiver chain only moves forward, so retrying out of order would consume a
        // later index and make every earlier message permanently unopenable. Message ids are
        // ObjectIds, which sort chronologically — the same ordering key the backend paginates on.
        const stuck = this.messages()
            .filter((m) => m.status === 'no_key' || m.status === 'failed')
            .sort((a, b) => a.id.localeCompare(b.id));

        if (stuck.length === 0) {
            return;
        }

        const reopened = new Map<string, DecryptedMessage>();
        for (const message of stuck) {
            const raw = this.rawMessages.get(message.id);
            if (!raw) {
                continue;
            }

            const retried = await this.messages_.decrypt(chatId, raw);
            if (retried.status !== message.status) {
                reopened.set(message.id, retried);
            }
        }

        if (reopened.size === 0) {
            return;
        }

        this.messages.update((list) => list.map((m) => reopened.get(m.id) ?? m));

        const newest = this.messages().at(-1);
        if (newest) {
            this.cachePreview(chatId, [newest]);
        }
    }

    /**
     * The one-line summary in the chat list.
     *
     * Under E2E a preview is only available when we hold the sender's chain, which in practice means
     * the chat has been opened. Saying so is the point: a blank row would read as "no messages".
     */
    preview(chat: Chat): ChatPreview {
        const override = this.previewOverrides().get(chat.id);
        if (override) {
            return override;
        }

        const last = chat.last_message;
        if (!last) {
            return { text: 'No messages yet', readable: true };
        }

        switch (last.content_format) {
            case 'channel_signed_v1':
                // Readable by design — channels are signed, not encrypted.
                return { text: last.channel_post?.content ?? '', readable: true };
            case 'legacy_plaintext':
                return { text: last.encrypted_content ?? '', readable: true };
            case 'legacy_rsa':
                return { text: 'Unreadable legacy message', readable: false };
            default:
                return { text: 'Encrypted message', readable: false };
        }
    }

    private cachePreview(chatId: string, decrypted: DecryptedMessage[]): void {
        const newest = decrypted.at(-1);
        if (!newest) {
            return;
        }

        this.previewOverrides.update((map) => {
            const next = new Map(map);
            const readable = readablePreviewText(newest);
            next.set(chatId, {
                text: readable ?? this.unreadableLabel(newest),
                readable: readable !== null,
            });
            return next;
        });
    }

    private unreadableLabel(message: DecryptedMessage): string {
        switch (message.status) {
            case 'no_key':
                return 'Waiting for keys';
            case 'legacy':
                return 'Unreadable legacy message';
            case 'failed':
                return 'Could not be decrypted';
            default:
                return 'Encrypted message';
        }
    }

    sendTyping(typing: boolean): void {
        const chatId = this.activeChatId();
        if (chatId) {
            this.ws.sendTyping(chatId, typing);
        }
    }

    /**
     * Opening a chat clears the manual "unread" flag - and only that. The read position moves as
     * messages are actually seen (`markReadUpTo`), never on open.
     */
    private async clearManualUnread(chatId: string): Promise<void> {
        const flagged = this.chats().find((c) => c.id === chatId)?.marked_unread === true;

        // Cleared by the server's answer, never assumed locally; the call is idempotent.
        if (flagged) {
            await this.setMarkedUnread(chatId, false);
        }
    }

    private async onIncomingMessage(chatId: string | null, payload: Record<string, unknown>): Promise<void> {
        const raw = payload as unknown as MessageResponse;
        if (!chatId || !raw?._id || this.deletedIds.has(raw._id)) {
            return;
        }

        // A vote or close is bookkeeping, not conversation: it must never reach the message list,
        // the sidebar preview, or the unread badge. Only the open chat's polls care about it.
        if (raw.is_control) {
            if (chatId === this.activeChatId()) {
                await this.polls.ingest(chatId, raw);
            }
            return;
        }

        this.bumpChatPreview(chatId, raw);
        const active = chatId === this.activeChatId();

        // Our own message (the echo of a forward into this chat, or a send from another device) is
        // never unread. In a closed chat, if its plaintext is already held, it also gives the row a
        // real preview.
        if (this.isOwnMessage(raw)) {
            if (!active) {
                this.previewFromOpened(chatId, raw);
                return;
            }
        } else if (!this.countedUnread.has(raw._id) && !(active && this.alreadySeen(raw._id))) {
            // Unread until it is seen - in the open chat too, where it is what the "to latest"
            // button counts. The view marks it read once it is actually on screen. A replayed event
            // must not count twice.
            this.countedUnread.add(raw._id);
            if (this.countedUnread.size > 2000) {
                this.countedUnread.delete(this.countedUnread.values().next().value as string);
            }
            this.chats.update((list) =>
                list.map((c) => (c.id === chatId ? { ...c, unread_count: c.unread_count + 1 } : c))
            );
        }

        // Viewing an old window: appending would leave a hole between it and the newest message. It is
        // fetched when paging forward reaches it, or with the rest when the user returns to the latest.
        if (!active) {
            return;
        }
        if (this.detachedFromLatest()) {
            if (this.heldArrivals.length < 1000 && !this.heldArrivals.some((held) => held._id === raw._id)) {
                this.heldArrivals.push(raw);
            }
            return;
        }

        this.rawMessages.set(raw._id, raw);

        const decrypted = await this.messages_.decrypt(chatId, raw);
        // Our own send, echoed back before the HTTP response: the idempotency key says which row it
        // is. Giving it that row's list identity here - in the same synchronous block that swaps the
        // row for the message - means the response arriving later changes nothing, instead of
        // re-keying the row and rebuilding its DOM node (which replayed the enter animation).
        const echoOf = raw.client_message_id
            ? this.pending().find((row) => row.clientMessageId === raw.client_message_id)
            : undefined;
        if (echoOf) {
            this.adoptPending(raw._id, echoOf.localId);
        }
        this.appendDecrypted(decrypted);
        // A forward names someone who may never have been in a roster we loaded.
        void this.directory.resolveMissing(authorIdsOf([decrypted]));

        // The common no_key case: the sender re-published a chain and this is their first message on
        // it. Pull the new grant rather than leaving the bubble stuck until the user reloads.
        if (decrypted.status === 'no_key') {
            this.scheduleGrantRetry(chatId);
        }
    }

    /**
     * Insert a message in history order, ignoring one we already hold.
     *
     * Both halves matter. Deduplication: the same message can arrive twice — once over the socket
     * and once from a history fetch after a reconnect — and appending blindly would render it
     * twice.
     *
     * Ordering: this used to append at the end, so the list followed *arrival* order rather than
     * history order. Fan-out is per-user across N Redis publishes, and a client that reconnects
     * mid-conversation interleaves socket traffic with a fetched page, so arrival order is not
     * reliably send order. Message ids are ObjectIds, which are monotonic and therefore sort
     * lexicographically in creation order — the same key the server pages and orders by, so the
     * two never disagree.
     */
    private appendDecrypted(message: DecryptedMessage): void {
        if (this.deletedIds.has(message.id)) {
            return;
        }
        // Marked live only when it is really new: a duplicate already on screen must not be handed
        // the enter animation after the fact.
        if (!this.messages().some((m) => m.id === message.id)) {
            this.liveIds.update((ids) => new Set(ids).add(message.id));
        }
        this.messages.update((list) => {
            if (list.some((m) => m.id === message.id)) {
                return list;
            }

            const at = list.findIndex((m) => m.id > message.id);
            return at === -1 ? [...list, message] : [...list.slice(0, at), message, ...list.slice(at)];
        });

        this.cachePreview(message.chatId, [message]);
    }

    /**
     * A message was edited elsewhere.
     *
     * The edit is sealed under a **fresh** chain index — the server rejects reuse, because repeating
     * a message key would repeat a (key, nonce) pair. So this is a new index to open, not a re-read of
     * one already consumed, and it must not go through the plaintext cache keyed on the old content.
     *
     * The event itself is unauthenticated: only the envelope inside it can prove anything. So the
     * edit is opened *first* (`MessageService.decryptEdit`), and the message on screen - and the
     * ciphertext kept for it - is replaced only if that succeeded. A forged or unreadable "edit"
     * leaves the existing rendering untouched instead of turning an opened message into `failed`.
     */
    private async onMessageEdited(chatId: string | null, payload: Record<string, unknown>): Promise<void> {
        const raw = payload as unknown as MessageResponse;
        if (!chatId || !raw?._id || raw.is_control || chatId !== this.activeChatId() || this.deletedIds.has(raw._id)) {
            return;
        }

        let outcome = await this.messages_.decryptEdit(chatId, raw);
        if (!outcome.replaced && outcome.missingKey) {
            // Sealed on a chain we do not hold yet (the sender re-keyed or reloaded before editing).
            // The old content stays up; fetch grants once and try again rather than lose the edit.
            try {
                await this.messages_.refreshGrants(chatId);
                outcome = await this.messages_.decryptEdit(chatId, raw);
            } catch {
                // Offline or a transient failure: the previous rendering stands.
            }
        }
        if (!outcome.replaced || this.deletedIds.has(raw._id) || chatId !== this.activeChatId()) {
            return;
        }

        const decrypted = outcome.message;
        this.rawMessages.set(raw._id, raw);
        this.messages.update((list) => list.map((m) => (m.id === decrypted.id ? decrypted : m)));

        if (decrypted.status === 'no_key') {
            this.scheduleGrantRetry(chatId);
        }
    }

    /** The socket rejected something we sent. Surfaced rather than dropped on the floor. */
    private onServerError(payload: Record<string, unknown>): void {
        // Rate limiting of typing/read frames is the server shedding load we should not have sent;
        // the frames are throttled client-side, so a stray one is not worth an alarm.
        if (payload['error_code'] === 'RATE_LIMITED' || payload['code'] === 'RATE_LIMITED') {
            return;
        }
        const message = payload['message'] ?? payload['detail'];
        this.realtimeError.set(typeof message === 'string' ? message : 'The server rejected a realtime request.');
    }

    /**
     * `messages_purged`: everything one sender wrote in a chat is gone (their account was deleted
     * with the "delete my messages" choice). The open conversation drops those messages at once; the
     * chat list is re-read because the preview, the unread count and the order may all have changed.
     * A purge is by sender, so the ids are not known and cannot be remembered the way single deletions
     * are; a later page load simply no longer returns them.
     */
    private onMessagesPurged(chatId: string | null, payload: Record<string, unknown> | undefined): void {
        const senderId = payload?.['sender_id'];
        const target = chatId ?? (typeof payload?.['chat_id'] === 'string' ? payload['chat_id'] : null);
        if (typeof senderId !== 'string' || !target) {
            return;
        }
        if (this.activeChatId() === target) {
            const gone = new Set<string>();
            for (const message of [...this.messages(), ...this.pinnedMessages()]) {
                if (message.senderId === senderId) {
                    gone.add(message.id);
                }
            }
            for (const id of gone) {
                this.polls.forget(id);
                this.polls.removeControl(id);
                this.rawMessages.delete(id);
            }
            this.messages.update((list) => list.filter((m) => m.senderId !== senderId));
            this.pinnedMessages.update((list) => list.filter((m) => m.senderId !== senderId));
        }
        this.previewOverrides.update((map) => {
            if (!map.has(target)) {
                return map;
            }
            const next = new Map(map);
            next.delete(target);
            return next;
        });
        void this.loadChats();
    }

    private onMessageDeleted(payload: Record<string, unknown>): void {
        const id = payload['message_id'];
        if (typeof id === 'string') {
            this.rememberDeleted(id);
            this.polls.forget(id);
            this.polls.removeControl(id);
            this.messages.update((list) => list.filter((m) => m.id !== id));
        }
    }

    /**
     * A membership change opened a new epoch.
     *
     * The chat is re-keyed by re-reading its keys: our cached sender chain belongs to the closed
     * epoch, and the server will reject anything sealed under it.
     */
    private onEpochStarted(chatId: string | null): void {
        if (!chatId || chatId !== this.activeChatId()) {
            return;
        }

        this.isRekeying.set(true);
        void this.refreshKeys().finally(() => {
            if (this.rekeyTimer) {
                clearTimeout(this.rekeyTimer);
            }
            // Held briefly so the notice is legible rather than a flicker.
            this.rekeyTimer = setTimeout(() => this.isRekeying.set(false), 1500);
        });
    }

    private setTyping(chatId: string | null, userId: string | null, typing: boolean): void {
        if (!userId || chatId !== this.activeChatId()) {
            return;
        }

        this.typingUserIds.update((ids) => {
            const without = ids.filter((id) => id !== userId);
            return typing ? [...without, userId] : without;
        });
    }

    private setPresence(userId: string | null, online: boolean): void {
        if (!userId) {
            return;
        }

        this.onlineUserIds.update((ids) => {
            const without = ids.filter((id) => id !== userId);
            return online ? [...without, userId] : without;
        });
    }

    private isOwnMessage(raw: MessageResponse): boolean {
        const me = this.keyStore.currentIdentity?.userId ?? this.session.user()?.id;
        return !!me && raw.sender_id === me;
    }

    /**
     * Give a chat-list row the text of its newest message when this session already holds it.
     *
     * Only what was opened or sent here: `peekOpened` never runs the ratchet, so nothing is spent and
     * a message we cannot read still shows the sealed placeholder.
     */
    private previewFromOpened(chatId: string, raw: MessageResponse): void {
        const opened = this.messages_.peekOpened(chatId, raw._id);
        if (opened) {
            this.cachePreview(chatId, [opened]);
        }
    }

    private bumpChatPreview(chatId: string, raw: MessageResponse): void {
        // The override holds the newest message we actually decrypted. A newer one has just arrived
        // that we have not, so the override is now stale — and leaving it in place is worse than
        // having none, because the row would show old text beside an unread badge, claiming the new
        // message says something it does not. Dropping it falls back to the sealed placeholder,
        // which is the truth: we hold no key for this one yet.
        this.previewOverrides.update((map) => {
            if (!map.has(chatId)) {
                return map;
            }
            const next = new Map(map);
            next.delete(chatId);
            return next;
        });

        this.chats.update((list) => {
            const index = list.findIndex((c) => c.id === chatId);
            if (index < 0) {
                return list;
            }

            const updated = { ...list[index], last_message: raw, updated_at: raw.created_at };
            return [updated, ...list.slice(0, index), ...list.slice(index + 1)];
        });
    }

    /**
     * Matched by type, not by message prefix.
     *
     * This tested `message.startsWith('Member set verification failed')`. When a second refusal
     * was added — a binding signature that does not verify, which is the *stronger* evidence of
     * a substituted key — its message started differently, so the match quietly stopped firing:
     * sending was not blocked and the banner never appeared, for the one failure that matters
     * most. A type cannot drift away from the thing that throws it.
     */
    private isMemberVerificationFailure(error: unknown): boolean {
        return isRosterVerificationFailure(error);
    }

    private isPeerDeleted(error: unknown): boolean {
        return error instanceof HttpErrorResponse && error.status === 409 && error.error?.error_code === 'PEER_DELETED';
    }

    private isIdempotencyKeyReused(error: unknown): boolean {
        return (
            error instanceof HttpErrorResponse &&
            error.status === 409 &&
            error.error?.error_code === 'IDEMPOTENCY_KEY_REUSED'
        );
    }

    private looksLikeRekey(error: unknown): boolean {
        // MessageService already re-encrypted and retried once, so an epoch error reaching here
        // means the chat re-keyed twice mid-send. That is the one case worth surfacing.
        return error instanceof HttpErrorResponse && error.status === 409 && error.error?.error_code === 'EPOCH_STALE';
    }
}
