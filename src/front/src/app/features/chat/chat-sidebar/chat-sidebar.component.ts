import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    computed,
    DestroyRef,
    effect,
    ElementRef,
    inject,
    Injector,
    input,
    signal,
    untracked,
    viewChild,
} from '@angular/core';
import { Router } from '@angular/router';
import {
    Archive,
    ArrowLeft,
    BellOff,
    Hash,
    Lock,
    LucideAngularModule,
    Pin,
    Plus,
    Search,
    ShieldOff,
    Users,
} from 'lucide-angular';
import { firstValueFrom } from 'rxjs';

import { Chat, UserSearchResult } from '../../../core/models/chat.model';
import { isSearchableQuery } from '../../../core/models/user-search';
import { ChatApiService } from '../../../core/services/chat-api.service';
import { comparePinned, moveWithin, PinnedMove, reorderForDrop, sameOrder } from '../../../core/services/chat-order';
import {
    CHAT_NOT_ALLOWED_NOTICE,
    ChatStoreService,
    PRIVATE_CHAT_MISMATCH_NOTICE,
} from '../../../core/services/chat-store.service';
import { httpErrorCode } from '../../../core/services/crypto-errors';
import { DirectoryService } from '../../../core/services/directory.service';
import { Folder } from '../../../core/services/folder-api.service';
import { FolderStoreService } from '../../../core/services/folder-store.service';
import { ToastService } from '../../../core/services/toast.service';
import { AvatarComponent } from '../../../shared/ui/avatar/avatar.component';
import { BrandMarkComponent } from '../../../shared/ui/brand-mark/brand-mark.component';
import { ConfirmService } from '../../../shared/ui/confirm-dialog/confirm.service';
import { ContextMenuDirective, ContextMenuProvider } from '../../../shared/ui/context-menu/context-menu.directive';
import { ContextMenuService } from '../../../shared/ui/context-menu/context-menu.service';
import { DismissOnEscapeDirective } from '../../../shared/ui/dismiss/dismiss-on-escape.directive';
import { SkeletonComponent } from '../../../shared/ui/skeleton/skeleton.component';
import { SkeletonRegionComponent } from '../../../shared/ui/skeleton/skeleton-region.component';
import { avatarKindFor, chatListTime, chatTitle } from '../../../shared/utils/display';
import { AccountMenuComponent } from '../account-menu/account-menu.component';
import { chatsInView, ChatViewKey, isFolderKey, SYSTEM_VIEWS } from '../chat-views';
import { CreateDialogService } from '../create-dialog.service';
import { FolderDialogService } from '../folder-dialog.service';
import { buildChatMenu } from './chat-menu';

/** Pointer travel before a press on a pinned row becomes a drag instead of a click. */
const DRAG_THRESHOLD_PX = 5;

/** Finger travel during the press that still counts as holding still. */
const TOUCH_SLOP_PX = 8;

/** A touch must rest this long on a pinned row before it picks the row up; moving earlier is a scroll. */
const TOUCH_ARM_MS = 300;

/** A click this soon after a drag ended is the drag's own release, not a request to open the chat. */
const DRAG_CLICK_GUARD_MS = 300;

@Component({
    selector: 'app-chat-sidebar',
    imports: [SkeletonComponent, SkeletonRegionComponent, 
        NgTemplateOutlet,
        LucideAngularModule,
        AvatarComponent,
        BrandMarkComponent,
        AccountMenuComponent,
        ContextMenuDirective,
        DismissOnEscapeDirective,
    ],
    templateUrl: './chat-sidebar.component.html',
    styleUrl: './chat-sidebar.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChatSidebarComponent {
    private readonly store = inject(ChatStoreService);
    private readonly chatApi = inject(ChatApiService);
    private readonly directory = inject(DirectoryService);
    private readonly folderStore = inject(FolderStoreService);
    private readonly toast = inject(ToastService);
    private readonly router = inject(Router);
    private readonly confirm = inject(ConfirmService);
    private readonly createDialogs = inject(CreateDialogService);
    private readonly folderDialog = inject(FolderDialogService);
    private readonly contextMenu = inject(ContextMenuService);
    private readonly document = inject(DOCUMENT);
    private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
    private readonly injector = inject(Injector);

    /** The view picked on the rail: a system view or `folder:<id>`. */
    readonly view = input.required<ChatViewKey>();

    /** True while the navigation rail is hidden: the header then carries the brand and account menu. */
    readonly withBrand = input(false);

    private readonly trigger = viewChild<ElementRef<HTMLButtonElement>>('trigger');
    private readonly newMenu = viewChild<ElementRef<HTMLElement>>('newMenu');

    constructor() {
        void this.folderStore.load();

        // Picking another view on the rail leaves the archive; opening the archive never touches the rail.
        effect(() => {
            this.view();
            untracked(() => {
                this.showArchive.set(false);
                this.endDrag(false);
            });
        });

        inject(DestroyRef).onDestroy(() => this.endDrag(false));

        // Opening a conversation (from the list, a search result or a link) leaves the menu behind.
        effect(() => {
            this.activeChatId();
            untracked(() => this.menuOpen.set(false));
        });

        // The outside-click listener exists only while the menu is open, rather than running
        // change detection on every click in the document for the life of the sidebar.
        effect((onCleanup) => {
            if (!this.menuOpen()) {
                return;
            }
            const listener = (event: MouseEvent) => this.onDocumentClick(event);
            this.document.addEventListener('click', listener);
            onCleanup(() => this.document.removeEventListener('click', listener));
        });
    }

    /** A click anywhere outside the trigger and the open menu dismisses it. */
    onDocumentClick(event: MouseEvent): void {
        if (!this.menuOpen()) {
            return;
        }
        const target = event.target as Node | null;
        if (
            target &&
            (this.trigger()?.nativeElement.contains(target) || this.newMenu()?.nativeElement.contains(target))
        ) {
            return;
        }
        this.menuOpen.set(false);
    }

    /** Escape: close the menu and hand focus back to the button that opened it. */
    closeMenu(restoreFocus = false): void {
        this.menuOpen.set(false);
        if (restoreFocus) {
            this.trigger()?.nativeElement.focus();
        }
    }

    readonly query = signal('');
    readonly menuOpen = signal(false);
    readonly people = signal<UserSearchResult[]>([]);
    readonly searching = signal(false);

    readonly chats = this.store.chats;
    readonly loading = this.store.chatsLoading;
    readonly error = this.store.chatsError;
    readonly activeChatId = this.store.activeChatId;

    readonly folders = this.folderStore.folders;

    /** The archive is a list inside the sidebar; the rail's selection is left alone. */
    readonly showArchive = signal(false);

    readonly archivedChats = this.store.archivedChats;
    readonly archivedUnread = this.store.archivedUnread;

    /** The list's header: the name of the selected view. */
    readonly viewTitle = computed(() => {
        if (this.showArchive()) {
            return 'Archived chats';
        }
        const view = this.view();
        if (isFolderKey(view)) {
            return this.folders().find((f) => `folder:${f.id}` === view)?.title ?? 'Folder';
        }
        return SYSTEM_VIEWS.find((v) => v.id === view)?.label ?? 'Chats';
    });

    /** Inside the archive the list is the archived chats; otherwise the view's chats, archived ones excluded. */
    private readonly matching = computed(() => {
        const needle = this.query().trim().toLowerCase();
        const pool = this.showArchive() ? this.archivedChats() : chatsInView(this.chats(), this.view(), this.folders());
        return pool.filter((chat) => !needle || this.titleOf(chat).toLowerCase().includes(needle));
    });

    /** The pinned block, in the order the user arranged it. Not a thing inside the archive. */
    readonly pinnedRows = computed(() =>
        this.showArchive()
            ? []
            : this.matching()
                  .filter((chat) => chat.is_pinned === true)
                  .sort(comparePinned)
    );

    /** Everything else, by activity: a message never moves a pinned chat, only these. */
    readonly otherRows = computed(() =>
        this.matching()
            .filter((chat) => this.showArchive() || chat.is_pinned !== true)
            .sort((a, b) => this.sortKey(b) - this.sortKey(a))
    );

    readonly visibleChats = computed(() => [...this.pinnedRows(), ...this.otherRows()]);

    /** Reordering is offered only on the real pinned block: not in the archive, not on search results. */
    readonly reorderable = computed(
        () => !this.showArchive() && this.query().trim() === '' && this.pinnedRows().length > 1
    );

    /** The "Archived chats" row: top of All chats, only once something is archived, not over search results. */
    readonly archiveRowVisible = computed(
        () =>
            this.view() === 'all' &&
            !this.showArchive() &&
            this.archivedChats().length > 0 &&
            this.query().trim() === ''
    );

    /** Archived chats a search would have matched: not listed, but the user is told they exist. */
    readonly archivedMatches = computed(() => {
        const needle = this.query().trim().toLowerCase();
        if (!needle || this.showArchive()) {
            return 0;
        }
        return this.archivedChats().filter((chat) => this.titleOf(chat).toLowerCase().includes(needle)).length;
    });

    /** Polite live-region text for moves made without looking at the list. */
    readonly announcement = signal('');
    private announceToggle = false;

    openArchive(): void {
        this.showArchive.set(true);
        afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>('.archive-back')?.focus(), {
            injector: this.injector,
        });
    }

    closeArchive(): void {
        this.showArchive.set(false);
    }

    /** Put the chat in a folder, or take it out (the row menu's "Add to folder"). */
    async toggleChatInFolder(folder: Folder, chatId: string): Promise<void> {
        if (!(await this.folderStore.toggleChat(folder.id, chatId))) {
            this.toast.error('Could not update that folder.');
        }
    }

    /** People we could start a chat with, minus anyone we already have a private chat with. */
    readonly newContacts = computed(() => {
        const existing = new Set(
            this.chats()
                .filter((chat) => chat.chat_type === 'private')
                .map((chat) => this.titleOf(chat).toLowerCase())
        );
        return this.people().filter((person) => !existing.has(person.full_name.toLowerCase()));
    });

    readonly avatarKindFor = avatarKindFor;
    readonly searchIcon = Search;
    readonly plusIcon = Plus;
    readonly usersIcon = Users;
    readonly hashIcon = Hash;
    readonly lockIcon = Lock;
    readonly shieldOffIcon = ShieldOff;
    readonly bellOffIcon = BellOff;
    readonly pinIcon = Pin;
    readonly archiveIcon = Archive;
    readonly backIcon = ArrowLeft;

    private searchTimer: ReturnType<typeof setTimeout> | null = null;

    titleOf(chat: Chat): string {
        return chatTitle(chat);
    }

    preview(chat: Chat) {
        return this.store.preview(chat);
    }

    timeOf(chat: Chat): string {
        return chatListTime(chat.last_message?.created_at ?? chat.updated_at ?? chat.created_at);
    }

    onQuery(value: string): void {
        this.query.set(value);

        if (this.searchTimer) {
            clearTimeout(this.searchTimer);
        }

        if (!isSearchableQuery(value)) {
            this.people.set([]);
            return;
        }

        // Debounced so typing does not fan out a request per keystroke.
        this.searchTimer = setTimeout(() => void this.searchPeople(value.trim()), 250);
    }

    private async searchPeople(query: string): Promise<void> {
        this.searching.set(true);
        try {
            this.people.set(await this.directory.search(query));
        } catch {
            this.people.set([]);
        } finally {
            this.searching.set(false);
        }
    }

    /** The right-click / long-press / Menu-key menu of one row. */
    chatMenu(chat: Chat): ContextMenuProvider {
        return () => {
            return buildChatMenu({
                chat,
                folders: this.folders(),
                role: chat.my_role ?? null,
                isActive: this.activeChatId() === chat.id,
                actions: {
                    pin: (target, pinned) => void this.store.setPinned(target.id, pinned),
                    archive: (target, archived) => void this.store.setArchived(target.id, archived),
                    markUnread: (target, marked) => void this.store.setMarkedUnread(target.id, marked),
                    mute: (target, until) => void this.mute(target, until),
                    toggleFolder: (folder, target) => void this.toggleChatInFolder(folder, target.id),
                    createFolder: (target) => this.folderDialog.open({ preselected: [target.id] }),
                    clearHistory: (target) => void this.clearHistory(target),
                    leave: (target) => void this.leave(target),
                    remove: (target) => void this.remove(target),
                },
            });
        };
    }

    private async mute(chat: Chat, until: string | null): Promise<void> {
        if (!(await this.store.setMuted(chat.id, until))) {
            this.toast.error('Could not update notifications for that chat.');
        }
    }

    private async clearHistory(chat: Chat): Promise<void> {
        const confirmed = await this.confirm.ask({
            title: 'Clear history?',
            message: `This clears the conversation for you only. Everyone else in ${this.titleOf(chat)} keeps their copy, and new messages will still arrive.`,
            confirmLabel: 'Clear history',
            danger: true,
        });
        if (confirmed) {
            await this.store.clearHistory(chat.id);
        }
    }

    private async leave(chat: Chat): Promise<void> {
        const noun = chat.chat_type === 'channel' ? 'channel' : 'group';
        const confirmed = await this.confirm.ask({
            title: `Leave ${noun}?`,
            message:
                chat.chat_type === 'channel'
                    ? `You will stop receiving posts from ${this.titleOf(chat)}. You cannot rejoin without being added again.`
                    : `You will stop receiving messages from ${this.titleOf(chat)}. The group rotates its keys when you go, and you cannot rejoin without being added again.`,
            confirmLabel: `Leave ${noun}`,
            danger: true,
        });
        if (confirmed) {
            await this.store.leaveChat(chat.id);
        }
    }

    private async remove(chat: Chat): Promise<void> {
        const noun = chat.chat_type === 'channel' ? 'channel' : 'group';
        const confirmed = await this.confirm.ask({
            title: `Delete ${noun}?`,
            message: `${this.titleOf(chat)} and every message in it are deleted for all members. This cannot be undone.`,
            confirmLabel: `Delete ${noun}`,
            danger: true,
        });
        if (!confirmed) {
            return;
        }
        // Irreversible and it affects everyone, so one click is not enough.
        const sure = await this.confirm.ask({
            title: `Delete ${this.titleOf(chat)} for everyone?`,
            message: 'Every member loses the chat and all of its messages and attachments. There is no undo.',
            confirmLabel: 'Delete forever',
            danger: true,
        });
        if (sure) {
            await this.store.deleteChat(chat.id);
        }
    }

    async openChat(chatId: string): Promise<void> {
        await this.router.navigate(['/chats', chatId]);
    }

    /** A drag ends in a click on the row it started on; that click is not a request to open it. */
    onRowClick(chat: Chat): void {
        if (Date.now() - this.lastDragEnd < DRAG_CLICK_GUARD_MS) {
            return;
        }
        void this.openChat(chat.id);
    }

    // ---- Reordering the pinned block -------------------------------------------------------------

    /** The pinned row being dragged, and the gap (0..n, before the row at that index) it would land in. */
    readonly dragId = signal<string | null>(null);
    readonly dropIndex = signal<number | null>(null);

    private drag: {
        id: string;
        chat: Chat;
        startX: number;
        startY: number;
        started: boolean;
        touch: boolean;
        /** Touch only: the finger travelled since the row was picked up (otherwise lifting it opens the menu). */
        moved: boolean;
    } | null = null;
    private dragCleanup: (() => void) | null = null;
    private lastDragEnd = 0;

    /**
     * Start of a possible drag. A mouse or pen drags after a few pixels of travel. A finger has to rest
     * on the row first (long press): moving before that is the list scrolling, and a long press that
     * never moves falls back to the row's menu on lift, so touch keeps both.
     */
    onRowPointerDown(event: PointerEvent, chat: Chat): void {
        if (!this.reorderable() || chat.is_pinned !== true || event.button !== 0) {
            return;
        }
        this.endDrag(false);
        const touch = event.pointerType === 'touch';
        this.drag = {
            id: chat.id,
            chat,
            startX: event.clientX,
            startY: event.clientY,
            started: false,
            touch,
            moved: false,
        };

        const doc = this.document;
        const stop = (e: Event) => e.preventDefault();
        const move = (e: PointerEvent) => this.onDragMove(e);
        const up = (e: PointerEvent) => {
            const lifted = this.drag?.touch && this.drag.started && !this.drag.moved ? this.drag.chat : null;
            this.endDrag(true);
            if (lifted) {
                this.openRowMenu(lifted, e);
            }
        };
        const cancel = () => this.endDrag(false);
        const key = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                this.endDrag(false);
            }
        };
        // Once a finger has picked the row up, the page must not scroll under it.
        const block = (e: TouchEvent) => {
            if (this.drag?.started && e.cancelable) {
                e.preventDefault();
            }
        };
        doc.addEventListener('pointermove', move);
        doc.addEventListener('pointerup', up);
        doc.addEventListener('pointercancel', cancel);
        doc.addEventListener('keydown', key);
        // No text selection and no native image drag while a row is being carried.
        doc.addEventListener('selectstart', stop);
        doc.addEventListener('dragstart', stop);
        let timer: ReturnType<typeof setTimeout> | null = null;
        if (touch) {
            doc.addEventListener('touchmove', block, { passive: false });
            timer = setTimeout(() => {
                timer = null;
                if (this.drag?.id === chat.id) {
                    this.drag.started = true;
                    this.dragId.set(chat.id);
                    this.document.defaultView?.navigator.vibrate?.(10);
                }
            }, TOUCH_ARM_MS);
        }
        this.dragCleanup = () => {
            if (timer) {
                clearTimeout(timer);
            }
            doc.removeEventListener('pointermove', move);
            doc.removeEventListener('pointerup', up);
            doc.removeEventListener('pointercancel', cancel);
            doc.removeEventListener('keydown', key);
            doc.removeEventListener('selectstart', stop);
            doc.removeEventListener('dragstart', stop);
            doc.removeEventListener('touchmove', block);
        };
    }

    /** The browser's own long-press menu must not appear over a row that is being (or was just) picked up. */
    onRowContextMenu(event: Event): void {
        if (this.drag?.touch) {
            event.preventDefault();
        }
    }

    private openRowMenu(chat: Chat, event: PointerEvent): void {
        const row = this.host.nativeElement.querySelector<HTMLElement>(`[data-chat-id="${CSS.escape(chat.id)}"]`);
        this.contextMenu.open(
            this.chatMenu(chat)(),
            { x: event.clientX, y: event.clientY },
            { source: 'touch', trigger: row }
        );
    }

    private onDragMove(event: PointerEvent): void {
        const drag = this.drag;
        if (!drag) {
            return;
        }
        if (drag.touch) {
            const travelled = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
            if (!drag.started) {
                // Moved before the press was long enough: that is a scroll, not a pick-up.
                if (travelled > TOUCH_SLOP_PX) {
                    this.endDrag(false);
                }
                return;
            }
            if (!drag.moved) {
                if (travelled < DRAG_THRESHOLD_PX) {
                    return;
                }
                drag.moved = true;
            }
        } else if (!drag.started) {
            if (Math.abs(event.clientY - drag.startY) < DRAG_THRESHOLD_PX) {
                return;
            }
            drag.started = true;
            this.dragId.set(drag.id);
        }
        event.preventDefault();
        const rows = Array.from(this.host.nativeElement.querySelectorAll<HTMLElement>('[data-pinned-row]'));
        let index = rows.length;
        for (let i = 0; i < rows.length; i++) {
            const rect = rows[i].getBoundingClientRect();
            if (event.clientY < rect.top + rect.height / 2) {
                index = i;
                break;
            }
        }
        this.dropIndex.set(index);
    }

    /** The one place a drag is torn down: drop, cancel, Escape, a view change and destruction all end here. */
    private endDrag(commit: boolean): void {
        const drag = this.drag;
        const insertion = this.dropIndex();
        this.dragCleanup?.();
        this.dragCleanup = null;
        this.drag = null;
        this.dragId.set(null);
        this.dropIndex.set(null);
        if (!drag?.started) {
            return;
        }
        this.lastDragEnd = Date.now();
        if (commit && insertion !== null) {
            const ids = this.pinnedRows().map((row) => row.id);
            const next = reorderForDrop(ids, drag.id, insertion);
            if (!sameOrder(ids, next)) {
                this.applyReorder(next, drag.id, false);
            }
        }
    }

    /** Alt+ArrowUp / Alt+ArrowDown on a focused pinned row: the silent keyboard alternative to dragging. */
    onRowKeydown(event: KeyboardEvent, chat: Chat): void {
        if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) {
            return;
        }
        if (!this.reorderable() || chat.is_pinned !== true) {
            return;
        }
        event.preventDefault();
        this.movePinned(chat, event.key === 'ArrowUp' ? 'up' : 'down', true);
    }

    movePinned(chat: Chat, move: PinnedMove, refocus = false): void {
        const ids = this.pinnedRows().map((row) => row.id);
        const next = moveWithin(ids, chat.id, move);
        if (!sameOrder(ids, next)) {
            this.applyReorder(next, chat.id, refocus);
        }
    }

    private applyReorder(order: string[], movedId: string, refocus: boolean): void {
        const before = this.rowTops();
        // Synchronous up to the request: the list already shows the new order when this returns.
        void this.store.reorderPinned(order);
        this.announce(`Chat moved to position ${order.indexOf(movedId) + 1} of ${order.length}`);
        afterNextRender(
            () => {
                this.playMove(before);
                if (refocus) {
                    // Moving a row in the DOM can drop its focus, and the user is mid-keystroke.
                    this.host.nativeElement
                        .querySelector<HTMLElement>(`[data-chat-id="${CSS.escape(movedId)}"]`)
                        ?.focus();
                }
            },
            { injector: this.injector }
        );
    }

    private announce(message: string): void {
        // Identical consecutive texts are not re-read, so every other one carries an invisible suffix.
        this.announceToggle = !this.announceToggle;
        this.announcement.set(this.announceToggle ? message : `${message} `);
    }

    private rowTops(): Map<string, number> {
        const tops = new Map<string, number>();
        this.host.nativeElement.querySelectorAll<HTMLElement>('[data-chat-id]').forEach((row) => {
            tops.set(row.dataset['chatId']!, row.getBoundingClientRect().top);
        });
        return tops;
    }

    /** Slide rows from where they were to where they are, unless the user asked for less motion. */
    private playMove(before: Map<string, number>): void {
        const reduced = this.document.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        if (reduced) {
            return;
        }
        this.host.nativeElement.querySelectorAll<HTMLElement>('[data-chat-id]').forEach((row) => {
            const previous = before.get(row.dataset['chatId']!);
            if (previous === undefined || typeof row.animate !== 'function') {
                return;
            }
            const dy = previous - row.getBoundingClientRect().top;
            if (Math.abs(dy) >= 1) {
                row.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }], {
                    duration: 180,
                    easing: 'ease-out',
                });
            }
        });
    }

    async startPrivateChat(person: UserSearchResult): Promise<void> {
        let chat: Chat;
        try {
            chat = await firstValueFrom(this.chatApi.createPrivateChat(person.id));
        } catch (error) {
            this.toast.error(
                httpErrorCode(error) === 'CHAT_NOT_ALLOWED' ? CHAT_NOT_ALLOWED_NOTICE : 'Could not open that chat.'
            );
            return;
        }
        try {
            // Pinned to the person picked here; a response naming anyone else is not opened.
            this.store.adoptCreatedPrivateChat(chat, person.id);
        } catch {
            // `adoptCreatedPrivateChat` throws only `MembershipMismatchError`.
            this.toast.error(PRIVATE_CHAT_MISMATCH_NOTICE);
            return;
        }
        this.query.set('');
        this.people.set([]);
        await this.store.loadChats();
        await this.openChat(chat.id);
    }

    /** Open the create dialog over the shell; no navigation, so the open conversation stays. */
    openCreate(kind: 'group' | 'channel'): void {
        this.menuOpen.set(false);
        this.createDialogs.show(kind);
    }

    private sortKey(chat: Chat): number {
        const stamp = chat.last_message?.created_at ?? chat.updated_at ?? chat.created_at;
        const parsed = new Date(stamp).getTime();
        return Number.isNaN(parsed) ? 0 : parsed;
    }
}
