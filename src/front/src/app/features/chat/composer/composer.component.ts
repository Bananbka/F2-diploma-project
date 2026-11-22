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
    viewChild,
} from '@angular/core';
import {
    ChartBar,
    Check,
    FileText,
    Film,
    LucideAngularModule,
    MapPin,
    Mic,
    MicOff,
    Paperclip,
    Plus,
    RefreshCw,
    Send,
    ShieldAlert,
    Smile,
    Trash2,
    UserX,
    X,
} from 'lucide-angular';
import { firstValueFrom } from 'rxjs';

import { computeWaveformPeaks } from '../../../core/audio/waveform';
import { encryptAttachment } from '../../../core/crypto/attachment-crypto';
import { AttachmentKind, MessageAttachment } from '../../../core/models/crypto.model';
import { LocationPayload, PollPayload } from '../../../core/models/message-payload';
import { Sticker as StickerModel } from '../../../core/models/sticker.model';
import { ChatPanelStoreService, ComposerBridge } from '../../../core/services/chat-panel-store.service';
import { PickerRecentsService } from '../../../core/services/picker-recents.service';
import { ProfileApiService } from '../../../core/services/profile-api.service';
import { VoiceRecorderService } from '../../../core/services/voice-recorder.service';
import {
    applyEmoji,
    EmojiQuery,
    EmojiSuggestion,
    exactShortcode,
    findEmojiQuery,
    loadEmojiSearchData,
    MAX_SUGGESTIONS,
    searchEmoji,
} from '../../../shared/emoji/emoji-autocomplete';
import type { EmojiSearchRow } from '../../../shared/emoji/emoji-search-data';
import { TwemojiPipe } from '../../../shared/emoji/twemoji.pipe';
import { readMediaSize } from '../../../shared/utils/image-meta';
import { isTouchPrimary } from '../../../shared/utils/touch';
import { LocationDialogComponent } from '../location-dialog/location-dialog.component';
import { PollDialogComponent } from '../poll-dialog/poll-dialog.component';

/** What the composer hands over. Attachments travel with the message, not separately. */
export interface ComposedMessage {
    text: string;
    attachments: MessageAttachment[];
}

/** Why a channel composer has no attach, voice or sticker controls. */
export const CHANNEL_ATTACHMENT_NOTICE = 'Channels cannot carry attachments yet.';

/** Shown next to the mic when the browser will no longer ask: only the user can lift the block. */
export const MIC_SETTINGS_HINT =
    "Allow the microphone for this site in your browser's site settings, then click again.";
export const MIC_NOT_FOUND_HINT = 'No microphone found.';
export const MIC_BUSY_HINT = 'Microphone is busy. Close the other app using it, then click again.';
/** How long the anchored hint stays before dismissing itself. */
const MIC_HINT_MS = 7000;

/** Below this width the composer is the phone layout: one rounded field, one action button. */
const COMPACT_QUERY = '(width < 48rem)';

const NAVIGATION_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);

/** A staged attachment plus the local-only preview url, kept apart from the wire shape. */
interface StagedAttachment {
    file: MessageAttachment;
    /** `URL.createObjectURL` on the *original*, unencrypted bytes — revoked on removal/destroy. */
    previewUrl: string | null;
}

function inferKind(mimeType: string): AttachmentKind {
    if (mimeType === 'image/gif') {
        return 'gif';
    }
    if (mimeType.startsWith('image/')) {
        return 'image';
    }
    if (mimeType.startsWith('video/')) {
        return 'video';
    }
    if (mimeType.startsWith('audio/')) {
        return 'audio';
    }
    return 'file';
}

/** Strip geometry, in px: a finger-sized option, the gap, the strip's own padding plus border, and its
 *  inset from the composer's edges on the phone layout. */
const OPTION_SIZE = 44;
const OPTION_GAP = 2;
const STRIP_CHROME = 10;
const STRIP_INSET = 16;
const MIN_SUGGESTIONS = 4;

@Component({
    selector: 'app-composer',
    imports: [LucideAngularModule, PollDialogComponent, LocationDialogComponent, TwemojiPipe],
    templateUrl: './composer.component.html',
    styleUrl: './composer.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: {
        '(document:mousedown)': 'onDocumentMouseDown($event)',
        '(document:keydown.escape)': 'onDocumentEscape()',
        '[class.is-compact]': 'compact()',
    },
})
export class ComposerComponent {
    private readonly profileApi = inject(ProfileApiService);
    private readonly destroyRef = inject(DestroyRef);
    private readonly voiceRecorder = inject(VoiceRecorderService);
    private readonly panel = inject(ChatPanelStoreService);
    private readonly recents = inject(PickerRecentsService);

    /** False while the member set cannot be verified — sending is refused, not merely discouraged. */
    readonly canSend = input(true);
    readonly blockedReason = input<string | null>(null);
    /**
     * The block is a read-only conversation (the other party deleted their account) rather than a
     * security fault. Rendered as a neutral notice, not the red alarm reserved for a member set
     * that failed verification.
     */
    readonly readOnly = input(false);
    readonly rekeying = input(false);
    readonly placeholder = input('Message…');
    /** Pre-fills the box when an existing message is being edited. */
    readonly initialText = input('');
    /**
     * Pre-populates the staged list when editing an existing message. `PUT /messages/{id}` now
     * accepts an `attachments` field, so these behave exactly like freshly staged attachments:
     * removable, and more can be added alongside them before the edit is submitted.
     */
    readonly initialAttachments = input<MessageAttachment[]>([]);
    readonly editing = input(false);
    /** Polls and locations travel in sealed payloads; a channel's signed posts cannot carry them. */
    readonly richContent = input(true);

    readonly submitted = output<ComposedMessage>();
    readonly typing = output<boolean>();
    readonly pollSubmitted = output<PollPayload>();
    readonly locationSubmitted = output<LocationPayload>();

    /** The poll/location menu, and which dialog (if any) it opened. */
    readonly moreOpen = signal(false);
    /** The phone's single attachment menu (file, poll, location) behind the paperclip. */
    readonly attachOpen = signal(false);
    /** The phone layout. Follows the viewport; writable so a spec can pin it either way. */
    readonly compact = signal(typeof matchMedia === 'function' && matchMedia(COMPACT_QUERY).matches);
    readonly dialog = signal<'poll' | 'location' | null>(null);

    readonly text = signal('');
    readonly staged = signal<StagedAttachment[]>([]);
    readonly uploading = signal(false);
    readonly uploadError = signal<string | null>(null);
    readonly dragOver = signal(false);

    readonly micError = signal<string | null>(null);
    /** The browser's own word on the microphone permission; null while unknown or unsupported. */
    readonly micPermission = signal<PermissionState | null>(null);
    /** The last attempt was refused. Covers browsers without the Permissions API, and a dismissed prompt. */
    private readonly micRefused = signal(false);
    /** The short anchored hint beside the mic; never a banner. */
    readonly micHint = signal<string | null>(null);
    readonly micBlocked = computed(() => {
        const state = this.micPermission();
        return state === 'denied' || (state !== 'granted' && this.micRefused());
    });
    readonly micLabel = computed(() =>
        this.micBlocked() ? 'Microphone blocked. Click to try again' : 'Record a voice message'
    );

    /** The `:name` strip. Empty while closed. */
    readonly suggestions = signal<EmojiSuggestion[]>([]);
    readonly activeSuggestion = signal(0);
    readonly suggestionsOpen = computed(() => this.suggestions().length > 0);
    /** The composer's own width, kept current by a ResizeObserver; the strip is laid out against it. */
    private readonly hostWidth = signal(0);
    /** How many options fit in the strip's room without sideways scrolling: at least 4, at most 8. */
    readonly suggestionSlots = computed(() => {
        const width = this.hostWidth();
        if (width <= 0) {
            return MAX_SUGGESTIONS;
        }
        const room = width - STRIP_INSET - STRIP_CHROME;
        const fit = Math.floor((room + OPTION_GAP) / (OPTION_SIZE + OPTION_GAP));
        return Math.max(MIN_SUGGESTIONS, Math.min(MAX_SUGGESTIONS, fit));
    });
    /** The ranked suggestions that are actually drawn, in ranking order. */
    readonly shownSuggestions = computed(() => this.suggestions().slice(0, this.suggestionSlots()));
    readonly recordingElapsedMs = signal(0);
    readonly confirmingRecording = signal(false);
    /** True from the tap on the mic through to `voiceRecorder.start()` resolving (or failing) —
     *  mirrors the service's own `starting` flag, but at the button level: the async gap between
     *  the click and `recordingState()` actually flipping to `'recording'` is exactly the window
     *  a real double-tap lands in, and the service-side guard alone only stops a second real
     *  acquisition, not a second `startElapsedTimer()` call from this component. */
    readonly startingRecording = signal(false);
    readonly recordingAmplitude = this.voiceRecorder.currentAmplitude;
    /** True from the tap on the mic through to the upload finishing — kept true past `stop()`
     *  resolving so the recording row does not flash back to the idle composer mid-upload. */
    readonly showRecordingRow = computed(
        () => this.voiceRecorder.recordingState() === 'recording' || this.confirmingRecording()
    );

    /**
     * Why text/stickers cannot be put into the composer right now, or null when they can.
     *
     * The single source for the smiley button here and for the side panel's picker (through the
     * bridge), so the two surfaces cannot drift apart: a guard added once applies to both.
     */
    readonly unavailableReason = computed<string | null>(() => {
        if (!this.canSend()) {
            return this.readOnly()
                ? (this.blockedReason() ?? 'This conversation is read-only.')
                : (this.blockedReason() ?? 'Sending is blocked.');
        }
        if (this.editing()) {
            return 'Finish or cancel editing the message first.';
        }
        if (this.showRecordingRow()) {
            return 'Finish the voice message first.';
        }
        return null;
    });

    /** Whether the side panel is currently showing the emoji/sticker picker. */
    readonly pickerOpen = computed(() => this.panel.open() && this.panel.view() === 'picker');

    /** Something to send: text or a staged attachment. Decides whether Send or the mic holds the slot. */
    readonly hasContent = computed(() => this.text().trim().length > 0 || this.staged().length > 0);

    private readonly bridge: ComposerBridge = {
        unavailableReason: this.unavailableReason,
        insertEmoji: (emoji) => this.insertEmoji(emoji),
        sendSticker: (sticker) => this.sendSticker(sticker),
    };

    private readonly area = viewChild<ElementRef<HTMLTextAreaElement>>('area');
    private readonly fileInput = viewChild<ElementRef<HTMLInputElement>>('fileInput');
    private typingActive = false;
    private typingTimer: ReturnType<typeof setTimeout> | null = null;
    private recordingTimer: ReturnType<typeof setInterval> | null = null;
    private recordingStartedAt = 0;
    private permissionStatus: PermissionStatus | null = null;
    private hintTimer: ReturnType<typeof setTimeout> | null = null;
    private disposed = false;
    private readonly onPermissionChange = (): void => {
        if (this.permissionStatus) {
            this.applyMicPermission(this.permissionStatus.state);
        }
    };

    private searchRows: readonly EmojiSearchRow[] | null = null;
    private suggestionRange: EmojiQuery | null = null;
    /** `start:query` of a strip closed with Esc, so it does not reopen until the text changes. */
    private dismissedKey: string | null = null;
    private suggestionToken = 0;

    constructor() {
        const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
        if (typeof ResizeObserver !== 'undefined') {
            const observer = new ResizeObserver(() => this.hostWidth.set(host.clientWidth));
            observer.observe(host);
            this.destroyRef.onDestroy(() => observer.disconnect());
        }
        // Only when it actually changes: writing on every render would fight the user's typing.
        effect(() => {
            const text = this.initialText();
            const attachments = this.initialAttachments();
            untracked(() => {
                this.text.set(text);
                const element = this.area()?.nativeElement;
                if (element) {
                    element.value = text;
                    element.focus();
                }

                this.revokeStaged(this.staged());
                this.staged.set(attachments.map((file) => ({ file, previewUrl: null })));
            });
        });

        this.panel.registerComposer(this.bridge);
        this.destroyRef.onDestroy(() => this.panel.unregisterComposer(this.bridge));

        this.destroyRef.onDestroy(() => this.revokeStaged(this.staged()));
        // The recorder is a root-scoped service, so it outlives this component — if the chat is
        // switched away from mid-recording, this instance is destroyed with no `stop()`/`cancel()`
        // ever called, and the mic would otherwise stay captured.
        this.destroyRef.onDestroy(() => this.cleanup('all'));
        this.watchMicPermission();
        this.watchCompact();

        // The recorder can also be cancelled from outside this component's own buttons — e.g.
        // `ChatViewComponent.startEdit()` cancels an in-progress recording before switching the
        // composer into edit mode. Watch the service's own state rather than relying on every
        // caller to also stop this timer, or it keeps ticking against a recording that no longer
        // exists.
        effect(() => {
            if (this.voiceRecorder.recordingState() !== 'recording') {
                untracked(() => this.stopElapsedTimer());
            }
        });
    }

    readonly sendIcon = Send;
    readonly paperclipIcon = Paperclip;
    readonly refreshIcon = RefreshCw;
    readonly shieldAlertIcon = ShieldAlert;
    readonly userXIcon = UserX;
    readonly filmIcon = Film;
    readonly closeIcon = X;
    readonly smileIcon = Smile;
    readonly micIcon = Mic;
    readonly micOffIcon = MicOff;
    readonly trashIcon = Trash2;
    readonly checkIcon = Check;
    readonly plusIcon = Plus;
    readonly fileIcon = FileText;
    readonly pollIcon = ChartBar;
    readonly mapPinIcon = MapPin;

    onInput(value: string): void {
        this.text.set(value);
        this.autoGrow();
        this.pingTyping();
        void this.refreshSuggestions(true);
    }

    /** The caret moved without typing (click, Home/End, ...): the query under it may have changed. */
    onCaretMoved(event?: KeyboardEvent): void {
        if (event && this.suggestionsOpen() && NAVIGATION_KEYS.has(event.key)) {
            return;
        }
        void this.refreshSuggestions(false);
    }

    onKeydown(event: KeyboardEvent): void {
        if (this.suggestionsOpen() && !event.isComposing && this.handleSuggestionKey(event)) {
            return;
        }
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            this.send();
        }
    }

    onFilePicked(event: Event): void {
        const input = event.target as HTMLInputElement;
        void this.stageFiles(input.files);
        input.value = '';
    }

    onDragOver(event: DragEvent): void {
        event.preventDefault();
        this.dragOver.set(true);
    }

    onDragLeave(event: DragEvent): void {
        event.preventDefault();
        this.dragOver.set(false);
    }

    onDrop(event: DragEvent): void {
        event.preventDefault();
        this.dragOver.set(false);
        void this.stageFiles(event.dataTransfer?.files ?? null);
    }

    onPaste(event: ClipboardEvent): void {
        const files = event.clipboardData?.files;
        if (files && files.length > 0) {
            void this.stageFiles(files);
        }
    }

    /**
     * Encrypt and upload every file, staging it as soon as its own upload resolves.
     *
     * Uploaded ahead of the send because the message references the object by URL. Note the server
     * reaps unreferenced blobs after 24 hours, so a file staged and never sent does not linger.
     */
    async stageFiles(files: FileList | File[] | null): Promise<void> {
        if (!files || files.length === 0) {
            return;
        }
        // Dropped or pasted files reach here without going through the (absent) attach button.
        if (!this.richContent()) {
            this.uploadError.set(CHANNEL_ATTACHMENT_NOTICE);
            return;
        }

        this.uploading.set(true);
        this.uploadError.set(null);

        try {
            for (const file of Array.from(files)) {
                await this.stageOne(file);
            }
        } catch {
            this.uploadError.set('Could not upload that file.');
        } finally {
            this.uploading.set(false);
        }
    }

    private async stageOne(file: File): Promise<void> {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const { blob, key } = await encryptAttachment(bytes);

        const kind = inferKind(file.type);
        // The preview is built from the original, unencrypted bytes — never the encrypted blob,
        // which would just render as noise.
        const previewUrl = kind === 'image' || kind === 'gif' || kind === 'video' ? URL.createObjectURL(file) : null;

        const uploaded = await firstValueFrom(
            this.profileApi.upload(new Blob([blob as BufferSource]), 'message', file.name)
        );

        // The upload is an opaque ciphertext, so the server records it as application/octet-stream. The
        // descriptor carries what the file really is, and its pixel size, so every client can type it and
        // reserve its box before decrypting. Both are display metadata outside the sealed envelope
        // (docs/crypto-spec-v1.md section 4.5), not part of the signed or encrypted payload.
        const size = kind === 'image' || kind === 'gif' || kind === 'video' ? await readMediaSize(file) : null;
        const staged: StagedAttachment = {
            file: {
                ...uploaded,
                content_type: file.type || uploaded.content_type,
                kind,
                ...(size ?? {}),
                decryptionKey: key,
            },
            previewUrl,
        };

        this.staged.update((list) => [...list, staged]);
    }

    removeAttachment(url: string): void {
        this.staged.update((list) => {
            const match = list.find((entry) => entry.file.url === url);
            if (match) {
                this.revokeStaged([match]);
            }
            return list.filter((entry) => entry.file.url !== url);
        });
    }

    send(): void {
        const value = this.text().trim();
        const attachments = this.staged().map((entry) => entry.file);
        if ((!value && attachments.length === 0) || !this.canSend()) {
            return;
        }
        // A channel's signed post has no envelope to carry an attachment key; refuse here as well as
        // by not offering the controls, so a drop or paste that slipped past cannot send a bare post.
        if (attachments.length > 0 && !this.richContent()) {
            this.uploadError.set(CHANNEL_ATTACHMENT_NOTICE);
            return;
        }

        this.submitted.emit({ text: value, attachments });
        this.text.set('');
        this.revokeStaged(this.staged());
        this.staged.set([]);
        this.stopTyping();
        this.closeSuggestions(false);

        const element = this.area()?.nativeElement;
        if (element) {
            element.value = '';
            element.style.height = 'auto';
        }
    }

    readableSize(bytes: number): string {
        if (bytes < 1024) {
            return `${bytes} B`;
        }
        if (bytes < 1024 * 1024) {
            return `${Math.round(bytes / 1024)} KB`;
        }
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }

    openFilePicker(): void {
        if (!this.richContent()) {
            return;
        }
        this.fileInput()?.nativeElement.click();
    }

    /** The paperclip: a menu on a phone, the file picker itself on a wide screen. */
    onAttachClick(): void {
        if (!this.richContent() || !this.canSend() || this.uploading()) {
            this.attachOpen.set(false);
            return;
        }
        if (this.compact()) {
            this.moreOpen.set(false);
            this.attachOpen.update((open) => !open);
            return;
        }
        this.openFilePicker();
    }

    /** The menu's File entry. Allowed while editing, like the desktop paperclip: an edit may carry attachments. */
    pickFile(): void {
        this.attachOpen.set(false);
        if (!this.canSend() || this.uploading()) {
            return;
        }
        this.openFilePicker();
    }

    private watchCompact(): void {
        if (typeof matchMedia !== 'function') {
            return;
        }
        const media = matchMedia(COMPACT_QUERY);
        const onChange = (event: MediaQueryListEvent): void => {
            this.compact.set(event.matches);
            if (!event.matches) {
                this.attachOpen.set(false);
            }
        };
        media.addEventListener('change', onChange);
        this.destroyRef.onDestroy(() => media.removeEventListener('change', onChange));
    }

    /** The "+" menu. Refused for the same reasons as the smiley: one guard, `unavailableReason`. */
    toggleMore(): void {
        if (this.unavailableReason() !== null || !this.richContent()) {
            this.moreOpen.set(false);
            return;
        }
        this.moreOpen.update((open) => !open);
    }

    openDialog(kind: 'poll' | 'location'): void {
        this.moreOpen.set(false);
        this.attachOpen.set(false);
        if (this.unavailableReason() !== null || !this.richContent()) {
            return;
        }
        this.dialog.set(kind);
    }

    closeDialog(): void {
        this.dialog.set(null);
    }

    /** The guard is checked again at submit: the state may have changed while the dialog was open. */
    submitPoll(poll: PollPayload): boolean {
        if (this.unavailableReason() !== null || !this.richContent()) {
            return false;
        }
        this.pollSubmitted.emit(poll);
        this.dialog.set(null);
        return true;
    }

    submitLocation(location: LocationPayload): boolean {
        if (this.unavailableReason() !== null || !this.richContent()) {
            return false;
        }
        this.locationSubmitted.emit(location);
        this.dialog.set(null);
        return true;
    }

    onDocumentMouseDown(event: MouseEvent): void {
        const target = event.target as HTMLElement;
        if (this.micHint() && !target.closest('.mic-trigger, .mic-hint')) {
            this.dismissMicHint();
        }
        if (this.suggestionsOpen() && !target.closest('.emoji-strip, textarea')) {
            this.closeSuggestions(true);
        }
        if (this.moreOpen() && !target.closest('.more-wrap')) {
            this.moreOpen.set(false);
        }
        if (this.attachOpen() && !target.closest('.attach-wrap')) {
            this.attachOpen.set(false);
        }
    }

    onDocumentEscape(): void {
        this.dismissMicHint();
        this.attachOpen.set(false);
    }

    /** The smiley: toggles the side panel on the emoji/sticker picker. Refused when composing is not possible. */
    togglePicker(): void {
        if (this.unavailableReason() !== null) {
            return;
        }
        // Opening the picker on a touch screen swaps the keyboard for it, as every messenger does: both
        // at once would leave the picker behind the keyboard or the message list squeezed to nothing.
        if (!this.pickerOpen() && isTouchPrimary()) {
            this.area()?.nativeElement.blur();
        }
        this.panel.togglePicker();
    }

    /**
     * A sticker sends immediately on pick, with no staging step: unlike a file attachment, which
     * waits in the composer until Enter/Send. It carries no `decryptionKey`: stickers are public
     * images in the sticker bucket, never sealed, so nothing downstream needs to decrypt them.
     */
    /** Used by the side panel through the bridge. Returns whether the sticker was actually sent. */
    sendSticker(sticker: StickerModel): boolean {
        // A sticker carries no `decryptionKey` by design, and `editMessage` rejects attachments
        // without one. The smiley is disabled while editing, but guard here too: nothing
        // should route a sticker into an edit and lose the user's in-progress draft.
        if (this.unavailableReason() !== null) {
            return false;
        }
        // A sticker is an attachment, which a channel post cannot carry.
        if (!this.richContent()) {
            this.uploadError.set(CHANNEL_ATTACHMENT_NOTICE);
            return false;
        }

        this.submitted.emit({
            text: '',
            attachments: [
                {
                    url: sticker.image_url,
                    name: sticker.emoji || 'sticker',
                    size: 0,
                    content_type: 'image/webp',
                    kind: 'sticker',
                },
            ],
        });
        return true;
    }

    /**
     * Insert an emoji at the caret, replacing any selection, and put the caret after it.
     *
     * The textarea keeps its `selectionStart`/`selectionEnd` while blurred, so clicking the picker
     * (which takes focus) does not lose the position. The text signal is the source of truth and
     * the element is written to as well, because the `[value]` binding only re-applies when the
     * signal changes and would otherwise leave the caret at the end.
     */
    insertEmoji(emoji: string): boolean {
        if (this.unavailableReason() !== null || !emoji) {
            return false;
        }

        const element = this.area()?.nativeElement;
        const current = this.text();
        const length = current.length;
        const start = Math.min(element?.selectionStart ?? length, length);
        const end = Math.min(Math.max(element?.selectionEnd ?? start, start), length);

        const next = current.slice(0, start) + emoji + current.slice(end);
        const caret = start + emoji.length;
        this.text.set(next);

        if (element) {
            element.value = next;
            element.setSelectionRange(caret, caret);
            // With the picker docked under the composer on a phone, focusing the field would raise the
            // keyboard on top of the very picker being tapped; the caret is kept without it.
            if (!(this.pickerOpen() && isTouchPrimary())) {
                element.focus();
            }
        }

        this.autoGrow();
        this.pingTyping();
        return true;
    }

    /**
     * Tapping the mic button — morphs the composer row into the recording UI on success.
     *
     * After a refusal the icon carries the state and a tap simply asks again. When the browser will
     * no longer show its prompt, `getUserMedia` rejects at once and the short hint says where to
     * lift the block; a dismissed prompt (state `prompt`) needs no hint, the next tap just re-asks.
     */
    async startRecording(): Promise<void> {
        if (!this.canSend() || this.editing() || this.startingRecording() || !this.richContent()) {
            return;
        }

        this.startingRecording.set(true);
        this.micError.set(null);
        this.dismissMicHint();
        try {
            await this.voiceRecorder.start();
            this.micRefused.set(false);
            this.startElapsedTimer();
        } catch {
            // The service cleans up after a failed start; releasing here too keeps this path safe
            // even if that guarantee ever regresses.
            this.cleanup('recording');
            this.explainMicFailure();
        } finally {
            this.startingRecording.set(false);
        }
    }

    private explainMicFailure(): void {
        switch (this.voiceRecorder.lastFailure()) {
            case 'denied':
                this.micRefused.set(true);
                if (this.micPermission() !== 'prompt') {
                    this.showMicHint(MIC_SETTINGS_HINT);
                }
                break;
            case 'not-found':
                this.showMicHint(MIC_NOT_FOUND_HINT);
                break;
            case 'busy':
                this.showMicHint(MIC_BUSY_HINT);
                break;
            default:
                this.micError.set('Could not start recording on this device.');
        }
    }

    private showMicHint(message: string): void {
        this.clearHintTimer();
        this.micHint.set(message);
        this.hintTimer = setTimeout(() => this.dismissMicHint(), MIC_HINT_MS);
    }

    dismissMicHint(): void {
        this.clearHintTimer();
        if (this.micHint() !== null) {
            this.micHint.set(null);
        }
    }

    private clearHintTimer(): void {
        if (this.hintTimer) {
            clearTimeout(this.hintTimer);
            this.hintTimer = null;
        }
    }

    /**
     * Follow the browser's microphone permission, so the icon reflects a block (or its lifting in
     * the site settings) without a failed attempt. Browsers without the Permissions API, or without
     * the `microphone` name, throw or reject: the last `getUserMedia` error stands in for it.
     */
    private watchMicPermission(): void {
        try {
            const query = navigator.permissions?.query({ name: 'microphone' as PermissionName });
            void query?.then(
                (status) => {
                    if (this.disposed) {
                        return;
                    }
                    this.permissionStatus = status;
                    status.addEventListener('change', this.onPermissionChange);
                    this.applyMicPermission(status.state);
                },
                () => undefined
            );
        } catch {
            // Unsupported: fall back to the last getUserMedia error.
        }
    }

    private applyMicPermission(state: PermissionState): void {
        this.micPermission.set(state);
        if (state !== 'denied') {
            this.micRefused.set(false);
        }
        if (state === 'granted') {
            this.dismissMicHint();
        }
    }

    /**
     * The one release path for everything this component acquires: the elapsed timer, the recorder
     * and its stream (through the service), and, on destroy, the permission subscription and the
     * hint timer. Called on a failed start and on destroy alike, so no exit path has its own copy.
     */
    private cleanup(scope: 'recording' | 'all'): void {
        this.stopElapsedTimer();
        this.voiceRecorder.forceRelease();
        if (scope === 'all') {
            this.disposed = true;
            this.permissionStatus?.removeEventListener('change', this.onPermissionChange);
            this.permissionStatus = null;
            this.clearHintTimer();
            this.suggestionToken += 1;
        }
    }

    /** Discard the recording in progress and return to the normal composer row. */
    cancelRecording(): void {
        this.voiceRecorder.cancel();
        this.stopElapsedTimer();
    }

    /**
     * The confirm button IS the send action for a voice note — there is no staging step, the same
     * way a sticker sends immediately on pick.
     */
    async confirmRecording(): Promise<void> {
        if (!this.richContent()) {
            this.voiceRecorder.cancel();
            this.stopElapsedTimer();
            return;
        }
        // Mirrors the guard in `sendSticker()`: the mic button is disabled while `editing()` is
        // already true, but the reverse ordering — start recording, then start editing a different
        // message while it's still in flight — is not blocked at the point where editing begins, so
        // this is the last line of defense against silently routing a voice note into an edit.
        if (this.editing()) {
            this.micError.set("Can't send a voice note while editing a message.");
            this.voiceRecorder.cancel();
            this.stopElapsedTimer();
            return;
        }

        this.confirmingRecording.set(true);
        try {
            const { blob, durationMs } = await this.voiceRecorder.stop();
            this.stopElapsedTimer();

            // Waveform runs on the plaintext bytes — there is no decoding ciphertext as audio.
            const arrayBuffer = await blob.arrayBuffer();
            const waveform = await computeWaveformPeaks(arrayBuffer);
            const { blob: encryptedBlob, key } = await encryptAttachment(new Uint8Array(arrayBuffer));

            const uploaded = await firstValueFrom(
                this.profileApi.upload(
                    new Blob([encryptedBlob as BufferSource]),
                    'message',
                    `voice-message.${this.extensionForMime(blob.type)}`
                )
            );

            this.submitted.emit({
                text: '',
                attachments: [
                    {
                        ...uploaded,
                        kind: 'audio',
                        duration_ms: Math.round(durationMs),
                        waveform,
                        decryptionKey: key,
                    },
                ],
            });
        } catch {
            this.micError.set('Could not send the voice message.');
        } finally {
            this.confirmingRecording.set(false);
        }
    }

    formattedRecordingTime(): string {
        const totalSeconds = Math.floor(this.recordingElapsedMs() / 1000);
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return `${minutes}:${seconds.toString().padStart(2, '0')}`;
    }

    private extensionForMime(mimeType: string): string {
        if (mimeType.includes('ogg')) {
            return 'ogg';
        }
        if (mimeType.includes('mp4')) {
            return 'mp4';
        }
        return 'webm';
    }

    private startElapsedTimer(): void {
        // Defensive backstop: a function that creates a resource should be safe to call twice.
        // `startingRecording` already prevents a real double-tap from reaching here a second
        // time, but clear any existing interval first regardless, rather than trusting the
        // caller to never call this twice.
        if (this.recordingTimer) {
            clearInterval(this.recordingTimer);
            this.recordingTimer = null;
        }

        this.recordingStartedAt = performance.now();
        this.recordingElapsedMs.set(0);
        this.recordingTimer = setInterval(() => {
            this.recordingElapsedMs.set(performance.now() - this.recordingStartedAt);
        }, 200);
    }

    private stopElapsedTimer(): void {
        if (this.recordingTimer) {
            clearInterval(this.recordingTimer);
            this.recordingTimer = null;
        }
        this.recordingElapsedMs.set(0);
    }

    private handleSuggestionKey(event: KeyboardEvent): boolean {
        const count = this.shownSuggestions().length;
        switch (event.key) {
            case 'ArrowRight':
            case 'ArrowDown':
                this.activeSuggestion.update((index) => (index + 1) % count);
                break;
            case 'ArrowLeft':
            case 'ArrowUp':
                this.activeSuggestion.update((index) => (index - 1 + count) % count);
                break;
            case 'Tab':
            case 'Enter':
                // Shift+Tab keeps its meaning (leave the field); Shift+Enter keeps inserting a newline.
                if (event.shiftKey) {
                    return false;
                }
                this.pickSuggestion(this.activeSuggestion());
                break;
            case 'Escape':
                this.closeSuggestions(true);
                break;
            default:
                return false;
        }
        event.preventDefault();
        return true;
    }

    /** Insert the chosen emoji over `:text` / `:text:`, caret right after it. Click, tap, Tab and Enter all land here. */
    pickSuggestion(index: number): void {
        const choice = this.suggestions()[index];
        const range = this.suggestionRange;
        if (!choice || !range || this.suggestionsBlocked()) {
            return;
        }
        this.replaceRange(range, choice.emoji);
    }

    private replaceRange(range: Pick<EmojiQuery, 'start' | 'end'>, emoji: string): void {
        const { text, caret } = applyEmoji(this.text(), range, emoji);
        this.closeSuggestions(false);
        this.text.set(text);
        this.recents.addEmoji(emoji);
        this.pingTyping();

        const element = this.area()?.nativeElement;
        if (element) {
            element.value = text;
            element.setSelectionRange(caret, caret);
            element.focus();
        }
        this.autoGrow();
    }

    private closeSuggestions(dismiss: boolean): void {
        this.suggestionToken += 1;
        if (dismiss && this.suggestionRange) {
            this.dismissedKey = `${this.suggestionRange.start}:${this.suggestionRange.query}`;
        }
        this.suggestionRange = null;
        if (this.suggestions().length > 0) {
            this.suggestions.set([]);
        }
        this.activeSuggestion.set(0);
    }

    /** Not while sending is blocked or the recording row replaces the box. Editing is allowed. */
    private suggestionsBlocked(): boolean {
        return !this.canSend() || this.showRecordingRow();
    }

    /**
     * Recompute the strip for the text and caret as they are now. The dictionary loads on the first
     * `:name` only; until it arrives nothing is shown, and a result for text that has since changed
     * is dropped (the token). `typed` is true for real input, the only time a completed `:heart:`
     * is swapped on the spot.
     */
    private async refreshSuggestions(typed: boolean): Promise<void> {
        const element = this.area()?.nativeElement;
        const range =
            element && !this.suggestionsBlocked() ? findEmojiQuery(this.text(), element.selectionStart) : null;
        if (!range) {
            this.dismissedKey = null;
            this.closeSuggestions(false);
            return;
        }

        const key = `${range.start}:${range.query}`;
        if (key === this.dismissedKey) {
            return;
        }
        this.dismissedKey = null;

        const token = ++this.suggestionToken;
        let rows = this.searchRows;
        if (!rows) {
            try {
                rows = await loadEmojiSearchData();
            } catch {
                return;
            }
            this.searchRows = rows;
            if (token !== this.suggestionToken || this.disposed) {
                return;
            }
        }

        if (typed && range.closed) {
            const exact = exactShortcode(rows, range.query);
            if (exact) {
                this.replaceRange(range, exact.emoji);
                return;
            }
        }

        const found = searchEmoji(rows, range.query, this.recents.emoji());
        const sameQuery = this.suggestionRange?.query === range.query && this.suggestionRange.start === range.start;
        this.suggestionRange = found.length > 0 ? range : null;
        this.suggestions.set(found);
        if (!sameQuery) {
            this.activeSuggestion.set(0);
        }
    }

    private revokeStaged(entries: StagedAttachment[]): void {
        for (const entry of entries) {
            if (entry.previewUrl) {
                URL.revokeObjectURL(entry.previewUrl);
            }
        }
    }

    private autoGrow(): void {
        const element = this.area()?.nativeElement;
        if (!element) {
            return;
        }

        // The cap is the stylesheet's `max-height` (about five lines on a desktop, six on a phone), so the
        // two cannot disagree; past it the box stops growing and scrolls.
        const cap = parseFloat(getComputedStyle(element).maxHeight);
        element.style.height = 'auto';
        element.style.height = `${Math.min(element.scrollHeight, Number.isFinite(cap) ? cap : 160)}px`;
    }

    /** Debounced so a fast typist emits one start and one stop, not one event per keystroke. */
    private pingTyping(): void {
        if (!this.typingActive) {
            this.typingActive = true;
            this.typing.emit(true);
        }

        if (this.typingTimer) {
            clearTimeout(this.typingTimer);
        }
        this.typingTimer = setTimeout(() => this.stopTyping(), 2500);
    }

    private stopTyping(): void {
        if (this.typingTimer) {
            clearTimeout(this.typingTimer);
            this.typingTimer = null;
        }
        if (this.typingActive) {
            this.typingActive = false;
            this.typing.emit(false);
        }
    }
}
