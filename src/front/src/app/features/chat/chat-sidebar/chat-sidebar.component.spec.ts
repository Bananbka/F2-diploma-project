import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { of } from 'rxjs';

import { Chat } from '../../../core/models/chat.model';
import { ChatApiService } from '../../../core/services/chat-api.service';
import { ChatStoreService } from '../../../core/services/chat-store.service';
import { DirectoryService } from '../../../core/services/directory.service';
import { Folder, FolderApiService } from '../../../core/services/folder-api.service';
import { FolderStoreService } from '../../../core/services/folder-store.service';
import { ConfirmService } from '../../../shared/ui/confirm-dialog/confirm.service';
import { ContextMenuItem } from '../../../shared/ui/context-menu/context-menu.model';
import { ContextMenuService } from '../../../shared/ui/context-menu/context-menu.service';
import { ChatViewKey, unreadTotal } from '../chat-views';
import { FolderDialogService } from '../folder-dialog.service';
import { ChatSidebarComponent } from './chat-sidebar.component';

function chat(overrides: Partial<Chat>): Chat {
    return {
        id: 'c1',
        chat_type: 'group',
        title: 'Team',
        avatar_url: null,
        unread_count: 0,
        last_message: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: null,
        participants: [],
        muted_until: null,
        is_muted: false,
        ...overrides,
    };
}

describe('ChatSidebarComponent menus', () => {
    let store: jasmine.SpyObj<ChatStoreService> & { chats: unknown };
    let confirm: jasmine.SpyObj<ConfirmService>;

    function menuItem(target: Chat, label: string): ContextMenuItem | undefined {
        const fixture = TestBed.createComponent(ChatSidebarComponent);
        fixture.componentRef.setInput('view', 'all');
        const entries = fixture.componentInstance.chatMenu(target)();
        return entries.find((e): e is ContextMenuItem => 'label' in e && e.label === label);
    }

    beforeEach(() => {
        store = Object.assign(
            jasmine.createSpyObj('ChatStoreService', ['deleteChat', 'leaveChat', 'clearHistory', 'preview']),
            {
                chats: signal<Chat[]>([]),
                chatsLoading: signal(false),
                chatsError: signal(null),
                activeChatId: signal<string | null>(null),
                archivedChats: signal<Chat[]>([]),
                archivedUnread: signal(0),
            }
        );
        confirm = jasmine.createSpyObj<ConfirmService>('ConfirmService', ['ask']);

        TestBed.configureTestingModule({
            providers: [
                provideRouter([]),
                provideHttpClient(),
                provideHttpClientTesting(),
                { provide: ChatStoreService, useValue: store },
                { provide: ConfirmService, useValue: confirm },
                { provide: ChatApiService, useValue: {} },
                { provide: DirectoryService, useValue: { search: async () => [] } },
                { provide: FolderApiService, useValue: { getFolders: () => of([]) } },
            ],
        });
    });

    it('asks twice before deleting a chat for everyone', async () => {
        confirm.ask.and.resolveTo(true);

        menuItem(chat({ my_role: 'owner' }), 'Delete group')!.action!();
        await new Promise((resolve) => setTimeout(resolve));

        expect(confirm.ask).toHaveBeenCalledTimes(2);
        expect(store.deleteChat).toHaveBeenCalledWith('c1');
    });

    it('stops after the first refusal', async () => {
        confirm.ask.and.resolveTo(false);

        menuItem(chat({ my_role: 'owner' }), 'Delete group')!.action!();
        await new Promise((resolve) => setTimeout(resolve));

        expect(confirm.ask).toHaveBeenCalledTimes(1);
        expect(store.deleteChat).not.toHaveBeenCalled();
    });

    it('leaves a channel without claiming a key rotation', async () => {
        confirm.ask.and.resolveTo(true);

        menuItem(chat({ chat_type: 'channel', my_role: 'member' }), 'Leave channel')!.action!();
        await new Promise((resolve) => setTimeout(resolve));

        expect(confirm.ask.calls.mostRecent().args[0].message).not.toContain('rotates');
        expect(store.leaveChat).toHaveBeenCalledWith('c1');
    });

    it('opens the folder dialog with this chat preselected from Create new folder', () => {
        const dialog = TestBed.inject(FolderDialogService);
        const folder = menuItem(chat({ id: 'c9' }), 'Add to folder')!;
        expect(folder.disabled).toBeFalsy();

        (folder.children as ContextMenuItem[]).find((c) => c.label === 'Create new folder')!.action!();

        expect(dialog.request()).toEqual({ folder: null, focus: 'name', preselected: ['c9'] });
    });

    it('toggles a chat in a folder through the folder store, which sends the full list', () => {
        const folders = TestBed.inject(FolderStoreService);
        folders.folders.set([{ id: 'f1', title: 'Work', items: [{ chat_id: 'other' }, { chat_id: 'c1' }] }]);
        const toggle = spyOn(folders, 'toggleChat').and.resolveTo(true);

        const item = (menuItem(chat({}), 'Add to folder')!.children as ContextMenuItem[])[0];
        expect(item.checked).toBeTrue();
        item.action!();

        expect(toggle).toHaveBeenCalledOnceWith('f1', 'c1');
    });

    it('without the rail, the header leads with the account avatar and no logo', () => {
        const fixture = TestBed.createComponent(ChatSidebarComponent);
        fixture.componentRef.setInput('view', 'all');
        fixture.componentRef.setInput('withBrand', true);
        fixture.detectChanges();
        const head = (fixture.nativeElement as HTMLElement).querySelector('.head')!;
        expect(head.querySelector('app-brand-mark')).toBeNull();
        expect(head.firstElementChild?.tagName.toLowerCase()).toBe('app-account-menu');
        expect(head.querySelector('.search')).not.toBeNull();
    });

    it('offers neither leave nor delete when the role is unknown', () => {
        expect(menuItem(chat({}), 'Leave group')).toBeUndefined();
        expect(menuItem(chat({}), 'Delete group')).toBeUndefined();
    });
});

describe('ChatSidebarComponent views', () => {
    const chats = signal<Chat[]>([]);

    function render(view: ChatViewKey = 'all', folders: Folder[] = [], loading = signal(false)) {
        const store = Object.assign(jasmine.createSpyObj('ChatStoreService', ['preview', 'loadChats']), {
            chats,
            chatsLoading: loading,
            chatsError: signal(null),
            activeChatId: signal<string | null>(null),
            archivedChats: computed(() => chats().filter((c) => c.is_archived)),
            archivedUnread: signal(0),
        });
        store.preview.and.returnValue({ text: '', readable: true });
        TestBed.configureTestingModule({
            providers: [
                provideRouter([]),
                { provide: ChatStoreService, useValue: store },
                { provide: ChatApiService, useValue: {} },
                { provide: DirectoryService, useValue: { search: async () => [] } },
                { provide: FolderApiService, useValue: { getFolders: () => of(folders) } },
            ],
        });
        const fixture = TestBed.createComponent(ChatSidebarComponent);
        fixture.componentRef.setInput('view', view);
        fixture.detectChanges();
        return fixture;
    }

    it('is not displayed while its host carries [hidden], so Contacts can take the column', () => {
        const fixture = render();
        const host = fixture.nativeElement as HTMLElement;
        document.body.appendChild(host);
        expect(getComputedStyle(host).display).not.toBe('none');
        host.setAttribute('hidden', '');
        expect(getComputedStyle(host).display).toBe('none');
        host.remove();
    });

    const titles = (fixture: ReturnType<typeof render>) =>
        Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('.row .title')).map((t) =>
            t.textContent?.trim()
        );

    beforeEach(() => {
        chats.set([
            chat({ id: 'dm', chat_type: 'private', title: 'Bob', unread_count: 2 }),
            chat({ id: 'g1', title: 'Team' }),
            chat({ id: 'ch', chat_type: 'channel', title: 'News' }),
        ]);
    });

    it('is a plain list: no collapsible nav sections inside the sidebar', () => {
        const fixture = render('all', [{ id: 'f1', title: 'Work', items: [{ chat_id: 'g1' }] }]);
        const host = fixture.nativeElement as HTMLElement;

        expect(host.querySelector('app-chat-nav')).toBeNull();
        expect(host.querySelector('[aria-expanded][aria-controls]')).toBeNull();
        expect(host.querySelector('app-folder-edit-dialog')).toBeNull();
    });

    it('shows a skeleton while the first list loads and removes it with the data', () => {
        chats.set([]);
        const loading = signal(true);
        const fixture = render('all', [], loading);
        const host = fixture.nativeElement as HTMLElement;

        expect(host.querySelector('app-skeleton-region[aria-busy="true"]')).not.toBeNull();
        expect(host.querySelectorAll('.row.is-skeleton').length).toBeGreaterThan(0);
        expect(host.querySelector('.empty')).toBeNull();

        chats.set([chat({ id: 'dm', chat_type: 'private', title: 'Bob' })]);
        loading.set(false);
        fixture.detectChanges();
        expect(host.querySelector('app-skeleton-region')).toBeNull();
        expect(host.querySelector('.row .title')?.textContent?.trim()).toBe('Bob');
    });

    it('has a 60px search row and no view title', async () => {
        const fixture = render('all', []);
        await fixture.whenStable();
        const host = fixture.nativeElement as HTMLElement;

        expect(host.querySelector('h2')).toBeNull();
        expect(host.querySelector<HTMLElement>('.head')!.getBoundingClientRect().height).toBe(60);
    });

    it('filters the list by the selected view and titles it', async () => {
        const fixture = render('all', [{ id: 'f1', title: 'Work', items: [{ chat_id: 'g1' }] }]);
        await fixture.whenStable();
        const host = fixture.nativeElement as HTMLElement;
        const heading = () => host.querySelector('.list')!.getAttribute('aria-label');
        const show = (view: ChatViewKey) => {
            fixture.componentRef.setInput('view', view);
            fixture.detectChanges();
        };

        expect(host.querySelector('h2.view-title')).toBeNull();
        expect(heading()).toBe('All chats');
        expect(titles(fixture).length).toBe(3);

        show('folder:f1');
        expect(titles(fixture)).toEqual(['Team']);
        expect(heading()).toBe('Work');

        show('direct');
        expect(titles(fixture)).toEqual(['Bob']);

        show('unread');
        expect(titles(fixture)).toEqual(['Bob']);

        show('group');
        expect(titles(fixture)).toEqual(['Team']);
        expect(heading()).toBe('Groups');

        show('channel');
        expect(titles(fixture)).toEqual(['News']);
    });

    it('draws a group without a picture as a lettered circle, like a person', () => {
        const fixture = render();
        const host = fixture.nativeElement as HTMLElement;
        const faces = Array.from(host.querySelectorAll('.row app-avatar .monogram')).map((f) => f.textContent?.trim());
        expect(faces).toContain('T');
        expect(faces).toContain('BO');
        expect(host.querySelector('.row app-avatar lucide-icon')).toBeNull();
    });

    describe('new conversation menu', () => {
        const trigger = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('.new-trigger')!;
        const menu = (host: HTMLElement) => host.querySelector('.new [role="menu"]');

        it('closes on an outside click but not on a click inside it', () => {
            const fixture = render();
            const host = fixture.nativeElement as HTMLElement;
            document.body.appendChild(host);

            trigger(host).click();
            fixture.detectChanges();
            expect(menu(host)).not.toBeNull();
            expect(trigger(host).getAttribute('aria-expanded')).toBe('true');

            menu(host)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            fixture.detectChanges();
            expect(menu(host)).not.toBeNull();

            document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            fixture.detectChanges();
            expect(menu(host)).toBeNull();
            host.remove();
        });

        it('returns focus to the trigger when closed from the keyboard', () => {
            const fixture = render();
            const host = fixture.nativeElement as HTMLElement;
            document.body.appendChild(host);

            trigger(host).click();
            fixture.detectChanges();
            fixture.componentInstance.closeMenu(true);
            fixture.detectChanges();

            expect(menu(host)).toBeNull();
            expect(document.activeElement).toBe(trigger(host));
            host.remove();
        });
    });
});

describe('ChatSidebarComponent archive and pinned block', () => {
    const chats = signal<Chat[]>([]);
    let store: ReturnType<typeof makeStore>;
    let router: Router;

    function makeStore() {
        const spy = Object.assign(
            jasmine.createSpyObj('ChatStoreService', [
                'preview',
                'loadChats',
                'setArchived',
                'reorderPinned',
                'setPinned',
            ]),
            {
                chats,
                chatsLoading: signal(false),
                chatsError: signal(null),
                activeChatId: signal<string | null>(null),
                archivedChats: computed(() => chats().filter((c) => c.is_archived)),
                archivedUnread: computed(() => unreadTotal(chats().filter((c) => c.is_archived))),
            }
        );
        spy.preview.and.returnValue({ text: '', readable: true });
        // Behaves like the real store as far as the list can tell: positions follow the order given.
        spy.reorderPinned.and.callFake(async (order: string[]) => {
            chats.update((list) =>
                list.map((c) => (order.includes(c.id) ? { ...c, pin_position: order.indexOf(c.id) } : c))
            );
            return true;
        });
        return spy;
    }

    function render(view: ChatViewKey = 'all', folders: Folder[] = []) {
        store = makeStore();
        TestBed.configureTestingModule({
            providers: [
                provideRouter([]),
                { provide: ChatStoreService, useValue: store },
                { provide: ChatApiService, useValue: {} },
                { provide: DirectoryService, useValue: { search: async () => [] } },
                { provide: FolderApiService, useValue: { getFolders: () => of(folders) } },
            ],
        });
        router = TestBed.inject(Router);
        spyOn(router, 'navigate').and.resolveTo(true);
        const fixture = TestBed.createComponent(ChatSidebarComponent);
        fixture.componentRef.setInput('view', view);
        const host = fixture.nativeElement as HTMLElement;
        host.style.height = '600px';
        document.body.appendChild(host);
        fixture.detectChanges();
        return fixture;
    }

    afterEach(() => document.body.querySelectorAll('app-chat-sidebar').forEach((el) => el.remove()));

    const root = (fixture: ReturnType<typeof render>) => fixture.nativeElement as HTMLElement;
    const titles = (fixture: ReturnType<typeof render>) =>
        Array.from(root(fixture).querySelectorAll('.row:not(.archive-row) .title')).map((t) => t.textContent?.trim());
    const rows = (fixture: ReturnType<typeof render>) =>
        Array.from(root(fixture).querySelectorAll<HTMLElement>('.row[data-chat-id]'));
    const show = (fixture: ReturnType<typeof render>, view: ChatViewKey) => {
        fixture.componentRef.setInput('view', view);
        fixture.detectChanges();
    };
    const pin = (id: string, position: number, extra: Partial<Chat> = {}) =>
        chat({ id, title: id.toUpperCase(), is_pinned: true, pin_position: position, ...extra });

    describe('archive', () => {
        beforeEach(() => {
            chats.set([
                chat({ id: 'dm', chat_type: 'private', title: 'Bob', unread_count: 1 }),
                chat({ id: 'g1', title: 'Team' }),
                chat({ id: 'ch', chat_type: 'channel', title: 'News', unread_count: 4 }),
                chat({ id: 'a1', chat_type: 'private', title: 'Archie', is_archived: true, unread_count: 2 }),
                chat({ id: 'a2', title: 'Old team', is_archived: true, unread_count: 3 }),
                chat({ id: 'a3', chat_type: 'channel', title: 'Old news', is_archived: true, unread_count: 1 }),
            ]);
        });

        it('keeps archived chats out of every view, including folders and the unread view', async () => {
            const fixture = render('all', [{ id: 'f1', title: 'Work', items: [{ chat_id: 'g1' }, { chat_id: 'a2' }] }]);
            await fixture.whenStable();

            expect(titles(fixture)).toEqual(jasmine.arrayWithExactContents(['Bob', 'Team', 'News']));
            show(fixture, 'direct');
            expect(titles(fixture)).toEqual(['Bob']);
            show(fixture, 'group');
            expect(titles(fixture)).toEqual(['Team']);
            show(fixture, 'channel');
            expect(titles(fixture)).toEqual(['News']);
            show(fixture, 'unread');
            expect(titles(fixture)).toEqual(jasmine.arrayWithExactContents(['Bob', 'News']));
            show(fixture, 'folder:f1');
            expect(titles(fixture)).toEqual(['Team']);
        });

        it('keeps archived chats out of search results but says that some match', () => {
            const fixture = render();
            fixture.componentInstance.onQuery('arch');
            fixture.detectChanges();

            expect(titles(fixture)).toEqual([]);
            expect(root(fixture).querySelector('.archived-matches')?.textContent).toContain('1 archived chat matches');
        });

        it('shows the Archived row on top of All chats with the count and the summed unread', () => {
            const fixture = render();
            const row = root(fixture).querySelector<HTMLElement>('.list > .archive-row')!;

            expect(row).not.toBeNull();
            expect(root(fixture).querySelector('.list')!.firstElementChild).toBe(row);
            expect(row.textContent).toContain('Archived chats');
            expect(row.textContent).toContain('3 chats');
            expect(row.querySelector('.unread')?.textContent?.trim()).toBe('6');
        });

        it('shows the row only on All chats and only when something is archived', () => {
            const fixture = render();
            show(fixture, 'direct');
            expect(root(fixture).querySelector('.archive-row')).toBeNull();

            show(fixture, 'all');
            chats.update((list) => list.map((c) => ({ ...c, is_archived: false })));
            fixture.detectChanges();
            expect(root(fixture).querySelector('.archive-row')).toBeNull();
        });

        it('opens the archive inside the sidebar, leaves the view alone, and goes back', () => {
            const fixture = render('direct');
            fixture.componentInstance.openArchive();
            fixture.detectChanges();

            expect(titles(fixture)).toEqual(jasmine.arrayWithExactContents(['Archie', 'Old team', 'Old news']));
            expect(root(fixture).querySelector('.archive-title')?.textContent).toContain('Archived chats');
            expect(root(fixture).querySelector('.list')!.getAttribute('aria-label')).toBe('Archived chats');
            expect(fixture.componentInstance.view()).toBe('direct');

            root(fixture).querySelector<HTMLButtonElement>('.archive-back')!.click();
            fixture.detectChanges();
            expect(root(fixture).querySelector('.archive-title')).toBeNull();
            expect(titles(fixture)).toEqual(['Bob']);
        });

        it('goes back to the list when another view is picked on the rail', () => {
            const fixture = render();
            fixture.componentInstance.openArchive();
            fixture.detectChanges();

            show(fixture, 'group');

            expect(fixture.componentInstance.showArchive()).toBeFalse();
        });

        it('says so when the archive is empty', () => {
            const fixture = render();
            fixture.componentInstance.openArchive();
            chats.update((list) => list.map((c) => ({ ...c, is_archived: false })));
            fixture.detectChanges();

            expect(root(fixture).querySelector('.empty')?.textContent).toContain('No archived chats');
        });

        it('offers Archive on a row and Unarchive inside the archive, through the store', () => {
            const fixture = render();
            const entries = (target: Chat) =>
                fixture.componentInstance
                    .chatMenu(target)()
                    .filter((e): e is ContextMenuItem => 'label' in e);

            entries(chats()[0]).find((e) => e.label === 'Archive')!.action!();
            expect(store.setArchived).toHaveBeenCalledWith('dm', true);

            entries(chats()[3]).find((e) => e.label === 'Unarchive')!.action!();
            expect(store.setArchived).toHaveBeenCalledWith('a1', false);
        });
    });

    describe('pinned block', () => {
        beforeEach(() => {
            chats.set([
                chat({ id: 'new', title: 'Newest', updated_at: '2026-06-01T00:00:00Z' }),
                pin('p3', 2, { updated_at: '2026-01-01T00:00:00Z' }),
                pin('p1', 0, { updated_at: '2026-02-01T00:00:00Z' }),
                pin('p2', 1, { updated_at: '2026-03-01T00:00:00Z' }),
            ]);
        });

        it('lists pinned chats first in pin_position order, whatever their activity, with no label or rule', () => {
            const fixture = render();

            expect(titles(fixture)).toEqual(['P1', 'P2', 'P3', 'Newest']);
            expect(root(fixture).querySelector('.pinned-label')).toBeNull();
            expect(root(fixture).querySelector('.pinned-end, [role="separator"]')).toBeNull();
            expect(root(fixture).textContent).not.toContain('Pinned');
            // Told apart by the pin beside the name only.
            expect(rows(fixture).map((r) => !!r.querySelector('.pin-icon'))).toEqual([true, true, true, false]);
        });

        it('has no Move entries in the menu of a pinned chat', () => {
            const fixture = render();
            const entries = fixture.componentInstance
                .chatMenu(chats().find((c) => c.id === 'p2')!)()
                .filter((e): e is ContextMenuItem => 'label' in e);

            expect(entries.some((e) => e.label.startsWith('Move'))).toBeFalse();
            expect(entries[0].label).toBe('Unpin');
        });

        describe('keyboard', () => {
            const press = (el: HTMLElement, key: string, altKey = true) =>
                el.dispatchEvent(new KeyboardEvent('keydown', { key, altKey, bubbles: true, cancelable: true }));

            it('moves a focused pinned row with Alt+ArrowDown and announces the new position', () => {
                const fixture = render();
                const event = new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, cancelable: true });
                rows(fixture)[0].dispatchEvent(event);
                fixture.detectChanges();

                expect(event.defaultPrevented).toBeTrue();
                expect(store.reorderPinned).toHaveBeenCalledOnceWith(['p2', 'p1', 'p3']);
                expect(root(fixture).querySelector('[aria-live="polite"]')?.textContent).toContain(
                    'Chat moved to position 2 of 3'
                );
            });

            it('moves up with Alt+ArrowUp and does nothing at the edge or without Alt', () => {
                const fixture = render();
                press(rows(fixture)[0], 'ArrowUp');
                press(rows(fixture)[1], 'ArrowUp', false);
                press(rows(fixture)[3], 'ArrowDown');
                expect(store.reorderPinned).not.toHaveBeenCalled();

                press(rows(fixture)[2], 'ArrowUp');
                expect(store.reorderPinned).toHaveBeenCalledOnceWith(['p1', 'p3', 'p2']);
            });

            it('does not reorder while searching', () => {
                const fixture = render();
                fixture.componentInstance.onQuery('P');
                fixture.detectChanges();

                press(rows(fixture)[0], 'ArrowDown');

                expect(store.reorderPinned).not.toHaveBeenCalled();
            });
        });

        describe('dragging', () => {
            const pointer = (type: string, target: EventTarget, clientY: number) =>
                target.dispatchEvent(
                    new PointerEvent(type, {
                        clientY,
                        button: 0,
                        pointerType: 'mouse',
                        bubbles: true,
                        cancelable: true,
                    })
                );

            it('drops a row into the gap under the pointer, shows the indicator, and does not open the chat', () => {
                const fixture = render();
                const [first, , third] = rows(fixture);
                const start = first.getBoundingClientRect();
                const end = third.getBoundingClientRect();

                pointer('pointerdown', first, start.top + 5);
                pointer('pointermove', document, start.top + 30);
                pointer('pointermove', document, end.bottom - 2);
                fixture.detectChanges();
                expect(first.classList).toContain('is-dragging');
                expect(third.classList).toContain('drop-after');

                pointer('pointerup', document, end.bottom - 2);
                fixture.detectChanges();
                first.click();

                expect(store.reorderPinned).toHaveBeenCalledOnceWith(['p2', 'p3', 'p1']);
                expect(router.navigate).not.toHaveBeenCalled();
                expect(first.classList).not.toContain('is-dragging');
            });

            it('treats a press without travel as a plain click', () => {
                const fixture = render();
                const first = rows(fixture)[0];

                pointer('pointerdown', first, 100);
                pointer('pointermove', document, 102);
                pointer('pointerup', document, 102);
                first.click();

                expect(store.reorderPinned).not.toHaveBeenCalled();
                expect(router.navigate).toHaveBeenCalledWith(['/chats', 'p1']);
            });

            it('Escape cancels a drag without reordering', () => {
                const fixture = render();
                const first = rows(fixture)[0];
                const end = rows(fixture)[2].getBoundingClientRect();

                pointer('pointerdown', first, first.getBoundingClientRect().top + 5);
                pointer('pointermove', document, end.bottom - 2);
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                pointer('pointerup', document, end.bottom - 2);

                expect(store.reorderPinned).not.toHaveBeenCalled();
                expect(first.classList).not.toContain('is-dragging');
            });

            it('does not start from the secondary button', () => {
                const fixture = render();
                const first = rows(fixture)[0];

                first.dispatchEvent(
                    new PointerEvent('pointerdown', { clientY: 10, button: 2, pointerType: 'mouse', bubbles: true })
                );
                pointer('pointermove', document, 400);
                pointer('pointerup', document, 400);

                expect(store.reorderPinned).not.toHaveBeenCalled();
            });

            describe('by touch (long press)', () => {
                const touch = (type: string, target: EventTarget, clientY: number) =>
                    target.dispatchEvent(
                        new PointerEvent(type, {
                            clientX: 20,
                            clientY,
                            button: 0,
                            pointerType: 'touch',
                            bubbles: true,
                            cancelable: true,
                        })
                    );

                beforeEach(() => jasmine.clock().install());
                afterEach(() => jasmine.clock().uninstall());

                it('picks the row up after the hold, shows the indicator and reorders on lift', () => {
                    const fixture = render();
                    const [first, , third] = rows(fixture);
                    const end = third.getBoundingClientRect();

                    touch('pointerdown', first, first.getBoundingClientRect().top + 5);
                    jasmine.clock().tick(350);
                    fixture.detectChanges();
                    expect(first.classList).toContain('is-dragging');

                    touch('pointermove', document, first.getBoundingClientRect().top + 40);
                    touch('pointermove', document, end.bottom - 2);
                    fixture.detectChanges();
                    expect(third.classList).toContain('drop-after');

                    touch('pointerup', document, end.bottom - 2);
                    fixture.detectChanges();
                    first.click();

                    expect(store.reorderPinned).toHaveBeenCalledOnceWith(['p2', 'p3', 'p1']);
                    expect(router.navigate).not.toHaveBeenCalled();
                });

                it('treats a swipe before the hold as scrolling, not as a pick-up', () => {
                    const fixture = render();
                    const first = rows(fixture)[0];
                    const top = first.getBoundingClientRect().top;

                    touch('pointerdown', first, top + 5);
                    touch('pointermove', document, top + 60);
                    jasmine.clock().tick(400);
                    fixture.detectChanges();

                    expect(first.classList).not.toContain('is-dragging');
                    touch('pointerup', document, top + 60);
                    expect(store.reorderPinned).not.toHaveBeenCalled();
                });

                it('opens the row menu when a held row is lifted without moving, and not the chat', () => {
                    const fixture = render();
                    const first = rows(fixture)[0];
                    const menus = TestBed.inject(ContextMenuService);

                    touch('pointerdown', first, 100);
                    jasmine.clock().tick(350);
                    touch('pointerup', document, 100);
                    first.click();

                    expect(menus.current()?.items.length).toBeGreaterThan(0);
                    expect(router.navigate).not.toHaveBeenCalled();
                    expect(store.reorderPinned).not.toHaveBeenCalled();
                });
            });

            it('removes its document listeners when it ends', () => {
                const fixture = render();
                const first = rows(fixture)[0];
                const remove = spyOn(document, 'removeEventListener').and.callThrough();

                pointer('pointerdown', first, 10);
                pointer('pointerup', document, 10);

                expect(remove.calls.allArgs().map((a) => a[0])).toEqual(
                    jasmine.arrayContaining(['pointermove', 'pointerup', 'pointercancel', 'keydown', 'selectstart'])
                );
            });
        });
    });
});
