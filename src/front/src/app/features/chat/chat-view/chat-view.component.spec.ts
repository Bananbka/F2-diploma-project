import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { ComponentFixture, fakeAsync, TestBed, tick } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { Chat } from '../../../core/models/chat.model';
import { ChatPanelStoreService } from '../../../core/services/chat-panel-store.service';
import {
    ChatStoreService,
    ConversationItem,
    localDayKey,
    PendingMessage,
} from '../../../core/services/chat-store.service';
import { RosterFailureCode } from '../../../core/services/crypto-errors';
import { DirectoryService } from '../../../core/services/directory.service';
import { DecryptedMessage } from '../../../core/services/message.service';
import { SessionService } from '../../../core/services/session.service';
import { RecordingState, VoiceRecorderService } from '../../../core/services/voice-recorder.service';
import { dayLabel } from '../../../shared/utils/display';
import { SettingsService } from '../../settings/settings.service';
import { InfoDialogService } from '../info-dialog/info-dialog.service';
import { ChatViewComponent, DAY_CHIP_HIDE_MS, NOTICE_MS } from './chat-view.component';

const CHAT_ID = 'a0000000-0000-4000-8000-000000000001';
const ME = 'bbbbbbbb-0000-4000-8000-000000000002';
const OTHER = 'cccccccc-0000-4000-8000-000000000003';

const CHAT: Chat = {
    id: CHAT_ID,
    chat_type: 'group',
    title: 'Test group',
    avatar_url: null,
    unread_count: 0,
    last_message: null,
    created_at: '2024-01-01T00:00:00Z',
    updated_at: null,
    participants: [
        { user_id: ME, role: 'owner', joined_at: '2024-01-01T00:00:00Z' },
        { user_id: OTHER, role: 'member', joined_at: '2024-01-01T00:00:00Z' },
    ],
    muted_until: null,
    is_muted: false,
};

function buildMessage(overrides: Partial<DecryptedMessage> = {}): DecryptedMessage {
    return {
        id: 'msg-1',
        chatId: CHAT_ID,
        senderId: OTHER,
        createdAt: '2024-01-01T00:00:00Z',
        text: 'hello',
        status: 'ok',
        isEdited: false,
        replyToId: null,
        forwardedFrom: null,
        attachments: [],
        senderVerified: false,
        reactions: [],
        isPinned: false,
        ...overrides,
    };
}

/**
 * A plain fake rather than `jasmine.createSpyObj`: most of `ChatStoreService`'s surface the
 * component reads is signals/computeds (properties, not methods), which a spy object cannot stand
 * in for. Action methods are jasmine spies so calls can be asserted.
 */
function fakeStore() {
    return {
        chats: signal<Chat[]>([CHAT]),
        activeChatId: { set: jasmine.createSpy('activeChatId.set') },
        activeChat: signal<Chat | null>(CHAT),
        conversation: signal<ConversationItem[]>([]),
        messagesLoading: signal(false),
        jumpLoading: signal(false),
        detachedFromLatest: signal(false),
        newerLoading: signal(false),
        openAtUnread: signal(false),
        markReadUpTo: jasmine.createSpy('markReadUpTo'),
        loadNewer: jasmine.createSpy('loadNewer').and.resolveTo(undefined),
        revealMessage: jasmine.createSpy('revealMessage').and.resolveTo(true),
        returnToLatest: jasmine.createSpy('returnToLatest').and.resolveTo(undefined),
        hasMoreHistory: signal(false),
        // Called from `onScroll()` whenever `hasMoreHistory()` is true and the user has scrolled
        // near the top. No current test flips `hasMoreHistory` and drives a scroll, but omitting
        // this method entirely would leave the fake silently diverged from the real service's
        // shape — a later test exercising that path would hit "loadOlder is not a function"
        // instead of a real assertion failure, and `useValue` isn't type-checked against
        // `ChatStoreService` strictly enough to catch the gap at compile time.
        loadOlder: jasmine.createSpy('loadOlder').and.resolveTo(undefined),
        isRekeying: signal(false),
        canSend: signal(true),
        memberVerificationError: signal<string | null>(null),
        memberVerificationCode: signal<RosterFailureCode | null>(null),
        keyChangedPeers: signal<string[]>([]),
        ownDevicesChanged: signal(false),
        ownDevicesAdded: signal(false),
        encryptionUnavailable: signal<string | null>(null),
        sendBlockedReason: signal<string | null>(null),
        peerDeleted: signal(false),
        pinnedMessages: signal<DecryptedMessage[]>([]),
        canPinMessages: signal(false),
        isSelecting: signal(false),
        selectedIds: signal(new Set<string>()),
        selectionCount: signal(0),
        forwardableCount: signal(0),
        deletableCount: signal(0),
        typingUserIds: signal<string[]>([]),
        onlineUserIds: signal<string[]>([]),
        realtimeError: signal<string | null>(null),
        chatKeys: signal<unknown>({}),
        toggleSelected: jasmine.createSpy('toggleSelected'),
        clearSelection: jasmine.createSpy('clearSelection'),
        deleteSelected: jasmine.createSpy('deleteSelected').and.resolveTo(undefined),
        forwardSelected: jasmine.createSpy('forwardSelected').and.resolveTo(1),
        readReceipt: jasmine.createSpy('readReceipt').and.returnValue(null),
        send: jasmine.createSpy('send').and.resolveTo(undefined),
        editMessage: jasmine.createSpy('editMessage').and.resolveTo(undefined),
        sendTyping: jasmine.createSpy('sendTyping'),
        retry: jasmine.createSpy('retry').and.resolveTo(undefined),
        recheckKeyChange: jasmine.createSpy('recheckKeyChange').and.resolveTo(undefined),
        discardPending: jasmine.createSpy('discardPending'),
        refreshKeys: jasmine.createSpy('refreshKeys').and.resolveTo(undefined),
        deleteMessage: jasmine.createSpy('deleteMessage').and.resolveTo(undefined),
        react: jasmine.createSpy('react').and.resolveTo(undefined),
        pinMessage: jasmine.createSpy('pinMessage').and.resolveTo(undefined),
        unpinMessage: jasmine.createSpy('unpinMessage').and.resolveTo(undefined),
        closePoll: jasmine.createSpy('closePoll').and.resolveTo(undefined),
    };
}

/**
 * `ComposerComponent` is rendered as a real child of `ChatViewComponent`, and it reaches into this
 * service for more than just `cancel()` — `currentAmplitude`/`permission` as field initializers,
 * and `forceRelease()` on its own `DestroyRef.onDestroy`. All of it needs a stand-in, not just the
 * one method this spec's own assertions care about.
 */
function fakeVoiceRecorder(): jasmine.SpyObj<VoiceRecorderService> & {
    recordingState: ReturnType<typeof signal<RecordingState>>;
} {
    const fake = jasmine.createSpyObj<VoiceRecorderService>('VoiceRecorderService', [
        'cancel',
        'start',
        'stop',
        'forceRelease',
    ]);
    (fake as unknown as { recordingState: unknown }).recordingState = signal<RecordingState>('idle');
    (fake as unknown as { permission: unknown }).permission = signal('idle');
    (fake as unknown as { currentAmplitude: unknown }).currentAmplitude = signal(0);
    return fake as unknown as jasmine.SpyObj<VoiceRecorderService> & {
        recordingState: ReturnType<typeof signal<RecordingState>>;
    };
}

describe('ChatViewComponent', () => {
    let fixture: ComponentFixture<ChatViewComponent>;
    let store: ReturnType<typeof fakeStore>;
    let voiceRecorder: ReturnType<typeof fakeVoiceRecorder>;
    let directory: jasmine.SpyObj<DirectoryService>;

    function create(): HTMLElement {
        fixture = TestBed.createComponent(ChatViewComponent);
        fixture.componentRef.setInput('chatId', CHAT_ID);
        fixture.detectChanges();
        return fixture.nativeElement as HTMLElement;
    }

    beforeEach(async () => {
        store = fakeStore();
        voiceRecorder = fakeVoiceRecorder();

        directory = jasmine.createSpyObj<DirectoryService>('DirectoryService', ['isMe', 'lookup']);
        directory.isMe.and.callFake((id: string) => id === ME);
        directory.lookup.and.returnValue({
            userId: OTHER,
            name: 'Alice',
            username: 'alice',
            avatarUrl: null,
            resolved: true,
        });

        const session = { user: () => ({ id: ME }) } as unknown as SessionService;

        await TestBed.configureTestingModule({
            imports: [ChatViewComponent],
            providers: [
                provideRouter([]),
                provideHttpClient(),
                provideHttpClientTesting(),
                { provide: ChatStoreService, useValue: store },
                { provide: DirectoryService, useValue: directory },
                { provide: SessionService, useValue: session },
                { provide: VoiceRecorderService, useValue: voiceRecorder },
            ],
        }).compileComponents();
    });

    describe('history skeleton', () => {
        it('shows neutral bubbles, not text, while the history decrypts, and drops them with the data', () => {
            store.messagesLoading.set(true);
            const host = create();

            const region = host.querySelector('app-skeleton-region[aria-busy="true"]');
            expect(region).not.toBeNull();
            expect(region!.querySelectorAll('app-skeleton.shape-bubble').length).toBeGreaterThan(1);
            expect(host.querySelector('app-message-bubble')).toBeNull();
            expect(host.querySelector('.status-block')).toBeNull();

            store.messagesLoading.set(false);
            fixture.detectChanges();
            expect(host.querySelector('.scroll app-skeleton-region')).toBeNull();
        });

        it('covers the whole pane from the bottom up, with the shapes alternating sides', async () => {
            store.messagesLoading.set(true);
            fixture = TestBed.createComponent(ChatViewComponent);
            fixture.componentRef.setInput('chatId', CHAT_ID);
            const host = fixture.nativeElement as HTMLElement;
            host.style.cssText =
                'display:flex;flex-direction:column;position:fixed;top:0;left:0;width:500px;height:1100px';
            document.body.appendChild(host);
            fixture.detectChanges();
            await fixture.whenStable();
            fixture.detectChanges();

            const scroll = host.querySelector<HTMLElement>('.scroll')!;
            const bubbles = Array.from(scroll.querySelectorAll<HTMLElement>('app-skeleton.shape-bubble'));
            const rect = scroll.getBoundingClientRect();
            const first = bubbles[0].getBoundingClientRect();
            const last = bubbles[bubbles.length - 1].getBoundingClientRect();
            try {
                expect(bubbles.length).withContext('more than the fixed pattern').toBeGreaterThan(6);
                expect(first.top)
                    .withContext('reaches the top of the pane')
                    .toBeLessThanOrEqual(rect.top + 40);
                expect(rect.bottom - last.bottom)
                    .withContext('sits on the composer')
                    .toBeLessThan(40);
                expect(scroll.scrollHeight)
                    .withContext('no scrollbar from the skeleton')
                    .toBeLessThanOrEqual(scroll.clientHeight);
                const sides = new Set(bubbles.slice(0, 4).map((b) => b.getBoundingClientRect().left > rect.left + 20));
                expect(sides.size).toBe(2);
            } finally {
                host.remove();
            }
        });

        it('shows skeleton bubbles above the history while older messages load', () => {
            store.hasMoreHistory.set(true);
            store.conversation.set([{ kind: 'history-floor', key: 'floor' } as unknown as ConversationItem]);
            store.messagesLoading.set(true);
            const host = create();
            expect(host.querySelector('.scroll app-skeleton-region')).not.toBeNull();

            store.messagesLoading.set(false);
            fixture.detectChanges();
            expect(host.querySelector('.scroll app-skeleton-region')).toBeNull();
            expect(host.textContent).toContain('Scroll up for earlier messages');
        });
    });

    describe('Close poll menu entry', () => {
        const poll = (closesAt: string | null) =>
            ({
                kind: 'poll',
                poll: { question: 'Lunch?', options: ['a', 'b'], multiple: false, anonymous: false, closesAt },
            }) as unknown as DecryptedMessage['content'];
        const labels = (message: DecryptedMessage) =>
            create() && fixture.componentInstance.buildMessageMenu(message).map((item) => item.label);

        it('offers it to the author of an open poll', () => {
            expect(
                labels(buildMessage({ id: '65a000000000000000000001', senderId: ME, content: poll(null) }))
            ).toContain('Close poll');
        });

        it('does not offer it to anyone else', () => {
            expect(
                labels(buildMessage({ id: '65a000000000000000000002', senderId: OTHER, content: poll(null) }))
            ).not.toContain('Close poll');
        });

        it('does not offer it on a closed poll', () => {
            const past = '2024-06-01T00:00:00Z';
            expect(
                labels(buildMessage({ id: '65a000000000000000000003', senderId: ME, content: poll(past) }))
            ).not.toContain('Close poll');
        });

        it('does not offer it on a message still being sent', () => {
            expect(labels(buildMessage({ id: 'local-1', senderId: ME, content: poll(null) }))).not.toContain(
                'Close poll'
            );
        });
    });

    describe('message arrival animation', () => {
        const row = (id: string, live: boolean, over: Partial<DecryptedMessage> = {}): ConversationItem => ({
            kind: 'message',
            message: buildMessage({ id, ...over }),
            key: id,
            live,
        });
        const pendingRow = (status: 'sending' | 'failed' = 'sending'): ConversationItem => ({
            kind: 'pending',
            pending: {
                localId: 'local-9',
                afterId: null,
                seq: 0,
                text: 'draft',
                createdAt: '2024-01-01T00:00:00Z',
                status,
                rekeyFailure: false,
                clientMessageId: 'cmid-9',
            },
            key: 'local-9',
            live: true,
        });

        it('animates only rows the store marked live', () => {
            store.conversation.set([row('m1', false), row('m2', false)]);
            const host = create();
            expect(host.querySelectorAll('app-message-bubble.msg-live').length).toBe(0);

            store.conversation.set([row('m1', false), row('m2', false), row('m3', true)]);
            fixture.detectChanges();

            const live = host.querySelectorAll('app-message-bubble.msg-live');
            expect(live.length).toBe(1);
            expect(live[0].id).toBe('msg-m3');
            expect(live[0].classList.contains('msg-live-own')).toBeFalse();
        });

        it('enters own rows from the right and stickers with their own pop', () => {
            store.conversation.set([
                row('m1', true, { senderId: ME }),
                row('m2', true, {
                    attachments: [{ kind: 'sticker', url: 'x', name: 's', mimeType: 'image/webp', size: 1 }] as never,
                }),
            ]);
            const host = create();
            const bubbles = host.querySelectorAll('app-message-bubble');

            expect(bubbles[0].classList.contains('msg-live-own')).toBeTrue();
            expect(bubbles[1].classList.contains('msg-live-sticker')).toBeTrue();
        });

        it('keeps the same DOM node when a pending row is accepted, without a second entry', () => {
            store.conversation.set([row('m1', false), pendingRow()]);
            const host = create();
            const before = host.querySelectorAll('app-message-bubble')[1];
            expect(before.getAttribute('data-delivery')).toBe('sending');

            // The store hands the delivered message the pending row's key.
            store.conversation.set([
                row('m1', false),
                { kind: 'message', message: buildMessage({ id: 'srv-1', senderId: ME }), key: 'local-9', live: true },
            ]);
            fixture.detectChanges();

            const after = host.querySelectorAll('app-message-bubble')[1];
            expect(after).toBe(before);
            expect(after.getAttribute('data-delivery')).toBe('sent');
            expect(host.querySelectorAll('app-message-bubble').length).toBe(2);
        });

        it('keys history and live rows in one namespace', () => {
            const component = TestBed.createComponent(ChatViewComponent).componentInstance;
            const history = row('x', false);
            const live: ConversationItem = {
                kind: 'message',
                message: buildMessage({ id: 'srv' }),
                key: 'x',
                live: true,
            };
            expect(component.itemKey(history, 0)).toBe(component.itemKey(live, 5));
            expect(component.itemKey(pendingRow(), 0)).toBe('m:local-9');
        });

        it('reduces the entry to a fade under prefers-reduced-motion', () => {
            store.conversation.set([row('m1', true)]);
            const host = create();
            const bubble = host.querySelector('app-message-bubble') as HTMLElement;
            const name = getComputedStyle(bubble).animationName;

            if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
                expect(name).toMatch(/msg-enter-reduced$/);
            } else {
                expect(name).toMatch(/msg-enter$/);
            }
        });
    });

    describe('appearance custom properties', () => {
        it('paints the conversation with --chat-bg', () => {
            const host = create();
            host.style.setProperty('--chat-bg', '#102030');

            expect(getComputedStyle(host).backgroundColor).toBe('rgb(16, 32, 48)');
        });
    });

    describe('transient notices (realtimeError)', () => {
        it('renders the store notice as an alert, so a refused action is never silent', () => {
            store.realtimeError.set('You can add at most 3 reactions to a message. Remove one of yours first.');
            const host = create();

            const notice = host.querySelector('.device-notice.is-error');
            expect(notice?.getAttribute('role')).toBe('alert');
            expect(notice?.textContent).toContain('at most 3 reactions');
        });

        it('renders nothing while there is no notice', () => {
            expect(create().querySelector('.device-notice.is-error')).toBeNull();
        });

        it('is dismissible', () => {
            store.realtimeError.set('Could not edit that message.');
            const host = create();

            (host.querySelector('.device-notice.is-error button') as HTMLButtonElement).click();

            expect(store.realtimeError()).toBeNull();
        });

        it('clears itself after a few seconds', fakeAsync(() => {
            store.realtimeError.set('Some messages could not be forwarded.');
            create();
            TestBed.flushEffects();

            tick(NOTICE_MS - 1);
            expect(store.realtimeError()).not.toBeNull();
            tick(1);
            expect(store.realtimeError()).toBeNull();
        }));
    });

    describe('Refresh keys', () => {
        it('is not offered in a new empty chat that has its keys', () => {
            const host = create();

            expect(host.textContent).toContain('No messages in this conversation yet.');
            expect(host.querySelector('.status-block button.ghost')).toBeNull();
        });

        it('is offered when the chat has no keys', () => {
            store.chatKeys.set(null);
            const host = create();

            expect(host.querySelector('.status-block button.ghost')?.textContent).toContain('Refresh keys');
        });

        it('is never offered in a channel, which has no keys to refresh', () => {
            store.activeChat.set({ ...CHAT, chat_type: 'channel' });
            store.chatKeys.set(null);

            expect(create().querySelector('.status-block button.ghost')).toBeNull();
        });
    });

    describe('channel composer', () => {
        it('offers neither attach nor voice, which a signed post cannot carry', () => {
            store.activeChat.set({ ...CHAT, chat_type: 'channel' });
            const host = create();

            expect(host.querySelector('app-composer')).not.toBeNull();
            expect(host.querySelector('app-composer [title="Attach a file"]')).toBeNull();
            expect(host.querySelector('app-composer .mic-trigger')).toBeNull();
        });

        it('keeps both in a group', () => {
            const host = create();

            expect(host.querySelector('app-composer [title="Attach a file"]')).not.toBeNull();
            expect(host.querySelector('app-composer .mic-trigger')).not.toBeNull();
        });
    });

    describe('conversation-level states — docs/ui-states.md', () => {
        it('renders the history-floor divider as a permanent notice, not a loading state', () => {
            store.conversation.set([{ kind: 'history-floor' }]);
            const host = create();

            expect(host.textContent).toContain('Messages before you joined are unavailable');
        });

        it('renders the encryption-boundary divider distinctly from the history floor', () => {
            store.conversation.set([{ kind: 'encryption-boundary' }]);
            const host = create();

            expect(host.textContent).toContain('Messages before this point were not encrypted');
            expect(host.querySelector('.divider.is-warn')).not.toBeNull();
        });

        it('blocks sending and shows the roster-verification alarm when the store reports a member-set failure', () => {
            store.memberVerificationError.set('member set hash mismatch');
            store.canSend.set(false);
            store.sendBlockedReason.set('member set hash mismatch');
            const host = create();

            const alarm = host.querySelector('[role="alert"]');
            expect(alarm?.textContent).toContain('Member verification failed');
            const composer = host.querySelector('app-composer');
            expect(composer).not.toBeNull();
        });

        it('words the alarm for a bad binding signature differently from a hash mismatch', () => {
            store.memberVerificationError.set('Roster verification failed');
            store.memberVerificationCode.set('ROSTER_VERIFICATION_FAILED');
            store.canSend.set(false);
            const host = create();

            const alarm = host.querySelector('.alarm');
            expect(alarm?.textContent).toContain('not vouched for');
            expect(alarm?.textContent).not.toContain('does not match the commitment');
        });

        /**
         * A verified member's key changed. Its own banner and header chip, worded for a key change
         * rather than a roster inconsistency, with the safety-number screen as the only way out.
         */
        it('shows the key-changed banner and header chip, and opens the safety number for that member', () => {
            store.keyChangedPeers.set([OTHER]);
            store.canSend.set(false);
            store.sendBlockedReason.set(
                'The security key of Alice changed. Review their safety number before sending.'
            );
            const infoDialog = TestBed.inject(InfoDialogService);
            spyOn(infoDialog, 'openSafety');
            const host = create();

            const alarm = host.querySelector('.alarm.is-key-changed');
            expect(alarm?.textContent).toContain('The security key of Alice changed');
            expect(alarm?.textContent).not.toContain('Member verification failed');
            expect(alarm?.querySelector('.alarm-dismiss')).withContext('not dismissible').toBeNull();
            expect(host.querySelector('.badge.is-danger')?.textContent?.trim()).toBe('Key changed');
            expect((host.querySelector('app-composer textarea') as HTMLTextAreaElement).disabled).toBeTrue();

            (alarm?.querySelector('.alarm-button') as HTMLButtonElement).click();
            expect(infoDialog.openSafety).toHaveBeenCalledWith(CHAT_ID, OTHER);
        });

        /** Round 3, N: a device added since unlock is a notice linking to Settings, not an alarm. */
        it('shows a non-blocking notice for a device added to the account since unlock', () => {
            store.ownDevicesAdded.set(true);
            const host = create();
            const settings = TestBed.inject(SettingsService);
            spyOn(settings, 'open');

            const notice = host.querySelector('.device-notice');
            expect(notice?.textContent).toContain('A device was added to your account');
            expect(host.querySelector('.alarm')).withContext('not an alarm').toBeNull();
            expect((host.querySelector('app-composer textarea') as HTMLTextAreaElement).disabled).toBeFalse();
            (notice?.querySelector('button') as HTMLButtonElement).click();
            expect(settings.open).toHaveBeenCalledWith('security');
        });

        /** Round 3, C: the key-changed banner offers a re-check, the only way to re-run the roster check. */
        it('re-checks from the key-changed banner', async () => {
            store.keyChangedPeers.set([OTHER]);
            store.canSend.set(false);
            const host = create();

            const recheck = Array.from(host.querySelectorAll<HTMLButtonElement>('.alarm.is-key-changed button')).find(
                (b) => b.textContent?.includes('Re-check')
            )!;
            recheck.click();
            await fixture.whenStable();

            expect(store.recheckKeyChange).toHaveBeenCalledTimes(1);
        });

        /** Round 2: membership and own-device refusals each get their own banner wording. */
        it('words a membership refusal as being about people, not keys', () => {
            store.memberVerificationError.set('Member verification failed: ...');
            store.memberVerificationCode.set('MEMBERSHIP_MISMATCH');
            store.canSend.set(false);
            const host = create();

            const title = host.querySelector('.alarm-title')?.textContent ?? '';
            expect(title).toContain("This chat doesn't match who it is with");
            expect(title).not.toContain('not vouched for');
        });

        it('words an unknown own device as such', () => {
            store.memberVerificationError.set('Member verification failed: ...');
            store.memberVerificationCode.set('OWN_DEVICE_UNKNOWN');
            store.canSend.set(false);
            const host = create();

            expect(host.querySelector('.alarm-title')?.textContent).toContain(
                'A device you do not have is listed under your account'
            );
        });

        /** Round 2, item 10: an unconfirmed membership is a specific, honest failed row. */
        it('words a membership failure on its failed row', () => {
            store.conversation.set([
                {
                    kind: 'pending',
                    pending: {
                        localId: 'local-2',
                        afterId: null,
                        seq: 0,
                        text: 'draft',
                        createdAt: '2024-01-01T00:00:00Z',
                        status: 'failed',
                        rekeyFailure: false,
                        membershipFailure: true,
                        clientMessageId: 'cmid-2',
                    },
                    key: 'local-2',
                    live: true,
                },
            ]);
            const host = create();

            expect(host.querySelector('.pending-error')?.textContent).toContain(
                'chat membership could not be confirmed'
            );
        });

        /** G6: a device under our own account changes every number; the banner must not blame the peer. */
        it('words the key-changed banner as our own device list when that is the cause', () => {
            store.keyChangedPeers.set([OTHER]);
            store.ownDevicesChanged.set(true);
            store.canSend.set(false);
            const host = create();

            const alarm = host.querySelector('.alarm.is-key-changed');
            expect(alarm?.querySelector('.alarm-title')?.textContent).toContain('Your own device list changed');
            expect(alarm?.querySelector('.alarm-title')?.textContent).not.toContain('Alice');
            // The way out is still the safety number, per member.
            expect(alarm?.querySelector('.alarm-button')).not.toBeNull();
        });

        /** G4: a send refused on a key change keeps its draft as a failed row, with Retry held until it lifts. */
        it('keeps a key-change refusal as a failed row whose Retry waits for the block to lift', () => {
            store.keyChangedPeers.set([OTHER]);
            store.canSend.set(false);
            store.conversation.set([
                {
                    kind: 'pending',
                    pending: {
                        localId: 'local-1',
                        afterId: null,
                        seq: 0,
                        text: 'draft',
                        createdAt: '2024-01-01T00:00:00Z',
                        status: 'failed',
                        rekeyFailure: false,
                        keyChangedFailure: true,
                        clientMessageId: 'cmid-1',
                    },
                    key: 'local-1',
                    live: true,
                },
            ]);
            const host = create();

            const row = host.querySelector('.pending-error');
            expect(row?.textContent).toContain('a security key changed');
            const retry = Array.from(row?.querySelectorAll('button') ?? []).find((b) =>
                b.textContent?.includes('Retry')
            ) as HTMLButtonElement;
            expect(retry.disabled).toBeTrue();

            store.keyChangedPeers.set([]);
            store.canSend.set(true);
            fixture.detectChanges();
            expect(retry.disabled).toBeFalse();
        });

        /**
         * A deleted peer is a read-only conversation, not a fault: the history stays on screen,
         * the header names the peer neutrally, and the composer explains rather than alarms.
         */
        it('renders a deleted-peer private chat read-only with a neutral notice, not the alarm', () => {
            const privateChat: Chat = {
                ...CHAT,
                chat_type: 'private',
                title: 'Deleted user',
                peer_is_deleted: true,
                participants: [CHAT.participants[0], CHAT.participants[1]],
            };
            store.activeChat.set(privateChat);
            store.chats.set([privateChat]);
            store.peerDeleted.set(true);
            store.canSend.set(false);
            store.sendBlockedReason.set('The other person deleted their account. This conversation is read-only.');
            const host = create();

            expect(host.querySelector('.identity-name')?.textContent).toContain('Deleted user');
            expect(host.querySelector('.identity-sub')?.textContent).toContain('read-only');
            expect(host.textContent).toContain('The other person deleted their account.');
            expect(host.querySelector('app-composer .strip.is-danger')).toBeNull();
            expect(host.querySelector('.alarm')).toBeNull();
            expect((host.querySelector('app-composer textarea') as HTMLTextAreaElement).disabled).toBeTrue();
        });

        it('shows the re-keying strip while the store reports isRekeying', () => {
            store.isRekeying.set(true);
            const host = create();

            expect(host.textContent).toContain('Chat is re-keying');
        });

        it('marks a channel with a signed-not-encrypted notice rather than claiming confidentiality', () => {
            store.activeChat.set({ ...CHAT, chat_type: 'channel' });
            const host = create();

            expect(host.textContent).toContain('not encrypted');
        });
    });

    describe('side panel entry points', () => {
        let panel: ChatPanelStoreService;

        beforeEach(() => {
            localStorage.removeItem('chat-panel-open');
            panel = TestBed.inject(ChatPanelStoreService);
            panel.close();
            panel.showPicker('stickers');
            panel.close();
        });

        afterEach(() => {
            localStorage.removeItem('chat-panel-open');
            localStorage.removeItem('chat-panel-view');
            localStorage.removeItem('chat-panel-picker-tab');
        });

        function infoButton(host: HTMLElement): HTMLButtonElement {
            return host.querySelector<HTMLButtonElement>('.head-actions button[aria-pressed]')!;
        }

        it('has a clearly named Chat info toggle that opens the Profile view and reflects its state', () => {
            const host = create();
            expect(infoButton(host).getAttribute('aria-label')).toBe('Chat info');
            expect(infoButton(host).getAttribute('title')).toBe('Chat info');
            expect(infoButton(host).getAttribute('aria-pressed')).toBe('false');

            infoButton(host).click();
            fixture.detectChanges();
            expect(panel.open()).toBeTrue();
            expect(panel.view()).toBe('profile');
            expect(infoButton(host).getAttribute('aria-pressed')).toBe('true');

            infoButton(host).click();
            fixture.detectChanges();
            expect(panel.open()).toBeFalse();
        });

        it('is not pressed while the panel is open on the emoji/sticker picker, and switches rather than closes', () => {
            const host = create();
            panel.showPicker('emoji');
            fixture.detectChanges();
            expect(infoButton(host).getAttribute('aria-pressed')).toBe('false');

            infoButton(host).click();
            fixture.detectChanges();

            expect(panel.open()).toBeTrue();
            expect(panel.view()).toBe('profile');
        });

        it('the header identity opens the Profile view', () => {
            const host = create();

            host.querySelector<HTMLButtonElement>('.identity')?.click();

            expect(panel.open()).toBeTrue();
            expect(panel.view()).toBe('profile');
        });

        it('keeps the header avatar a fixed size whatever the chat font scale', () => {
            const host = create();
            document.body.appendChild(host);
            const avatar = host.querySelector('.identity app-avatar') as HTMLElement;
            const before = getComputedStyle(avatar).width;
            host.style.setProperty('--chat-font-scale', '2');
            expect(getComputedStyle(avatar).width).toBe(before);
            host.remove();
        });

        it('the member-verification banner opens the Profile view to review members', () => {
            store.memberVerificationError.set('member set hash mismatch');
            const host = create();

            host.querySelector<HTMLButtonElement>('.alarm-button')?.click();

            expect(panel.open()).toBeTrue();
            expect(panel.view()).toBe('profile');
        });
    });

    describe('openMessageMenu — only offers actions that are actually possible', () => {
        it('offers Edit only for our own message that decrypted ok', () => {
            create();
            const labels = fixture.componentInstance
                .buildMessageMenu(buildMessage({ senderId: ME, status: 'ok' }))
                .map((item) => item.label);
            expect(labels).toContain('Edit');
        });

        it('never offers Edit for someone else’s message', () => {
            create();
            const labels = fixture.componentInstance
                .buildMessageMenu(buildMessage({ senderId: OTHER, status: 'ok' }))
                .map((item) => item.label);
            expect(labels).not.toContain('Edit');
        });

        it('never offers Edit for our own message we could not decrypt', () => {
            create();
            const labels = fixture.componentInstance
                .buildMessageMenu(buildMessage({ senderId: ME, status: 'failed', text: null }))
                .map((item) => item.label);
            expect(labels).not.toContain('Edit');
        });

        it('only offers Copy text when there is readable text', () => {
            create();
            const labels = fixture.componentInstance
                .buildMessageMenu(buildMessage({ status: 'no_key', text: null }))
                .map((item) => item.label);
            expect(labels).not.toContain('Copy text');
        });
    });

    describe('media kinds without editable text', () => {
        const att = (kind: string) =>
            ({ url: 'k', name: 'n', size: 1, content_type: 'x/y', kind }) as DecryptedMessage['attachments'][number];
        const labelsOf = (overrides: Partial<DecryptedMessage>) =>
            fixture.componentInstance
                .buildMessageMenu(buildMessage({ senderId: ME, ...overrides }))
                .map((i) => i.label);

        it('offers neither Copy text nor Edit on a sticker, even one that carries a caption', () => {
            create();
            for (const text of ['', 'фівцв']) {
                const labels = labelsOf({ text, attachments: [att('sticker')] });
                expect(labels).not.toContain('Copy text');
                expect(labels).not.toContain('Edit');
                expect(labels).toContain('Reply');
                expect(labels).toContain('Select');
            }
        });

        it('offers neither on a voice message', () => {
            create();
            const labels = labelsOf({ text: '', attachments: [att('audio')] });
            expect(labels).not.toContain('Copy text');
            expect(labels).not.toContain('Edit');
        });

        it('offers no Copy text for media without a caption, but keeps both for a captioned photo', () => {
            create();
            expect(labelsOf({ text: '', attachments: [att('image')] })).not.toContain('Copy text');
            const captioned = labelsOf({ text: 'look', attachments: [att('image')] });
            expect(captioned).toContain('Copy text');
            expect(captioned).toContain('Edit');
        });

        it('startEdit refuses a sticker even if called directly', () => {
            create();
            const sticker = buildMessage({ senderId: ME, text: '', attachments: [att('sticker')] });
            fixture.componentInstance.startEdit(sticker);
            expect(fixture.componentInstance.editing()).toBeNull();
        });
    });

    describe('startEdit — the recording-cancel-on-edit-start guard', () => {
        it('cancels an in-progress recording before switching into edit mode', () => {
            create();
            voiceRecorder.recordingState.set('recording');

            fixture.componentInstance.startEdit(buildMessage({ senderId: ME, status: 'ok' }));

            expect(voiceRecorder.cancel).toHaveBeenCalled();
            expect(fixture.componentInstance.editing()).not.toBeNull();
        });

        it('does not touch the recorder when nothing is recording', () => {
            create();
            voiceRecorder.recordingState.set('idle');

            fixture.componentInstance.startEdit(buildMessage({ senderId: ME, status: 'ok' }));

            expect(voiceRecorder.cancel).not.toHaveBeenCalled();
        });

        it('clears any in-progress reply when starting an edit, and vice versa', () => {
            create();
            const message = buildMessage({ senderId: ME, status: 'ok' });

            fixture.componentInstance.startReply(message);
            expect(fixture.componentInstance.replyingTo()).not.toBeNull();

            fixture.componentInstance.startEdit(message);
            expect(fixture.componentInstance.replyingTo()).toBeNull();
            expect(fixture.componentInstance.editing()).not.toBeNull();
        });
    });

    describe('canDelete', () => {
        it('delegates to the directory — only our own messages are deletable', () => {
            create();
            expect(fixture.componentInstance.canDelete(ME)).toBe(true);
            expect(fixture.componentInstance.canDelete(OTHER)).toBe(false);
        });
    });

    describe('pendingAsMessage', () => {
        it('represents an unsent message as authored and already "ok", since we wrote it ourselves', () => {
            create();
            const pending: PendingMessage = {
                localId: 'local-1',
                afterId: null,
                seq: 0,
                text: 'draft',
                createdAt: '2024-01-01T00:00:00Z',
                status: 'sending',
                rekeyFailure: false,
                clientMessageId: 'cmid-1',
            };

            const asMessage = fixture.componentInstance.pendingAsMessage(pending);

            expect(asMessage.status).toBe('ok');
            expect(asMessage.senderVerified).toBe(true);
            expect(asMessage.senderId).toBe(ME);
            expect(asMessage.text).toBe('draft');
        });

        it('carries the attachments and reply target from the start, so a sticker never reads as empty', () => {
            create();
            const sticker = {
                url: 'http://x/objects/s.webp',
                name: 'sticker',
                size: 1,
                content_type: 'image/webp',
                kind: 'sticker',
            } as PendingMessage['attachments'] extends (infer A)[] | undefined ? A : never;
            const asMessage = fixture.componentInstance.pendingAsMessage({
                localId: 'local-2',
                afterId: null,
                seq: 0,
                text: '',
                createdAt: '2024-01-01T00:00:00Z',
                status: 'sending',
                rekeyFailure: false,
                clientMessageId: 'cmid-2',
                replyTo: 'orig',
                attachments: [sticker],
            });

            expect(asMessage.attachments).toEqual([sticker]);
            expect(asMessage.replyToId).toBe('orig');
        });
    });

    describe('floating day chip', () => {
        const day = (offset: number) => new Date(2026, 3, 17 + offset, 12).toISOString();
        const msgItem = (id: string, createdAt: string): ConversationItem => ({
            kind: 'message',
            message: buildMessage({ id, createdAt }),
            key: id,
            live: false,
        });

        function setup() {
            store.conversation.set([msgItem('a', day(0)), msgItem('b', day(1))]);
            const host = create();
            const scroll = host.querySelector<HTMLElement>('.scroll')!;
            // Fake geometry: row a is scrolled out above the pane, row b is at its top.
            const rect = (top: number, bottom: number) => ({ top, bottom }) as DOMRect;
            const rows = Array.from(scroll.querySelectorAll<HTMLElement>('[id^="msg-"]'));
            expect(rows.length).toBe(2);
            spyOn(scroll, 'getBoundingClientRect').and.returnValue(rect(100, 500));
            rows[0].getBoundingClientRect = () => rect(0, 90);
            rows[1].getBoundingClientRect = () => rect(120, 200);
            Object.defineProperty(scroll, 'scrollHeight', { value: 2000, configurable: true });
            Object.defineProperty(scroll, 'clientHeight', { value: 400, configurable: true });
            return scroll;
        }

        it('labels the chip with the day of the first row at the top, then hides it after a pause', fakeAsync(() => {
            const scroll = setup();
            Object.defineProperty(scroll, 'scrollTop', { value: 500, writable: true, configurable: true });
            (fixture.componentInstance as unknown as { updateDayChip(el: HTMLElement): void }).updateDayChip(scroll);
            fixture.detectChanges();

            const chip = fixture.nativeElement.querySelector('.day-chip') as HTMLElement;
            expect(chip.textContent?.trim()).toBe(dayLabel(day(1)));
            expect(chip.classList).toContain('is-visible');
            // The UI kit's day chip: tracked-out caps in the brand face.
            expect(getComputedStyle(chip).textTransform).toBe('uppercase');

            tick(DAY_CHIP_HIDE_MS);
            fixture.detectChanges();
            expect(chip.classList).not.toContain('is-visible');
        }));

        it('is a button that scrolls to the first loaded row of the day it names, and not outside its bounds', () => {
            const dayRow = (iso: string): ConversationItem => ({ kind: 'day', day: localDayKey(iso)!, iso });
            store.conversation.set([dayRow(day(0)), msgItem('a', day(0)), dayRow(day(1)), msgItem('b', day(1))]);
            const host = create();
            const scroll = host.querySelector<HTMLElement>('.scroll')!;
            const rect = (top: number, bottom: number) => ({ top, bottom }) as DOMRect;
            const rows = Array.from(scroll.querySelectorAll<HTMLElement>('[id^="msg-"]'));
            spyOn(scroll, 'getBoundingClientRect').and.returnValue(rect(100, 500));
            rows[0].getBoundingClientRect = () => rect(0, 90);
            rows[1].getBoundingClientRect = () => rect(120, 200);
            Object.defineProperty(scroll, 'scrollHeight', { value: 2000, configurable: true });
            Object.defineProperty(scroll, 'clientHeight', { value: 400, configurable: true });
            Object.defineProperty(scroll, 'scrollTop', { value: 500, writable: true, configurable: true });
            (fixture.componentInstance as unknown as { updateDayChip(el: HTMLElement): void }).updateDayChip(scroll);
            fixture.detectChanges();

            const chip = host.querySelector<HTMLButtonElement>('button.day-chip')!;
            expect(chip.getAttribute('aria-label')).toBe('Jump to start of ' + dayLabel(day(1)));
            expect(getComputedStyle(chip).pointerEvents).toBe('auto');
            expect(getComputedStyle(host.querySelector('.day-dock') as HTMLElement).pointerEvents).toBe('none');

            const target = host.querySelector(`.day-row[data-day="${localDayKey(day(1))}"]`) as HTMLElement;
            expect(target).not.toBeNull();
            const scrollerEl = host.querySelector('.scroll') as HTMLElement;
            const spy = spyOn(scrollerEl as unknown as { scrollTo: (o: ScrollToOptions) => void }, 'scrollTo');
            const intoView = spyOn(target, 'scrollIntoView');
            chip.click();
            const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            expect(spy).toHaveBeenCalledWith(jasmine.objectContaining({ behavior: reduced ? 'auto' : 'smooth' }));
            expect(intoView).not.toHaveBeenCalled();
        });

        it('takes no pointer input while hidden', () => {
            setup();
            const chip = fixture.nativeElement.querySelector('.day-chip') as HTMLElement;
            expect(getComputedStyle(chip).pointerEvents).toBe('none');
            expect(chip.getAttribute('tabindex')).toBe('-1');
        });

        it('stays hidden at the very bottom', () => {
            const scroll = setup();
            Object.defineProperty(scroll, 'scrollTop', { value: 1600, writable: true, configurable: true });
            (fixture.componentInstance as unknown as { updateDayChip(el: HTMLElement): void }).updateDayChip(scroll);
            expect(fixture.componentInstance.dayChipVisible()).toBeFalse();
        });
    });

    describe('day boundary rows', () => {
        const dayRow = (iso: string): ConversationItem => ({ kind: 'day', day: iso.slice(0, 10), iso });
        const msg = (id: string, createdAt: string): ConversationItem => ({
            kind: 'message',
            message: buildMessage({ id, createdAt }),
            key: id,
            live: false,
        });

        it('renders a button that scrolls its row to the top, smooth unless motion is reduced', () => {
            const iso = new Date(2026, 5, 2, 0, 44).toISOString();
            store.conversation.set([dayRow(iso), msg('a', iso)]);
            const host = create();
            const button = host.querySelector<HTMLButtonElement>('.day-row button.day-row-label')!;
            expect(button).not.toBeNull();
            expect(button.getAttribute('aria-label')).toMatch(/^Jump to start of .+/);

            const spy = spyOn(
                host.querySelector('.scroll') as unknown as { scrollTo: (o: ScrollToOptions) => void },
                'scrollTo'
            );
            button.click();
            expect(spy).toHaveBeenCalledTimes(1);
            const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            expect(spy).toHaveBeenCalledWith(jasmine.objectContaining({ behavior: reduced ? 'auto' : 'smooth' }));
        });

        it('uses instant scrolling when the user prefers reduced motion', () => {
            const iso = new Date(2026, 5, 2, 0, 44).toISOString();
            store.conversation.set([dayRow(iso), msg('a', iso)]);
            const host = create();
            spyOn(window, 'matchMedia').and.returnValue({ matches: true } as MediaQueryList);
            const spy = spyOn(
                host.querySelector('.scroll') as unknown as { scrollTo: (o: ScrollToOptions) => void },
                'scrollTo'
            );
            host.querySelector<HTMLButtonElement>('.day-row-label')!.click();
            expect(spy).toHaveBeenCalledWith(jasmine.objectContaining({ behavior: 'auto' }));
        });
    });

    describe('jumping to a message outside the loaded history', () => {
        it('fetches the window, then scrolls to and highlights the target', async () => {
            const host = create();
            store.revealMessage.and.callFake(async (id: string) => {
                const row = document.createElement('div');
                row.id = `msg-${id}`;
                row.scrollIntoView = jasmine.createSpy('scrollIntoView');
                host.querySelector('.scroll')!.appendChild(row);
                return true;
            });

            await fixture.componentInstance.jumpToMessage('old-1');

            expect(store.revealMessage).toHaveBeenCalledWith('old-1');
            const target = host.querySelector<HTMLElement>('#msg-old-1')!;
            expect(target.scrollIntoView).toHaveBeenCalled();
            expect(target.classList).toContain('is-highlighted');
        });

        it('does nothing more when the message no longer exists', async () => {
            const host = create();
            store.revealMessage.and.resolveTo(false);

            await fixture.componentInstance.jumpToMessage('gone');

            expect(host.querySelector('.is-highlighted')).toBeNull();
        });

        it('does not fetch for a message already on screen', async () => {
            const host = create();
            const row = document.createElement('div');
            row.id = 'msg-here';
            row.scrollIntoView = jasmine.createSpy('scrollIntoView');
            host.querySelector('.scroll')!.appendChild(row);

            await fixture.componentInstance.jumpToMessage('here');

            expect(store.revealMessage).not.toHaveBeenCalled();
            expect(row.scrollIntoView).toHaveBeenCalled();
        });
    });

    describe('pinned message bar', () => {
        const bodyOf = (host: HTMLElement) => host.querySelector('.pinned-bar-body')?.textContent?.trim();

        it('shows the text of a pinned text message', () => {
            store.pinnedMessages.set([
                buildMessage({ id: '65a000000000000000000001', text: 'meet at nine', isPinned: true }),
            ]);
            const host = create();
            expect(bodyOf(host)).toBe('meet at nine');
        });

        it('describes a pinned sticker instead of leaving the bar empty, with the sticker as thumbnail', () => {
            store.pinnedMessages.set([
                buildMessage({
                    id: '65a000000000000000000002',
                    text: '',
                    isPinned: true,
                    attachments: [
                        {
                            url: 'http://x/objects/s.webp',
                            name: 'sticker',
                            size: 1,
                            content_type: 'image/webp',
                            kind: 'sticker',
                        },
                    ],
                }),
            ]);
            const host = create();
            expect(bodyOf(host)).toBe('Sticker');
            const parts = Array.from(host.querySelectorAll('.pinned-bar-text > *')).map(
                (e) => e.className || e.tagName
            );
            expect(parts[0]).toContain('pinned-bar-label');
            expect(parts[1].toLowerCase()).toContain('pinned-bar-thumb');
            expect(parts[2]).toContain('pinned-bar-body');
            expect(host.querySelector('.pinned-bar app-pinned-thumb img')?.getAttribute('src')).toBe(
                `${location.origin}/objects/s.webp`
            );
        });

        it('keeps "Unreadable message" for a message we could not open, apart from an empty one', () => {
            store.pinnedMessages.set([
                buildMessage({ id: '65a000000000000000000003', text: null, status: 'no_key', isPinned: true }),
            ]);
            const host = create();
            expect(bodyOf(host)).toBe('Unreadable message');
            expect(host.querySelector('.pinned-bar-body.is-unreadable')).not.toBeNull();
        });

        it('says what a pinned poll is, from the decrypted content', () => {
            store.pinnedMessages.set([
                buildMessage({
                    id: 'p4',
                    text: null,
                    isPinned: true,
                    content: { kind: 'poll', poll: { question: 'Lunch?' } } as unknown as DecryptedMessage['content'],
                }),
            ]);
            const host = create();
            expect(bodyOf(host)).toBe('Poll: Lunch?');
        });
    });

    describe('opening on unread messages (backlog 47)', () => {
        const row = (id: string, live = false): ConversationItem => ({
            kind: 'message',
            message: buildMessage({ id, text: `message ${id}` }),
            key: id,
            live,
        });
        const id = (n: number) => `m${String(n).padStart(3, '0')}`;
        /** 40 read rows, the unread divider as the store derives it, then `unread` more. */
        const withDivider = (unread = 20): ConversationItem[] => [
            ...Array.from({ length: 40 }, (_, i) => row(id(i))),
            { kind: 'unread-divider' },
            ...Array.from({ length: unread }, (_, i) => row(id(40 + i))),
        ];
        const frames = async (count = 4) => {
            for (let i = 0; i < count; i += 1) {
                await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            }
            await new Promise((resolve) => setTimeout(resolve, 0));
        };
        let host: HTMLElement;
        let reading: jasmine.Spy;

        /** Rendered into the page at a real size, since this is all about scroll position and visibility. */
        async function mount(focused = true, before?: (component: ChatViewComponent) => void): Promise<HTMLElement> {
            fixture = TestBed.createComponent(ChatViewComponent);
            before?.(fixture.componentInstance);
            reading = spyOn(
                fixture.componentInstance as unknown as { readingActive(): boolean },
                'readingActive'
            ).and.returnValue(focused);
            fixture.componentRef.setInput('chatId', CHAT_ID);
            host = fixture.nativeElement as HTMLElement;
            host.style.cssText =
                'display:flex;flex-direction:column;position:fixed;top:0;left:0;width:480px;height:640px';
            document.body.appendChild(host);
            fixture.detectChanges();
            await frames();
            fixture.detectChanges();
            return host.querySelector<HTMLElement>('.scroll')!;
        }

        afterEach(() => host?.remove());

        it('renders the divider as its own labelled separator', async () => {
            store.conversation.set(withDivider());
            await mount();

            const divider = host.querySelector('.unread-divider');
            expect(divider?.getAttribute('role')).toBe('separator');
            expect(divider?.textContent).toContain('Unread messages');
        });

        it('lands with the divider at the top of the pane, not at the bottom', async () => {
            store.openAtUnread.set(true);
            store.conversation.set(withDivider());
            const scroll = await mount();
            // And stays there once the content has settled.
            await frames(6);

            const offset =
                host.querySelector('.unread-divider')!.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
            expect(offset).toBeGreaterThanOrEqual(0);
            expect(offset).toBeLessThan(40);
            expect(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight).toBeGreaterThan(200);
            // The first unread message is on screen below it.
            const first = host.querySelector('#msg-' + id(40))!.getBoundingClientRect();
            expect(first.top).toBeLessThan(scroll.getBoundingClientRect().bottom);
        });

        it('opens a chat without unread messages at the bottom, as before', async () => {
            store.conversation.set(Array.from({ length: 60 }, (_, i) => row(id(i))));
            const scroll = await mount();

            expect(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight).toBeLessThan(2);
            expect(host.querySelector('.to-latest')).toBeNull();
        });

        it('marks read only up to the newest message actually on screen', async () => {
            store.openAtUnread.set(true);
            store.conversation.set(withDivider());
            await mount();
            await frames();

            expect(store.markReadUpTo).toHaveBeenCalled();
            const marked = store.markReadUpTo.calls.mostRecent().args[0] as string;
            expect(marked >= id(40))
                .withContext('reached the unread messages on screen')
                .toBeTrue();
            expect(marked < id(59))
                .withContext('not the whole chat')
                .toBeTrue();
            expect(store.markReadUpTo).not.toHaveBeenCalledWith(id(59));
        });

        it('does not mark from what was on screen before the landing scroll', async () => {
            store.openAtUnread.set(true);
            store.conversation.set(withDivider());
            // As if the follow-the-newest helper had snapped to the bottom first and the observer
            // had recorded the newest rows there.
            await mount(true, (component) =>
                (component as unknown as { visibleIds: Set<string> }).visibleIds.add(id(59))
            );
            await frames();

            expect(store.markReadUpTo).toHaveBeenCalled();
            expect(store.markReadUpTo).not.toHaveBeenCalledWith(id(59));
        });

        it('measures a late observer entry against the pane as it is now', async () => {
            store.openAtUnread.set(true);
            store.conversation.set(withDivider());
            await mount();
            await frames();
            store.markReadUpTo.calls.reset();

            // An entry computed before the landing scroll, claiming the newest row was in view.
            const stale = host.querySelector('#msg-' + id(59))!;
            (
                fixture.componentInstance as unknown as {
                    onRowsIntersect(entries: Partial<IntersectionObserverEntry>[]): void;
                }
            ).onRowsIntersect([{ target: stale, isIntersecting: true, intersectionRatio: 1 }]);

            expect(store.markReadUpTo).not.toHaveBeenCalledWith(id(59));
        });

        it('marks more as the reader scrolls down, up to everything at the bottom', async () => {
            store.openAtUnread.set(true);
            store.conversation.set(withDivider());
            const scroll = await mount();

            scroll.scrollTop = scroll.scrollHeight;
            await frames();

            expect(store.markReadUpTo).toHaveBeenCalledWith(id(59));
        });

        it('marks nothing while nobody is looking, and catches up on focus', async () => {
            store.openAtUnread.set(true);
            store.conversation.set(withDivider());
            await mount(false);
            await frames();
            expect(store.markReadUpTo).not.toHaveBeenCalled();

            reading.and.returnValue(true);
            window.dispatchEvent(new Event('focus'));

            expect(store.markReadUpTo).toHaveBeenCalled();
        });

        it('pages forward when a detached window is scrolled to its bottom', async () => {
            store.detachedFromLatest.set(true);
            store.openAtUnread.set(true);
            store.conversation.set(withDivider(80));
            const scroll = await mount();
            expect(store.loadNewer).withContext('far from the bottom on landing').not.toHaveBeenCalled();

            scroll.scrollTop = scroll.scrollHeight;
            fixture.componentInstance.onScroll();

            expect(store.loadNewer).toHaveBeenCalled();
        });

        it('shows the unread count on the button and returns a detached window to the latest', async () => {
            store.activeChat.set({ ...CHAT, unread_count: 12 });
            store.detachedFromLatest.set(true);
            store.openAtUnread.set(true);
            store.conversation.set(withDivider());
            await mount();

            const button = host.querySelector<HTMLButtonElement>('.to-latest')!;
            expect(button.querySelector('.to-latest-count')?.textContent?.trim()).toBe('12');
            expect(button.getAttribute('aria-label')).toContain('12 unread');

            button.click();
            expect(store.returnToLatest).toHaveBeenCalled();
        });

        it('offers the button once scrolled up, and scrolls down without reloading when attached', async () => {
            store.conversation.set(Array.from({ length: 60 }, (_, i) => row(id(i))));
            const scroll = await mount();

            scroll.scrollTop = 0;
            fixture.componentInstance.onScroll();
            fixture.detectChanges();
            const button = host.querySelector<HTMLButtonElement>('.to-latest');
            expect(button).not.toBeNull();
            expect(button!.querySelector('.to-latest-count')).toBeNull();

            button!.click();
            await new Promise((resolve) => setTimeout(resolve, 600));
            expect(store.returnToLatest).not.toHaveBeenCalled();
            expect(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight).toBeLessThan(2);
        });

        it('does not pull a reader who scrolled up down to a new arrival', async () => {
            store.conversation.set(Array.from({ length: 60 }, (_, i) => row(id(i))));
            const scroll = await mount();
            scroll.scrollTop = 100;
            fixture.componentInstance.onScroll();

            store.conversation.set([...store.conversation(), row(id(60), true)]);
            fixture.detectChanges();
            await frames();

            expect(scroll.scrollTop).toBe(100);
        });
    });

    describe('send()', () => {
        /** Round 3, I: an edit while sending is blocked is reported and kept, never silently dropped. */
        it('keeps the edit in the composer and says why while sending is blocked', async () => {
            create();
            store.canSend.set(false);
            fixture.componentInstance.editing.set(buildMessage({ id: 'msg-9', senderId: ME, status: 'ok' }));

            await fixture.componentInstance.send({ text: 'updated', attachments: [] });

            expect(store.editMessage).not.toHaveBeenCalled();
            expect(fixture.componentInstance.editing()?.id).withContext('still editing').toBe('msg-9');
            expect(store.realtimeError()).toContain('Not edited');
        });

        it('routes to editMessage, not send, while editing an existing message', async () => {
            create();
            fixture.componentInstance.editing.set(buildMessage({ id: 'msg-9', senderId: ME, status: 'ok' }));

            await fixture.componentInstance.send({ text: 'updated', attachments: [] });

            expect(store.editMessage).toHaveBeenCalledWith('msg-9', 'updated', []);
            expect(store.send).not.toHaveBeenCalled();
        });

        it('routes to store.send with the reply target when not editing', async () => {
            create();
            const replyTarget = buildMessage({ id: 'msg-5' });
            fixture.componentInstance.startReply(replyTarget);

            await fixture.componentInstance.send({ text: 'hi', attachments: [] });

            expect(store.send).toHaveBeenCalledWith('hi', 'msg-5', []);
        });
    });
});

describe('ChatViewComponent empty state on a custom background', () => {
    it('draws the words in a backing card with colours from the chat variables', () => {
        TestBed.configureTestingModule({
            providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
        });
        const fixture = TestBed.createComponent(ChatViewComponent);
        fixture.detectChanges();
        const host = fixture.nativeElement as HTMLElement;
        document.body.appendChild(host);
        const card = host.querySelector('.placeholder-card') as HTMLElement;
        const title = host.querySelector('.placeholder-title') as HTMLElement;
        expect(card).not.toBeNull();
        expect(getComputedStyle(card).backgroundColor).toBe('rgba(0, 0, 0, 0)');
        host.style.setProperty('--chat-overlay-bg', 'rgb(1 2 3 / 62%)');
        host.style.setProperty('--chat-meta-accent', 'rgb(250 250 250)');
        expect(getComputedStyle(card).backgroundColor).toContain('1, 2, 3');
        expect(getComputedStyle(title).color).toBe('rgb(250, 250, 250)');
        host.remove();
    });
});
