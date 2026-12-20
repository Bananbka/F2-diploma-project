import { NgTemplateOutlet } from '@angular/common';
import { DatePipe } from '@angular/common';
import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    computed,
    effect,
    ElementRef,
    inject,
    Injector,
    input,
    signal,
} from '@angular/core';
import { Router } from '@angular/router';
import {
    Archive,
    ArchiveRestore,
    ArrowLeft,
    Ban,
    Bell,
    BellOff,
    BookmarkPlus,
    Check,
    ChevronRight,
    Copy,
    Crown,
    Download,
    Eraser,
    Link,
    Lock,
    LogOut,
    LucideAngularModule,
    MessageSquare,
    Search,
    Shield,
    ShieldAlert,
    ShieldCheck,
    ShieldOff,
    Trash2,
    UserMinus,
    UserPlus,
    X,
} from 'lucide-angular';
import { firstValueFrom } from 'rxjs';

import { Chat, InviteLink, ParticipantRole, UserSearchResult } from '../../../core/models/chat.model';
import { ChatRoster } from '../../../core/models/crypto.model';
import { isSearchableQuery } from '../../../core/models/user-search';
import { ChatApiService } from '../../../core/services/chat-api.service';
import { ChatPanelStoreService } from '../../../core/services/chat-panel-store.service';
import {
    CHAT_NOT_ALLOWED_NOTICE,
    ChatStoreService,
    PRIVATE_CHAT_MISMATCH_NOTICE,
} from '../../../core/services/chat-store.service';
import { ContactsStoreService } from '../../../core/services/contacts-store.service';
import { CryptoApiService } from '../../../core/services/crypto-api.service';
import { httpErrorCode, MembershipMismatchError } from '../../../core/services/crypto-errors';
import { DirectoryService } from '../../../core/services/directory.service';
import { PrivacyStoreService } from '../../../core/services/privacy-store.service';
import { SessionService } from '../../../core/services/session.service';
import { AvatarComponent } from '../../../shared/ui/avatar/avatar.component';
import { ConfirmRequest, ConfirmService } from '../../../shared/ui/confirm-dialog/confirm.service';
import { ContextMenuDirective, ContextMenuProvider } from '../../../shared/ui/context-menu/context-menu.directive';
import { ContextMenuEntry } from '../../../shared/ui/context-menu/context-menu.model';
import { HelpTipComponent } from '../../../shared/ui/help-tip/help-tip.component';
import { SelectComponent, SelectOption } from '../../../shared/ui/select/select.component';
import { SkeletonComponent } from '../../../shared/ui/skeleton/skeleton.component';
import { SkeletonRegionComponent } from '../../../shared/ui/skeleton/skeleton-region.component';
import { avatarKindFor, DELETED_USER_LABEL, safetyNumberGroups } from '../../../shared/utils/display';
import { EncryptionPanelComponent } from '../encryption-panel/encryption-panel.component';
import { ExportDialogComponent } from '../export-dialog/export-dialog.component';
import { rosterMatchesMembers } from '../roster-commitment';
import { SafetyNumberComponent } from '../safety-number/safety-number.component';

/** Mirrors the server's `ROLE_RANK`: removal needs a strictly higher rank than the target. */
const MEMBER_RANK: Record<ParticipantRole, number> = { owner: 3, admin: 2, member: 1 };

/** `main` is Members for a group or channel and Profile for a private chat. */
export type InfoTab = 'main' | 'encryption' | 'settings' | 'data';

const INFO_TABS: readonly InfoTab[] = ['main', 'encryption', 'settings', 'data'];
const TAB_KEY = 'chat-info-tab';

function readStoredTab(): InfoTab {
    try {
        const value = sessionStorage.getItem(TAB_KEY);
        return INFO_TABS.find((tab) => tab === value) ?? 'main';
    } catch {
        return 'main';
    }
}

export interface MemberRow {
    userId: string;
    name: string;
    username: string | null;
    avatarUrl: string | null;
    resolved: boolean;
    role: ParticipantRole | null;
    isMe: boolean;
    /** True when the roster publishes an identity key for this member's device. */
    hasKeys: boolean;
    /** The account was deleted; its retained keys verify old messages but receive nothing. */
    deleted: boolean;
}

@Component({
    selector: 'app-chat-info',
    imports: [HelpTipComponent, SkeletonComponent, SkeletonRegionComponent, 
        SafetyNumberComponent,
        LucideAngularModule,
        AvatarComponent,
        NgTemplateOutlet,
        EncryptionPanelComponent,
        SelectComponent,
        DatePipe,
        ExportDialogComponent,
        ContextMenuDirective,
    ],
    templateUrl: './chat-info.component.html',
    styleUrl: './chat-info.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { '[class.is-embedded]': 'embedded()' },
})
export class ChatInfoComponent {
    private readonly chatApi = inject(ChatApiService);
    private readonly contactsStore = inject(ContactsStoreService);
    private readonly privacy = inject(PrivacyStoreService);
    private readonly cryptoApi = inject(CryptoApiService);
    private readonly directory = inject(DirectoryService);
    private readonly session = inject(SessionService);
    private readonly store = inject(ChatStoreService);
    private readonly router = inject(Router);
    private readonly confirm = inject(ConfirmService);
    private readonly injector = inject(Injector);
    private readonly panelStore = inject(ChatPanelStoreService);
    private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);

    readonly chatId = input.required<string>();
    /** Shown inside the conversation's side panel (Profile tab) instead of as its own screen. */
    readonly embedded = input(false);

    readonly chat = signal<Chat | null>(null);
    readonly roster = signal<ChatRoster | null>(null);
    readonly safetyNumber = signal<string | null>(null);
    readonly loading = signal(true);
    readonly error = signal<string | null>(null);
    readonly busy = signal(false);
    /** A failed action. Shown inline above the content; only a failed load replaces the content. */
    readonly actionError = signal<string | null>(null);

    /** Selected tab, kept for the session so reopening the panel lands where the user left off. */
    readonly tab = signal<InfoTab>(readStoredTab());
    /** The member whose profile is open in place of the tabs, if any. */
    readonly selectedMemberId = signal<string | null>(null);
    /** The selected member's safety number, shown inline in place of their profile. */
    readonly safetyOpen = signal(false);

    readonly addOpen = signal(false);
    readonly addQuery = signal('');
    readonly addResults = signal<UserSearchResult[]>([]);
    /** Derived from the shared contacts store, so it is right after a reload and updates at once. */
    readonly savedIds = computed(() => new Set(this.contactsStore.contacts().map((c) => c.contact_id)));
    /** The contact whose alias is being edited inline, and the draft text. */
    readonly renamingContact = signal<string | null>(null);
    readonly aliasDraft = signal('');

    isSaved(userId: string): boolean {
        return this.savedIds().has(userId);
    }

    startRenameContact(member: MemberRow): void {
        this.aliasDraft.set(this.contactsStore.contactFor(member.userId)?.alias_name ?? '');
        this.renamingContact.set(member.userId);
    }

    async commitRenameContact(member: MemberRow): Promise<void> {
        if (this.renamingContact() !== member.userId) {
            return;
        }
        this.renamingContact.set(null);
        const contact = this.contactsStore.contactFor(member.userId);
        if (!contact || (contact.alias_name ?? '') === this.aliasDraft().trim()) {
            return;
        }
        if (await this.contactsStore.rename(contact, this.aliasDraft())) {
            await this.directory.warm();
            void this.store.loadChats();
        } else {
            this.actionError.set('Could not rename that contact.');
        }
    }

    async removeContact(member: MemberRow): Promise<void> {
        const contact = this.contactsStore.contactFor(member.userId);
        if (!contact) {
            return;
        }
        const confirmed = await this.confirm.ask({
            title: 'Remove contact?',
            message: `${member.name} is removed from your contacts. Your chat with them is not affected.`,
            confirmLabel: 'Remove',
            danger: true,
        });
        if (!confirmed) {
            return;
        }
        if (await this.contactsStore.remove(contact)) {
            await this.directory.warm();
            void this.store.loadChats();
        } else {
            this.actionError.set('Could not remove that contact.');
        }
    }

    /** The peer's picture. The detail endpoint leaves it NULL for private chats, so fall back to the list entry and the directory. */
    readonly headerAvatarUrl = computed(() => {
        const chat = this.chat();
        if (!chat || chat.peer_is_deleted) {
            return null;
        }
        if (chat.chat_type !== 'private') {
            return chat.avatar_url;
        }
        const fromList = this.store.chats().find((c) => c.id === chat.id)?.avatar_url;
        return chat.avatar_url ?? fromList ?? this.peer()?.avatarUrl ?? null;
    });

    private addTimer: ReturnType<typeof setTimeout> | null = null;

    /**
     * The anti-ghost check, run here as well as before key distribution (`rosterMatchesMembers`).
     * This screen shows the roster, so it is where a failure has to be visible. Null until a roster
     * has been fetched: nothing was checked, so nothing may be claimed.
     *
     * The members listed below come from the chat's participants, not from the roster, so the roster
     * must also name nobody outside that list: otherwise "matches" would be said of a list that
     * leaves out someone the keys go to. Both were fetched by the same `load`.
     */
    readonly memberSetVerified = computed(() => {
        const roster = this.roster();
        const chat = this.chat();
        if (!roster || !chat) {
            return null;
        }
        return rosterMatchesMembers(
            roster,
            chat.participants.map((p) => p.user_id)
        );
    });

    /**
     * The "Encrypted" badge (once "Key epoch verified", which read as a person having been verified) claims more than the commitment check: a reader takes it
     * for "this chat's keys are fine". Withheld while a verified member's key changed or the send
     * path raised a membership alarm, either of which this screen's own roster check cannot see.
     */
    readonly epochBadgeAllowed = computed(
        () => this.store.keyChangedPeers().length === 0 && this.store.memberVerificationError() === null
    );

    readonly avatarKindFor = avatarKindFor;

    readonly tabs = computed<{ id: InfoTab; label: string }[]>(() => [
        { id: 'main', label: this.isPrivate() ? 'Profile' : this.isChannel() ? 'Subscribers' : 'Members' },
        // A private chat keeps its Encryption card on the Profile tab, next to the one person it concerns.
        ...(this.isPrivate() ? [] : [{ id: 'encryption' as const, label: 'Encryption' }]),
        { id: 'settings', label: 'Settings' },
        { id: 'data', label: 'Data' },
    ]);

    /** From the Encryption tab: open that member's safety number inline, with the usual back arrow. */
    openSafetyFor(userId: string): void {
        const member = this.members().find((m) => m.userId === userId);
        if (member) {
            this.openSafety(member);
        }
    }

    readonly isPrivate = computed(() => this.chat()?.chat_type === 'private');
    readonly isChannel = computed(() => this.chat()?.chat_type === 'channel');

    /**
     * The name to show for this chat.
     *
     * `GET /chats/{id}` returns the raw `Chat.title` column, which is NULL for every private chat —
     * the counterpart's name is only computed by the list endpoint's `enrich_chats_with_mongo_data`.
     * So for a private chat the title comes from the other participant instead, which is what the
     * user actually thinks of as the chat's name.
     */
    readonly title = computed(() => {
        const chat = this.chat();
        if (!chat) {
            return '';
        }

        if (chat.chat_type === 'private' && chat.peer_is_deleted) {
            return DELETED_USER_LABEL;
        }

        if (chat.chat_type === 'private') {
            // The chat list *does* carry the resolved counterpart name, so prefer it and fall back
            // to the directory only when this screen was opened without the list loaded.
            const fromList = this.store.chats().find((c) => c.id === chat.id)?.title;
            if (fromList) {
                return fromList;
            }

            const peer = chat.participants.find((p) => p.user_id !== this.session.user()?.id);
            return peer ? this.directory.lookup(peer.user_id).name : 'Private chat';
        }

        return chat.title ?? (chat.chat_type === 'channel' ? 'Channel' : 'Untitled group');
    });

    readonly members = computed<MemberRow[]>(() => {
        const chat = this.chat();
        const roster = this.roster();
        if (!chat) {
            return [];
        }

        const keyed = new Set(roster?.members.map((m) => m.user_id) ?? []);
        const me = this.session.user()?.id;

        return chat.participants.map((participant) => {
            const identity = this.directory.lookup(participant.user_id);
            return {
                userId: participant.user_id,
                name: identity.name,
                username: identity.username,
                avatarUrl: identity.avatarUrl,
                resolved: identity.resolved,
                role: participant.role,
                isMe: participant.user_id === me,
                hasKeys: keyed.has(participant.user_id),
                deleted: identity.deleted === true || (chat.peer_is_deleted === true && participant.user_id !== me),
            };
        });
    });

    readonly selectedMember = computed(() => {
        const id = this.selectedMemberId();
        return id ? (this.members().find((m) => m.userId === id) ?? null) : null;
    });

    /** The counterpart in a private chat, shown on the Profile tab. */
    readonly peer = computed(() => (this.isPrivate() ? (this.members().find((m) => !m.isMe) ?? null) : null));

    readonly peerId = computed(() => this.members().find((m) => !m.isMe)?.userId ?? null);
    /** The counterpart's handle in a private chat. Never shown for a deleted account. */
    readonly peerUsername = computed(() => {
        const peer = this.isPrivate() ? this.members().find((m) => !m.isMe) : undefined;
        return peer && !peer.deleted ? peer.username : null;
    });
    readonly membersWithoutKeys = computed(() => this.members().filter((m) => !m.hasKeys && !m.deleted).length);
    readonly safetyPreview = computed(() => safetyNumberGroups(this.safetyNumber() ?? '').slice(0, 3));

    /** Only an owner or admin may change membership; the API rejects a member outright. */
    readonly canManage = computed(() => {
        const me = this.members().find((m) => m.isMe);
        return me?.role === 'owner' || me?.role === 'admin';
    });

    /** Transferring ownership and deleting the chat are the owner's alone. */
    readonly isOwner = computed(() => this.members().find((m) => m.isMe)?.role === 'owner');

    /**
     * An owner cannot leave — the server refuses, because a chat with no owner has nobody who can
     * ever delete it or hand it on. Saying so up front is better than letting them press Leave and
     * receive a refusal with no indication of what to do instead.
     */
    readonly ownerMustTransferFirst = computed(() => this.isOwner() && !this.isPrivate());

    /**
     * Which destructive action is armed, if any: `delete`, `owner:<userId>`, or `revoke:<linkId>`.
     *
     * A two-step press rather than `window.confirm`. The native dialog is unstyled, sits outside
     * the app's own language, and is suppressible by the browser — a poor fit for the actions here
     * that cannot be undone.
     */
    readonly confirming = signal<string | null>(null);

    readonly arrowLeftIcon = ArrowLeft;
    readonly chevronRightIcon = ChevronRight;
    readonly shieldIcon = Shield;
    readonly shieldCheckIcon = ShieldCheck;
    readonly lockIcon = Lock;
    readonly shieldAlertIcon = ShieldAlert;
    readonly shieldOffIcon = ShieldOff;
    readonly logOutIcon = LogOut;
    readonly trashIcon = Trash2;
    readonly userMinusIcon = UserMinus;
    readonly userPlusIcon = UserPlus;
    readonly searchIcon = Search;
    readonly bookmarkIcon = BookmarkPlus;
    readonly banIcon = Ban;
    readonly checkIcon = Check;
    readonly crownIcon = Crown;
    readonly xIcon = X;
    readonly downloadIcon = Download;
    readonly eraserIcon = Eraser;
    readonly messageIcon = MessageSquare;
    /** The export dialog is open. */
    readonly exportOpen = signal(false);
    readonly bellIcon = Bell;
    readonly bellOffIcon = BellOff;
    readonly archiveIcon = Archive;
    readonly unarchiveIcon = ArchiveRestore;
    readonly linkIcon = Link;
    readonly copyIcon = Copy;

    /**
     * Active invite links for this chat, ADMIN/OWNER only. `is_active` filters revoked/expired/
     * used-up links out client-side too, in case the server ever returns a link that just crossed
     * one of those thresholds between fetch and render.
     */
    readonly inviteLinks = signal<InviteLink[]>([]);
    readonly inviteLinksLoading = signal(false);
    readonly inviteBusy = signal(false);
    readonly inviteError = signal<string | null>(null);
    readonly activeInviteLinks = computed(() => this.inviteLinks().filter((l) => l.is_active));

    /** A couple of presets rather than a raw date/number input — this is a rare, low-stakes action. */
    readonly expiryOptions: readonly SelectOption[] = [
        { value: 'none', label: 'Never' },
        { value: '1d', label: 'In 1 day' },
        { value: '7d', label: 'In 7 days' },
    ];
    readonly usesOptions: readonly SelectOption[] = [
        { value: 'none', label: 'No limit' },
        { value: '1', label: '1 use' },
        { value: '10', label: '10 uses' },
    ];
    readonly roleOptions: readonly SelectOption[] = [
        { value: 'admin', label: 'Admin' },
        { value: 'member', label: 'Member' },
    ];
    readonly expiryPreset = signal<'none' | '1d' | '7d'>('none');
    readonly maxUsesPreset = signal<'none' | '1' | '10'>('none');

    /** The token just copied, so the button can say "Copied" briefly instead of nothing at all. */
    readonly copiedToken = signal<string | null>(null);
    private copiedTimer: ReturnType<typeof setTimeout> | null = null;

    /** Same gate as membership management — ADMIN/OWNER, and private chats have no invite links. */
    readonly canManageInvites = computed(() => this.canManage() && !this.isPrivate());

    /**
     * Indefinite, not a duration picker: the server has no "mute forever" flag, only a nullable
     * timestamp (`MuteChatRequest`), so an indefinite mute is expressed as a timestamp far enough
     * in the future. A hundred years is comfortably beyond "forever" for this app's purposes
     * without touching any date-math edge case a smaller offset might.
     */
    private static readonly INDEFINITE_MUTE_MS = 100 * 365 * 24 * 60 * 60 * 1000;

    /**
     * Read through the store's chat list rather than the local `chat` signal: `setMuted` updates
     * `store.chats`, and this stays in sync with the sidebar without a second round trip.
     */
    readonly isMuted = computed(() => {
        const fromStore = this.store.chats().find((c) => c.id === this.chatId())?.is_muted;
        return fromStore ?? false;
    });

    /** Archived for this user only; read through the store so it follows the sidebar and other devices. */
    readonly isArchived = computed(() => this.store.chats().find((c) => c.id === this.chatId())?.is_archived === true);

    /** Archive or unarchive. Per-user and silent to everyone else; the store explains a failure. */
    async toggleArchive(): Promise<void> {
        await this.store.setArchived(this.chatId(), !this.isArchived());
    }

    constructor() {
        effect(() => void this.load(this.chatId()));
        // Read once so the Block / Unblock tile knows who is already blocked.
        void this.privacy.loadBlocked();

        // Remember where the user is, per chat, so coming back from another route lands in the same
        // place. Gated on `loading` (read first, so it is tracked): mid-load the signals are reset
        // and would overwrite the saved state before it has been restored.
        effect(() => {
            const loading = this.loading();
            const chatId = this.chatId();
            const tab = this.tab();
            const memberId = this.selectedMemberId();
            const safetyOpen = this.safetyOpen();
            if (!loading) {
                this.panelStore.saveInfoState(chatId, { tab, memberId, safetyOpen: memberId !== null && safetyOpen });
            }
        });
    }

    selectTab(tab: InfoTab): void {
        this.actionError.set(null);
        this.tab.set(tab);
        try {
            sessionStorage.setItem(TAB_KEY, tab);
        } catch {
            // Preference only.
        }
    }

    /** Roving tabindex: arrows/Home/End move between tabs and select them. */
    onTabKeydown(event: KeyboardEvent, host: HTMLElement): void {
        const order = this.tabs().map((t) => t.id);
        const index = order.indexOf(this.tab());
        let next: number;
        switch (event.key) {
            case 'ArrowRight':
                next = (index + 1) % order.length;
                break;
            case 'ArrowLeft':
                next = (index - 1 + order.length) % order.length;
                break;
            case 'Home':
                next = 0;
                break;
            case 'End':
                next = order.length - 1;
                break;
            default:
                return;
        }
        event.preventDefault();
        this.selectTab(order[next]);
        host.querySelector<HTMLElement>(`#chat-info-tab-${order[next]}`)?.focus();
    }

    openMember(member: MemberRow): void {
        this.actionError.set(null);
        this.selectedMemberId.set(member.userId);
        this.safetyOpen.set(false);
        afterNextRender(() => this.element.nativeElement.querySelector<HTMLElement>('.sub-back')?.focus(), {
            injector: this.injector,
        });
    }

    /** Back to the list; focus returns to the row that was opened, which is re-rendered by then. */
    closeMember(): void {
        const id = this.selectedMemberId();
        this.actionError.set(null);
        this.selectedMemberId.set(null);
        this.safetyOpen.set(false);
        if (id) {
            afterNextRender(
                () => this.element.nativeElement.querySelector<HTMLElement>(`[data-member-id="${id}"]`)?.focus(),
                { injector: this.injector }
            );
        }
    }

    /** Escape inside a member profile goes back one level and is not seen by the panel's own handler. */
    onMemberEscape(event: Event): void {
        event.preventDefault();
        event.stopPropagation();
        if (this.safetyOpen()) {
            this.closeSafety();
        } else {
            this.closeMember();
        }
    }

    /** Show the member's safety number inside the panel rather than navigating away from it. */
    openSafety(member: MemberRow): void {
        this.actionError.set(null);
        this.selectedMemberId.set(member.userId);
        this.safetyOpen.set(true);
        afterNextRender(() => this.element.nativeElement.querySelector<HTMLElement>('.sub-back')?.focus(), {
            injector: this.injector,
        });
    }

    /** Back from the safety number to the member's profile. */
    closeSafety(): void {
        this.safetyOpen.set(false);
        afterNextRender(() => this.element.nativeElement.querySelector<HTMLElement>('.sub-back')?.focus(), {
            injector: this.injector,
        });
    }

    /** Try the load again after it failed. */
    retry(): void {
        void this.load(this.chatId());
    }

    /** Open (or create) the private chat with this member. The server returns the existing one if there is one. */
    async messageMember(member: MemberRow): Promise<void> {
        this.busy.set(true);
        try {
            const chat = await firstValueFrom(this.chatApi.createPrivateChat(member.userId));
            // Pinned to the person chosen here; a response naming anyone else is not opened.
            this.store.adoptCreatedPrivateChat(chat, member.userId);
            // The chat exists now; a failed list refresh must not strand the user on this screen.
            try {
                await this.store.loadChats();
            } catch {
                // The list catches up on the next refresh or realtime event.
            }
            await this.router.navigate(['/chats', chat.id]);
        } catch (error) {
            // A refused chat is an alarm with its own wording, not an ordinary failure to open.
            this.actionError.set(
                error instanceof MembershipMismatchError
                    ? PRIVATE_CHAT_MISMATCH_NOTICE
                    : httpErrorCode(error) === 'CHAT_NOT_ALLOWED'
                      ? CHAT_NOT_ALLOWED_NOTICE
                      : 'Could not open a chat with that person.'
            );
        } finally {
            this.busy.set(false);
        }
    }

    async confirmMakeOwner(member: MemberRow): Promise<void> {
        await this.confirmThen(
            {
                title: 'Make this member the owner?',
                message: `${member.name} becomes the owner and you become an admin. Only they can hand it back.`,
                confirmLabel: 'Make owner',
            },
            async () => {
                this.confirming.set(`owner:${member.userId}`);
                await this.transferOwnership(member.userId);
            }
        );
    }

    async confirmRemove(member: MemberRow): Promise<void> {
        await this.confirmThen(
            {
                title: 'Remove this member?',
                message: `${member.name} is removed and the chat rotates its keys, so they cannot read anything sent afterwards.`,
                confirmLabel: 'Remove',
                danger: true,
            },
            async () => {
                if (await this.removeMember(member.userId)) {
                    this.closeMember();
                }
            }
        );
    }

    async clearHistory(): Promise<void> {
        await this.confirmThen(
            {
                title: 'Clear history?',
                message:
                    'This clears the conversation for you only. Everyone else keeps their copy, and new messages will still arrive.',
                confirmLabel: 'Clear history',
                danger: true,
            },
            async () => {
                if (!(await this.store.clearHistory(this.chatId()))) {
                    this.actionError.set('Could not clear the history.');
                }
            }
        );
    }

    private async load(chatId: string): Promise<void> {
        this.loading.set(true);
        this.error.set(null);
        // The panel keeps one instance across chat switches, so nothing from the previous chat may
        // survive into this one (a stale roster would be verified against the wrong epoch).
        this.chat.set(null);
        this.roster.set(null);
        this.safetyNumber.set(null);
        this.inviteLinks.set([]);
        this.selectedMemberId.set(null);
        this.safetyOpen.set(false);
        // Another chat starts from the default; the same chat (route round-trip, reload after an
        // add) resumes where it was.
        const saved = this.panelStore.infoState(chatId);
        this.tab.set(saved?.tab ?? readStoredTab());

        try {
            // `GET /chats/{id}` is the only endpoint that populates participants — the list endpoint
            // returns plain dicts with no participants key at all.
            const chat = await firstValueFrom(this.chatApi.getChat(chatId));
            this.chat.set(chat);

            // The two endpoints hold complementary halves of the same fact: the list has the
            // counterpart's resolved name but no participants, the detail has participants but a NULL
            // title. Pairing them here teaches the directory a name it could not otherwise learn,
            // which is what stops DM messages rendering as "Member 1a2b3c4d".
            if (chat.chat_type === 'private') {
                const peer = chat.participants.find((p) => p.user_id !== this.session.user()?.id);
                const listChat = this.store.chats().find((c) => c.id === chatId);
                const listTitle = listChat?.title ?? null;
                if (peer) {
                    this.directory.rememberPrivateChatPeer(
                        peer.user_id,
                        listTitle,
                        listChat?.avatar_url ?? chat.avatar_url
                    );
                }
            }

            if (chat.chat_type !== 'channel') {
                try {
                    this.roster.set(await firstValueFrom(this.cryptoApi.getRoster(chatId)));
                } catch {
                    this.roster.set(null);
                }
            }

            const peer = chat.participants.find((p) => p.user_id !== this.session.user()?.id);
            if (chat.chat_type === 'private' && peer) {
                try {
                    this.safetyNumber.set(await firstValueFrom(this.cryptoApi.getSafetyNumber(peer.user_id)));
                } catch {
                    this.safetyNumber.set(null);
                }
            }

            // A remembered member who has since left (or been removed) is dropped, not shown blank.
            if (saved?.memberId) {
                const member = this.members().find((m) => m.userId === saved.memberId);
                if (member) {
                    this.selectedMemberId.set(member.userId);
                    this.safetyOpen.set(saved.safetyOpen && this.canShowSafety(member));
                }
            }

            if (this.canManageInvites()) {
                await this.loadInviteLinks(chatId);
            }
        } catch {
            this.error.set('Could not load this chat.');
        } finally {
            this.loading.set(false);
        }
    }

    canShowSafety(member: MemberRow): boolean {
        return !member.isMe && !member.deleted && member.hasKeys && !this.isChannel();
    }

    private async loadInviteLinks(chatId: string): Promise<void> {
        this.inviteLinksLoading.set(true);
        try {
            this.inviteLinks.set(await firstValueFrom(this.chatApi.listInviteLinks(chatId)));
        } catch {
            this.inviteLinks.set([]);
        } finally {
            this.inviteLinksLoading.set(false);
        }
    }

    private presetExpiresAt(): string | undefined {
        const preset = this.expiryPreset();
        if (preset === 'none') {
            return undefined;
        }
        const days = preset === '1d' ? 1 : 7;
        return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    }

    private presetMaxUses(): number | undefined {
        const preset = this.maxUsesPreset();
        return preset === 'none' ? undefined : Number(preset);
    }

    async createInviteLink(): Promise<void> {
        this.inviteBusy.set(true);
        this.inviteError.set(null);
        try {
            const link = await firstValueFrom(
                this.chatApi.createInviteLink(this.chatId(), this.presetExpiresAt(), this.presetMaxUses())
            );
            this.inviteLinks.update((links) => [link, ...links]);
        } catch {
            this.inviteError.set('Could not create an invite link.');
        } finally {
            this.inviteBusy.set(false);
        }
    }

    /**
     * Revoke an invite link. Two-step like transferring ownership or deleting the chat: revoking is
     * irreversible, and unlike those two, a wrong tap here fires on the same row as "copy", right next
     * to it.
     */
    async revokeInviteLink(link: InviteLink): Promise<void> {
        if (this.confirming() !== `revoke:${link.id}`) {
            this.confirming.set(`revoke:${link.id}`);
            return;
        }

        this.confirming.set(null);
        this.inviteBusy.set(true);
        this.inviteError.set(null);
        try {
            const revoked = await firstValueFrom(this.chatApi.revokeInviteLink(link.token));
            this.inviteLinks.update((links) => links.map((l) => (l.id === revoked.id ? revoked : l)));
        } catch {
            this.inviteError.set('Could not revoke that invite link.');
        } finally {
            this.inviteBusy.set(false);
        }
    }

    inviteLinkUrl(link: InviteLink): string {
        return `${location.origin}/join/${link.token}`;
    }

    async copyInviteLink(link: InviteLink): Promise<void> {
        try {
            await navigator.clipboard.writeText(this.inviteLinkUrl(link));
        } catch {
            this.inviteError.set('Could not copy the link.');
            return;
        }

        this.copiedToken.set(link.token);
        if (this.copiedTimer) {
            clearTimeout(this.copiedTimer);
        }
        this.copiedTimer = setTimeout(() => this.copiedToken.set(null), 2000);
    }

    /**
     * Only an owner may change roles, the target must not be you, and OWNER cannot be granted.
     *
     * All three are enforced server-side; mirroring them here is about not offering a control that
     * would be rejected. Private chats give both participants MEMBER and no OWNER, so this is
     * unreachable there by construction.
     */
    canChangeRole(member: MemberRow): boolean {
        // The server's `change_role` is owner-only; an admin would be shown a control that always fails.
        return this.isOwner() && !member.isMe && member.role !== 'owner' && !this.isPrivate();
    }

    /**
     * Removal follows the server's rank rule: the actor must outrank the target strictly, so an
     * owner can remove admins and members, an admin can remove members only, and nobody removes an
     * equal or a superior.
     */
    canRemove(member: MemberRow): boolean {
        const me = this.members().find((m) => m.isMe);
        if (!me?.role || !member.role || member.isMe) {
            return false;
        }
        return MEMBER_RANK[me.role] > MEMBER_RANK[member.role];
    }

    /** Only the owner, and only to someone who is not already the owner. */
    canTransferTo(member: MemberRow): boolean {
        return this.isOwner() && !member.isMe && member.role !== 'owner' && !this.isPrivate();
    }

    /**
     * Hand the chat to someone else, demoting yourself to admin.
     *
     * Two-step rather than immediate: it is irreversible from this side — once done, only the new
     * owner can hand it back — and it is the precondition for an owner ever leaving the chat.
     */
    async transferOwnership(userId: string): Promise<void> {
        if (this.confirming() !== `owner:${userId}`) {
            this.confirming.set(`owner:${userId}`);
            return;
        }

        this.confirming.set(null);
        this.busy.set(true);
        try {
            await firstValueFrom(this.chatApi.transferOwnership(this.chatId(), userId));
            await this.load(this.chatId());
            await this.store.loadChats();
        } catch {
            this.actionError.set('Could not transfer ownership.');
        } finally {
            this.busy.set(false);
        }
    }

    /**
     * Delete the chat and every message in it, for everyone.
     *
     * Two-step for the obvious reason, and worded as "for everyone" rather than "delete chat":
     * the destructive scope is the thing a user is most likely to misjudge, since in most
     * messengers deleting a conversation only removes your own copy.
     */
    async deleteChat(): Promise<void> {
        const noun = this.isChannel() ? 'channel' : 'chat';
        const confirmed = await this.confirm.ask({
            title: `Delete ${noun} for everyone?`,
            message: `Deleting removes the ${noun} and every message in it for everyone, not just for you. This cannot be undone.`,
            confirmLabel: 'Delete permanently',
            danger: true,
        });
        if (!confirmed) {
            return;
        }

        this.busy.set(true);
        try {
            await firstValueFrom(this.chatApi.deleteChat(this.chatId()));
            this.store.activeChatId.set(null);
            await this.store.loadChats();
            await this.router.navigate(['/chats']);
        } catch {
            this.actionError.set('Could not delete this chat.');
        } finally {
            this.busy.set(false);
        }
    }

    cancelConfirm(): void {
        this.confirming.set(null);
    }

    async setRole(userId: string, role: ParticipantRole): Promise<void> {
        this.busy.set(true);
        try {
            await firstValueFrom(this.chatApi.changeRole(this.chatId(), userId, role));
            await this.load(this.chatId());
        } catch {
            this.actionError.set('Could not change that role.');
        } finally {
            this.busy.set(false);
        }
    }

    /**
     * Save someone as a contact.
     *
     * Worth having beyond convenience: the contact list is one of the few id-keyed name sources, so
     * adding one is what makes this person resolvable by name everywhere else.
     */
    async addContact(member: MemberRow): Promise<void> {
        this.busy.set(true);
        try {
            if (!(await this.contactsStore.add(member.userId, member.name))) {
                throw new Error('add failed');
            }
            await this.directory.warm();
            void this.store.loadChats();
        } catch {
            this.actionError.set('Could not add that contact.');
        } finally {
            this.busy.set(false);
        }
    }

    /** Whether the private-chat counterpart is on the signed-in user's block list. */
    readonly peerBlocked = computed(() => {
        const id = this.peerId();
        return !!id && this.privacy.blockedIds().has(id);
    });
    /** The block list has been read, so "Block" is not offered on a guess about who is already blocked. */
    readonly blockedKnown = this.privacy.blockedLoaded;

    /** Block or unblock the other person. Blocking asks first; undoing it does not. */
    async toggleBlock(member: MemberRow): Promise<void> {
        this.actionError.set(null);
        if (this.peerBlocked()) {
            this.busy.set(true);
            const ok = await this.privacy.unblock(member.userId);
            this.busy.set(false);
            if (!ok) {
                this.actionError.set('Could not unblock that person.');
            }
            return;
        }
        const confirmed = await this.confirm.ask({
            title: `Block ${member.name}?`,
            message:
                'They will not be able to start a private chat with you, and they will not see when you are online or typing. ' +
                'Your existing chat and its messages stay as they are. You can unblock them here or in Settings.',
            confirmLabel: 'Block',
            danger: true,
        });
        if (!confirmed) {
            return;
        }
        this.busy.set(true);
        const ok = await this.privacy.block({
            id: member.userId,
            full_name: member.name,
            username: member.username ?? '',
            avatar_url: member.avatarUrl ?? null,
        });
        this.busy.set(false);
        if (!ok) {
            this.actionError.set('Could not block that person.');
        }
    }

    async searchPeople(query: string): Promise<void> {
        this.addQuery.set(query);

        if (this.addTimer) {
            clearTimeout(this.addTimer);
        }
        if (!isSearchableQuery(query)) {
            this.addResults.set([]);
            return;
        }

        this.addTimer = setTimeout(async () => {
            const existing = new Set(this.members().map((m) => m.userId));
            try {
                const found = await this.directory.search(query.trim(), 20);
                this.addResults.set(found.filter((p) => !existing.has(p.id)));
            } catch {
                this.addResults.set([]);
            }
        }, 250);
    }

    /**
     * Add someone to the chat.
     *
     * Membership changes rotate the key epoch, so everyone re-mints a chain and the joiner is
     * covered by the new one. That is why this reloads the roster rather than patching it locally.
     */
    async addParticipant(person: UserSearchResult): Promise<void> {
        this.busy.set(true);
        try {
            await firstValueFrom(this.chatApi.addParticipants(this.chatId(), [person.id]));
            this.addQuery.set('');
            this.addResults.set([]);
            this.addOpen.set(false);
            await this.load(this.chatId());
            await this.store.loadChats();
        } catch {
            this.actionError.set('Could not add that person.');
        } finally {
            this.busy.set(false);
        }
    }

    /**
     * Right-click menu for one roster row. Each entry reuses the predicate of the inline control it
     * mirrors (`canChangeRole`, `canTransferTo`, `canRemove`), which in turn follow the server's
     * rules; the server remains the enforcement, this only avoids offering what it would refuse. The
     * destructive entries ask first, since a menu item is one stray click away.
     */
    memberMenu(member: MemberRow): ContextMenuProvider {
        return () => {
            const entries: ContextMenuEntry[] = [];

            if (!member.isMe && !member.deleted && member.hasKeys && !this.isChannel()) {
                entries.push({
                    icon: ShieldCheck,
                    label: 'Safety number',
                    action: () => this.openSafety(member),
                });
            }
            if (!member.isMe && !member.deleted && !this.isPrivate()) {
                entries.push({
                    icon: MessageSquare,
                    label: 'Message',
                    action: () => void this.messageMember(member),
                });
            }
            if (!member.isMe && !member.deleted && !this.isSaved(member.userId)) {
                entries.push({
                    icon: BookmarkPlus,
                    label: 'Save as contact',
                    action: () => void this.addContact(member),
                });
            }
            if (this.canChangeRole(member)) {
                const next: ParticipantRole = member.role === 'admin' ? 'member' : 'admin';
                entries.push({
                    icon: UserPlus,
                    label: next === 'admin' ? 'Make admin' : 'Make member',
                    action: () => void this.setRole(member.userId, next),
                });
            }
            if (this.canTransferTo(member)) {
                entries.push({
                    icon: Crown,
                    label: 'Make owner',
                    action: () => void this.confirmMakeOwner(member),
                });
            }
            if (this.canRemove(member)) {
                entries.push({ separator: true });
                entries.push({
                    icon: UserMinus,
                    label: 'Remove from chat',
                    danger: true,
                    action: () => void this.confirmRemove(member),
                });
            }
            return entries;
        };
    }

    private async confirmThen(request: ConfirmRequest, run: () => Promise<void>): Promise<void> {
        if (await this.confirm.ask(request)) {
            await run();
        }
    }

    async removeMember(userId: string): Promise<boolean> {
        this.busy.set(true);
        this.actionError.set(null);
        try {
            await firstValueFrom(this.chatApi.removeParticipants(this.chatId(), [userId]));
            await this.load(this.chatId());
            await this.store.loadChats();
            return true;
        } catch {
            this.actionError.set('Could not remove that member.');
            return false;
        } finally {
            this.busy.set(false);
        }
    }

    async leave(): Promise<void> {
        const confirmed = await this.confirm.ask({
            title: this.isChannel() ? 'Unsubscribe from channel?' : 'Leave chat?',
            message: this.isChannel()
                ? 'You will stop receiving posts from this channel and cannot rejoin without being added again.'
                : 'Leaving rotates the group key, so nothing sent after you go will be readable with the key you hold. You cannot rejoin without being added again.',
            confirmLabel: this.isChannel() ? 'Unsubscribe' : 'Leave',
            danger: true,
        });
        if (!confirmed) {
            return;
        }

        this.busy.set(true);
        try {
            await firstValueFrom(this.chatApi.leaveChat(this.chatId()));
            this.store.activeChatId.set(null);
            await this.store.loadChats();
            await this.router.navigate(['/chats']);
        } catch {
            this.actionError.set('Could not leave this chat.');
        } finally {
            this.busy.set(false);
        }
    }

    async back(): Promise<void> {
        await this.router.navigate(['/chats', this.chatId()]);
    }

    /** Mute is purely local, per-user state — no WebSocket event fires, and no one else sees it. */
    async toggleMute(): Promise<void> {
        const mutedUntil = this.isMuted()
            ? null
            : new Date(Date.now() + ChatInfoComponent.INDEFINITE_MUTE_MS).toISOString();
        await this.store.setMuted(this.chatId(), mutedUntil);
    }
}
