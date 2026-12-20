import { ChangeDetectionStrategy, Component, NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { DEFAULT_APPEARANCE } from '../../../core/models/appearance.model';
import { AppearanceStore } from '../../../core/services/appearance-store.service';
import { BackgroundImageService } from '../../../core/services/background-image.service';
import { ChatPanelStoreService } from '../../../core/services/chat-panel-store.service';
import { ChatStoreService } from '../../../core/services/chat-store.service';
import { ContactsStoreService } from '../../../core/services/contacts-store.service';
import { DirectoryService } from '../../../core/services/directory.service';
import { FolderStoreService } from '../../../core/services/folder-store.service';
import { SessionService } from '../../../core/services/session.service';
import { isShown, mountInFrame, NarrowFrame } from '../../../testing/narrow-frame';
import { ChatPanelComponent } from '../chat-panel/chat-panel.component';
import { ChatSidebarComponent } from '../chat-sidebar/chat-sidebar.component';
import { ContactsListComponent } from '../contacts-list/contacts-list.component';
import { CreateChannelComponent } from '../create-channel/create-channel.component';
import { CreateDialogService } from '../create-dialog.service';
import { CreateGroupComponent } from '../create-group/create-group.component';
import { FolderDialogService } from '../folder-dialog.service';
import { FolderEditDialogComponent } from '../folder-edit-dialog/folder-edit-dialog.component';
import { InfoDialogComponent } from '../info-dialog/info-dialog.component';
import { InfoDialogService } from '../info-dialog/info-dialog.service';
import { MediaViewerComponent } from '../media-viewer/media-viewer.component';
import { NavigationRailComponent } from '../navigation-rail/navigation-rail.component';
import { ChatShellComponent } from './chat-shell.component';

/** The shell's own layout is under test; what it hosts is not, so each piece is an empty element. */
const stub = (selector: string) => {
    @Component({ selector, template: '<span>stub</span>', changeDetection: ChangeDetectionStrategy.OnPush })
    class Stub {}
    return Stub;
};
const StubRail = stub('app-navigation-rail');
const StubSidebar = stub('app-chat-sidebar');
const StubPanel = stub('app-chat-panel');
const StubContacts = stub('app-contacts-list');
const StubGroup = stub('app-create-group');
const StubChannel = stub('app-create-channel');
const StubInfo = stub('app-info-dialog');
const StubViewer = stub('app-media-viewer');
const StubFolderDialog = stub('app-folder-edit-dialog');

describe('ChatShellComponent (phone and tablet layout)', () => {
    let fixture: ComponentFixture<ChatShellComponent>;
    let activeChatId: ReturnType<typeof signal<string | null>>;
    let folders: ReturnType<typeof signal<{ id: string }[]>>;
    let appearance: ReturnType<typeof signal<typeof DEFAULT_APPEARANCE>>;
    let frame: NarrowFrame | null;

    function shell(width: number): HTMLElement {
        // The component reads the real window's media query once at construction; the frame it is laid
        // out in answers for the phone, so tell the component the same thing.
        const real = window.matchMedia.bind(window);
        spyOn(window, 'matchMedia').and.callFake((query: string) =>
            query === '(width < 48rem)'
                ? ({
                      matches: width < 768,
                      addEventListener: () => undefined,
                      removeEventListener: () => undefined,
                  } as unknown as MediaQueryList)
                : real(query)
        );
        fixture = TestBed.createComponent(ChatShellComponent);
        fixture.detectChanges();
        frame = mountInFrame(fixture.nativeElement as HTMLElement, width, 700);
        return fixture.nativeElement as HTMLElement;
    }
    const q = (host: HTMLElement, selector: string) => host.querySelector(selector);

    beforeEach(async () => {
        activeChatId = signal<string | null>(null);
        folders = signal<{ id: string }[]>([]);
        appearance = signal({ ...DEFAULT_APPEARANCE, hidden_views: ['unread' as const] });
        frame = null;

        TestBed.configureTestingModule({
            imports: [ChatShellComponent],
            providers: [
                provideRouter([]),
                {
                    provide: ChatStoreService,
                    useValue: {
                        isOnline: signal(true),
                        activeChatId,
                        chats: signal([]),
                        bindRealtime: () => undefined,
                        loadChats: () => Promise.resolve(),
                    },
                },
                { provide: DirectoryService, useValue: { warm: () => Promise.resolve() } },
                { provide: SessionService, useValue: {} },
                {
                    provide: AppearanceStore,
                    useValue: { value: appearance, load: () => Promise.resolve() },
                },
                { provide: BackgroundImageService, useValue: { colorFor: () => Promise.resolve(null) } },
                { provide: ChatPanelStoreService, useValue: { open: signal(false) } },
                { provide: FolderStoreService, useValue: { folders, loaded: signal(true) } },
                { provide: ContactsStoreService, useValue: { load: () => Promise.resolve() } },
                { provide: InfoDialogService, useValue: { chatId: signal(null), close: () => undefined } },
                { provide: CreateDialogService, useValue: { open: signal(null) } },
            ],
        });
        TestBed.overrideComponent(ChatShellComponent, {
            // The stubs declare no inputs; the bindings the shell makes to them are not under test.
            remove: {
                imports: [
                    NavigationRailComponent,
                    ChatSidebarComponent,
                    ChatPanelComponent,
                    ContactsListComponent,
                    CreateGroupComponent,
                    CreateChannelComponent,
                    InfoDialogComponent,
                    MediaViewerComponent,
                    FolderEditDialogComponent,
                ],
            },
            add: {
                schemas: [NO_ERRORS_SCHEMA],
                imports: [
                    StubRail,
                    StubSidebar,
                    StubPanel,
                    StubContacts,
                    StubGroup,
                    StubChannel,
                    StubInfo,
                    StubViewer,
                    StubFolderDialog,
                ],
            },
        });
        await TestBed.compileComponents();
    });

    afterEach(() => {
        frame?.dispose();
    });

    it('renders the folder dialog itself, so it opens even when the rail is not shown', () => {
        appearance.set({
            ...DEFAULT_APPEARANCE,
            hidden_views: ['unread', 'direct', 'groups', 'channels', 'contacts'],
        });
        const host = shell(1024);
        expect(q(host, '.rail')).toBeNull();
        expect(q(host, 'app-folder-edit-dialog')).toBeNull();

        TestBed.inject(FolderDialogService).open({ preselected: ['c1'] });
        fixture.detectChanges();

        expect(q(host, 'app-folder-edit-dialog')).not.toBeNull();
    });

    describe('on a phone (390px)', () => {
        it('shows the chat list alone when no chat is open', () => {
            const host = shell(390);

            expect(isShown(q(host, '.sidebar'))).toBeTrue();
            expect(isShown(q(host, '.conversation'))).toBeFalse();
        });

        it('gives the list the whole width, not a column', () => {
            const host = shell(390);

            expect(Math.round((q(host, '.sidebar') as HTMLElement).getBoundingClientRect().width)).toBe(390);
        });

        it('shows the conversation alone once a chat is open, and the list again after going back', () => {
            activeChatId.set('c1');
            const host = shell(390);

            expect(isShown(q(host, '.conversation'))).toBeTrue();
            expect(isShown(q(host, '.sidebar'))).toBeFalse();
            expect(Math.round((q(host, '.conversation') as HTMLElement).getBoundingClientRect().width)).toBe(390);

            activeChatId.set(null);
            fixture.detectChanges();
            expect(isShown(q(host, '.sidebar'))).toBeTrue();
            expect(isShown(q(host, '.conversation'))).toBeFalse();
        });

        it('keeps the bottom bar under the list when the rail has something to switch between', () => {
            const host = shell(390);
            const rail = q(host, '.rail') as HTMLElement;
            const list = q(host, '.sidebar') as HTMLElement;

            expect(isShown(rail)).toBeTrue();
            expect(rail.getBoundingClientRect().top).toBeGreaterThanOrEqual(list.getBoundingClientRect().bottom - 1);
        });

        it('hides the bottom bar while a conversation fills the screen', () => {
            activeChatId.set('c1');
            const host = shell(390);

            expect(isShown(q(host, '.rail'))).toBeFalse();
        });

        it('drops the bottom bar altogether when only All chats is left and there are no folders', () => {
            appearance.set({
                ...DEFAULT_APPEARANCE,
                hidden_views: ['unread', 'direct', 'groups', 'channels', 'contacts'],
            });
            const host = shell(390);

            expect(q(host, '.rail')).toBeNull();
            expect(isShown(q(host, '.sidebar'))).toBeTrue();
        });

        it('fills the visible height, which the viewport service narrows while the keyboard is up', () => {
            const host = shell(390);
            const frameHeight = 700;
            expect(Math.round(host.getBoundingClientRect().height)).toBe(frameHeight);

            frame!.document.documentElement.style.setProperty('--app-height', '420px');
            expect(Math.round(host.getBoundingClientRect().height)).toBe(420);
        });
    });

    describe('on a tablet (768px)', () => {
        it('shows the list and the conversation side by side', () => {
            activeChatId.set('c1');
            const host = shell(768);
            const list = (q(host, '.sidebar') as HTMLElement).getBoundingClientRect();
            const conversation = (q(host, '.conversation') as HTMLElement).getBoundingClientRect();

            expect(isShown(q(host, '.sidebar'))).toBeTrue();
            expect(isShown(q(host, '.conversation'))).toBeTrue();
            expect(conversation.left).toBeGreaterThanOrEqual(list.right - 1);
            expect(list.width).toBeLessThan(768);
        });

        it('keeps the rail as a column, not a bottom bar', () => {
            const host = shell(768);
            const rail = (q(host, '.rail') as HTMLElement).getBoundingClientRect();

            expect(rail.left).toBe(0);
            expect(rail.width).toBeLessThan(100);
        });
    });

    describe('at the narrowest phone width (320px)', () => {
        it('does not scroll sideways', () => {
            const host = shell(320);

            expect(host.scrollWidth).toBeLessThanOrEqual(320);
        });
    });
});
