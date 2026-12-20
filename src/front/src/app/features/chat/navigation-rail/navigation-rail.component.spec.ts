import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { HiddenViewId } from '../../../core/models/appearance.model';
import { Chat, UserProfile } from '../../../core/models/chat.model';
import { AppearanceStore } from '../../../core/services/appearance-store.service';
import { AuthApiService } from '../../../core/services/auth-api.service';
import { ChatStoreService } from '../../../core/services/chat-store.service';
import { CryptoApiService } from '../../../core/services/crypto-api.service';
import { Folder, FolderApiService } from '../../../core/services/folder-api.service';
import { FolderStoreService } from '../../../core/services/folder-store.service';
import { KeyStoreService } from '../../../core/services/key-store.service';
import { MessageService } from '../../../core/services/message.service';
import { ProfileApiService } from '../../../core/services/profile-api.service';
import { SessionService } from '../../../core/services/session.service';
import { WebSocketService } from '../../../core/services/websocket.service';
import { SettingsService } from '../../settings/settings.service';
import { FolderDialogService } from '../folder-dialog.service';
import { NavigationRailComponent } from './navigation-rail.component';

const AVATAR = 'http://localhost:4200/objects/avatars/me.webp';

/** The shape `GET /profile/me` really returns: the avatar is `avatar_url`, not `avatar`. */
const ME: UserProfile = {
    id: 'u1',
    full_name: 'Ada Lovelace',
    username: 'ada',
    email: 'ada@example.test',
    phone_number: '',
    public_key: '',
    bio: null,
    avatar_url: AVATAR,
    is_active: true,
};

const folders = signal<Folder[]>([]);
const chatList = signal<Chat[]>([]);

describe('NavigationRailComponent avatar', () => {
    let fixture: ComponentFixture<NavigationRailComponent>;
    let session: SessionService;
    let authApi: jasmine.SpyObj<AuthApiService>;

    function avatarSrc(): string | null {
        return (fixture.nativeElement as HTMLElement).querySelector('app-avatar img.face')?.getAttribute('src') ?? null;
    }

    beforeEach(async () => {
        folders.set([]);
        chatList.set([]);
        localStorage.removeItem('appearance.v1');
        authApi = jasmine.createSpyObj<AuthApiService>('AuthApiService', ['me']);
        authApi.me.and.returnValue(of(ME));
        const keyStore = jasmine.createSpyObj<KeyStoreService>('KeyStoreService', ['lock']);
        (keyStore as unknown as { isUnlocked: unknown }).isUnlocked = signal(true);

        await TestBed.configureTestingModule({
            imports: [NavigationRailComponent],
            providers: [
                provideRouter([]),
                { provide: AuthApiService, useValue: authApi },
                { provide: KeyStoreService, useValue: keyStore },
                { provide: CryptoApiService, useValue: {} },
                { provide: MessageService, useValue: {} },
                { provide: WebSocketService, useValue: {} },
                { provide: ProfileApiService, useValue: {} },
                { provide: ChatStoreService, useValue: { chats: chatList } },
                { provide: FolderApiService, useValue: { getFolders: () => of(folders()) } },
            ],
        }).compileComponents();

        session = TestBed.inject(SessionService);
        fixture = TestBed.createComponent(NavigationRailComponent);
        fixture.componentRef.setInput('view', 'all');
        // The test window's width is arbitrary; layouts are chosen per spec.
        fixture.componentInstance.narrow.set(false);
    });

    it('shows the avatar from a profile loaded from the API (avatar_url)', async () => {
        await session.restore();
        fixture.detectChanges();

        // Rendered on the origin the app is opened from, not the stored absolute one.
        expect(avatarSrc()).toBe(`${location.origin}/objects/avatars/me.webp`);
    });

    it('still shows it after a simulated full reload (state dropped, profile fetched again)', async () => {
        await session.restore();
        session.user.set(null);
        fixture.detectChanges();
        expect(avatarSrc()).toBeNull();

        await session.restore();
        fixture.detectChanges();

        expect(authApi.me).toHaveBeenCalledTimes(2);
        // Rendered on the origin the app is opened from, not the stored absolute one.
        expect(avatarSrc()).toBe(`${location.origin}/objects/avatars/me.webp`);
    });

    describe('views', () => {
        const root = () => fixture.nativeElement as HTMLElement;
        const button = (label: string) =>
            root().querySelector<HTMLButtonElement>(`nav button[aria-label^="${label}"]`)!;

        it('offers the system views and a New folder entry, marking the selected one', async () => {
            await session.restore();
            fixture.detectChanges();

            for (const label of ['All chats', 'Unread', 'Direct', 'Groups', 'Channels', 'New folder']) {
                expect(button(label)).withContext(label).not.toBeNull();
            }
            expect(button('All chats').getAttribute('aria-current')).toBe('page');
            expect(button('Groups').getAttribute('aria-current')).toBeNull();
        });

        it('has a Contacts entry that requests the view and takes the current mark from the chat view', async () => {
            await session.restore();
            fixture.detectChanges();
            let requested = 0;
            fixture.componentInstance.contactsRequested.subscribe(() => requested++);

            button('Contacts').click();
            expect(requested).toBe(1);
            expect(button('Contacts').getAttribute('aria-current')).toBeNull();

            fixture.componentRef.setInput('contactsActive', true);
            fixture.detectChanges();
            expect(button('Contacts').getAttribute('aria-current')).toBe('page');
            expect(button('All chats').getAttribute('aria-current')).toBeNull();
        });

        describe('hiding built-in views', () => {
            let appearance: AppearanceStore;
            let settings: SettingsService;

            beforeEach(async () => {
                localStorage.removeItem('appearance.v1');
                await session.restore();
                appearance = TestBed.inject(AppearanceStore);
                // The debounced save would reach for HTTP; these specs are about what the rail does.
                spyOn(appearance as unknown as { flush: () => Promise<void> }, 'flush').and.resolveTo();
                settings = TestBed.inject(SettingsService);
                spyOn(settings, 'open');
                fixture.detectChanges();
            });

            const hide = (...ids: HiddenViewId[]) => {
                appearance.update({ hidden_views: ids });
                fixture.detectChanges();
            };
            const labels = () =>
                Array.from(root().querySelectorAll('nav .tabs > button, nav > button')).map((b) =>
                    b.getAttribute('aria-label')
                );

            it('does not render a hidden view, and Contacts can be hidden too', () => {
                hide('unread', 'contacts');
                expect(button('Unread')).toBeNull();
                expect(button('Contacts')).toBeNull();
                expect(button('All chats')).not.toBeNull();
                expect(labels().length).toBeGreaterThan(0);
            });

            it('Hide from sidebar writes hidden_views through the store', () => {
                const entries = fixture.componentInstance.defaultViewMenu({ id: 'unread' })() as {
                    label: string;
                    action?: () => void;
                }[];
                const hideEntry = entries.find((e) => e.label === 'Hide from sidebar')!;
                hideEntry.action!();
                expect(appearance.value().hidden_views).toEqual(['unread']);
            });

            it('offers Manage folders…, which opens Settings on the Folders tab', () => {
                const entries = fixture.componentInstance.defaultViewMenu({ id: 'all' })() as {
                    label: string;
                    action?: () => void;
                }[];
                entries.find((e) => e.label === 'Manage folders…')!.action!();
                expect(settings.open).toHaveBeenCalledWith('folders');
            });

            it('disables Hide for All chats, with a reason, and does not hide it', () => {
                hide('direct', 'groups', 'channels', 'unread');
                const entries = fixture.componentInstance.defaultViewMenu({ id: 'all' })() as {
                    label: string;
                    disabled?: boolean;
                    disabledReason?: string;
                    action?: () => void;
                }[];
                const hideEntry = entries.find((e) => e.label === 'Hide from sidebar')!;
                expect(hideEntry.disabled).toBeTrue();
                expect(hideEntry.disabledReason).toContain('always shown');
                hideEntry.action!();
                expect(appearance.value().hidden_views).not.toContain('all');
            });

            it('the folder menu also offers Manage folders…', () => {
                const folder: Folder = { id: 'f1', title: 'Work', icon: null, items: [] };
                const entries = fixture.componentInstance.folderMenu(folder)() as { label?: string }[];
                expect(entries.some((e) => e.label === 'Manage folders…')).toBeTrue();
            });
        });

        it('emits the chosen view, for system views and folders alike', async () => {
            TestBed.inject(FolderStoreService).folders.set([{ id: 'f1', title: 'Work', items: [] }]);
            await session.restore();
            fixture.detectChanges();
            await fixture.whenStable();
            fixture.detectChanges();
            const emitted: string[] = [];
            fixture.componentInstance.viewChange.subscribe((v) => emitted.push(v));

            button('Groups').click();
            button('Folder Work').click();

            expect(emitted).toEqual(['group', 'folder:f1']);
            expect(button('Folder Work').querySelector('svg')).not.toBeNull();
        });

        it('draws the chosen icon, falling back to the folder icon when unset or unknown', async () => {
            TestBed.inject(FolderStoreService).folders.set([
                { id: 'f1', title: 'Work', icon: 'briefcase', items: [] },
                { id: 'f2', title: 'Plain', icon: null, items: [] },
                { id: 'f3', title: 'Odd', icon: 'no-such-icon', items: [] },
            ]);
            await session.restore();
            fixture.detectChanges();
            await fixture.whenStable();
            fixture.detectChanges();

            const art = (label: string) => button(label).querySelector('svg')!.innerHTML;
            expect(art('Folder Work')).not.toBe(art('Folder Plain'));
            expect(art('Folder Odd')).toBe(art('Folder Plain'));
        });

        it('asks for the folder dialog from New folder (the shell renders it)', async () => {
            await session.restore();
            fixture.detectChanges();

            button('New folder').click();

            expect(TestBed.inject(FolderDialogService).request()).toEqual({
                folder: null,
                focus: 'name',
                preselected: [],
            });
            expect(root().querySelector('app-folder-edit-dialog')).toBeNull();
        });

        describe('compact strip', () => {
            beforeEach(async () => {
                await session.restore();
                fixture.detectChanges();
                document.body.appendChild(root());
            });
            afterEach(() => root().remove());

            it('is a narrow strip, no wider than 64px', () => {
                const width = root().getBoundingClientRect().width;
                expect(width).toBeGreaterThanOrEqual(56);
                expect(width).toBeLessThanOrEqual(64);
            });

            it('keeps 44px tiles with 24px icons, all centred in the strip', () => {
                const strip = root().getBoundingClientRect();
                const buttons = Array.from(root().querySelectorAll<HTMLElement>('.rail-button, .account-trigger'));
                expect(buttons.length).toBeGreaterThan(4);
                for (const b of buttons) {
                    const box = b.getBoundingClientRect();
                    expect(box.width)
                        .withContext(b.getAttribute('aria-label') ?? b.className)
                        .toBeGreaterThanOrEqual(44);
                    expect(box.height).toBeGreaterThanOrEqual(44);
                    expect(Math.abs(box.left + box.width / 2 - (strip.left + strip.width / 2))).toBeLessThanOrEqual(
                        1.5
                    );
                }
                const icon = root().querySelector<HTMLElement>('.rail-button lucide-icon')!.getBoundingClientRect();
                expect(Math.round(icon.width)).toBe(24);
            });

            it('names every icon-only control for assistive tech and the pointer', () => {
                for (const b of Array.from(root().querySelectorAll<HTMLElement>('.rail-button'))) {
                    const name = b.getAttribute('aria-label') ?? b.textContent?.trim();
                    expect(name).withContext(b.outerHTML).toBeTruthy();
                    expect(b.getAttribute('title')).withContext(b.outerHTML).toBeTruthy();
                }
            });

            it('keeps a three-digit unread badge inside the strip', () => {
                chatList.set([{ id: 'a', chat_type: 'group', unread_count: 150, is_archived: false } as Chat]);
                TestBed.inject(FolderStoreService).folders.set([
                    { id: 'f1', title: 'Work', items: [{ chat_id: 'a' }] },
                ]);
                fixture.detectChanges();
                const strip = root().getBoundingClientRect();
                const badge = root().querySelector<HTMLElement>('.badge')!;

                expect(badge.textContent?.trim()).toBe('99+');
                const box = badge.getBoundingClientRect();
                expect(box.right).toBeLessThanOrEqual(strip.right);
                expect(box.left).toBeGreaterThanOrEqual(strip.left);
            });
        });
    });

    describe('settings entry', () => {
        let settings: SettingsService;

        beforeEach(async () => {
            settings = TestBed.inject(SettingsService);
            await session.restore();
            fixture.detectChanges();
        });

        afterEach(() => settings.close());

        const root = () => fixture.nativeElement as HTMLElement;

        it('has a Settings button that opens the dialog on the Profile tab', () => {
            const button = root().querySelector<HTMLButtonElement>('button[title="Settings"]')!;
            button.focus();
            button.click();

            expect(settings.activeTab()).toBe('profile');
        });

        const menuItems = () => [...root().querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
        const openMenu = () => {
            root().querySelector<HTMLButtonElement>('.account-trigger')!.click();
            fixture.detectChanges();
        };

        it('on desktop keeps the standalone gear and has no Settings item in the account menu', () => {
            openMenu();
            expect(root().querySelector('button[title="Settings"]')).not.toBeNull();
            expect(menuItems().some((b) => b.textContent!.trim() === 'Settings')).toBeFalse();
        });

        it('on mobile moves Settings into the account menu and hides the gear', () => {
            fixture.componentInstance.narrow.set(true);
            fixture.detectChanges();
            expect(root().querySelector('button[title="Settings"]')).toBeNull();

            openMenu();
            const item = menuItems().find((b) => b.textContent!.trim() === 'Settings')!;
            expect(item).toBeDefined();
            item.click();

            expect(settings.activeTab()).toBe('profile');
            fixture.detectChanges();
            expect(root().querySelector('[role="menu"]')).toBeNull();
        });

        it('opens Profile and Security from the account menu', () => {
            root().querySelector<HTMLButtonElement>('.account-trigger')!.click();
            fixture.detectChanges();
            const items = [...root().querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];

            items.find((b) => b.textContent!.includes('Change password'))!.click();
            expect(settings.activeTab()).toBe('security');
            fixture.detectChanges();
            expect(root().querySelector('[role="menu"]')).toBeNull();
        });
    });
});
