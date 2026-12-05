import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { NEVER, of, throwError } from 'rxjs';

import { StickerPack, StickerPackSummary } from '../../../../core/models/sticker.model';
import { DirectoryService } from '../../../../core/services/directory.service';
import { StickerApiService } from '../../../../core/services/sticker-api.service';
import { StickerDiscoveryComponent } from './sticker-discovery.component';
import { stickerDiscoveryDeepLinkGuard, StickerDiscoveryService } from './sticker-discovery.service';

function summary(id: string, over: Partial<StickerPackSummary> = {}): StickerPackSummary {
    return {
        id,
        owner_id: 'author',
        owner_name: 'Ada',
        title: `Pack ${id}`,
        is_public: true,
        sticker_count: 3,
        cover_image_url: null,
        ...over,
    };
}

function full(id: string): StickerPack {
    return {
        id,
        owner_id: 'author',
        title: `Pack ${id}`,
        is_public: true,
        stickers: [0, 1, 2, 3, 4].map((n) => ({
            id: `${id}-${n}`,
            pack_id: id,
            image_url: `https://files.test/${id}-${n}.png`,
            emoji: '😀',
            position: n,
        })),
    };
}

describe('StickerDiscoveryComponent', () => {
    let fixture: ComponentFixture<StickerDiscoveryComponent>;
    let api: jasmine.SpyObj<StickerApiService>;
    let directory: jasmine.SpyObj<DirectoryService>;

    async function render(): Promise<HTMLElement> {
        fixture = TestBed.createComponent(StickerDiscoveryComponent);
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();
        return fixture.nativeElement as HTMLElement;
    }

    beforeEach(() => {
        api = jasmine.createSpyObj<StickerApiService>('StickerApiService', [
            'getPublicPacks',
            'getMyPacks',
            'getPack',
            'subscribe',
            'unsubscribe',
        ]);
        api.getPublicPacks.and.returnValue(of([summary('a'), summary('b')]));
        api.getMyPacks.and.returnValue(of([]));
        api.getPack.and.callFake((id: string) => of(full(id)));
        api.subscribe.and.returnValue(of(null));
        api.unsubscribe.and.returnValue(of(null));
        directory = jasmine.createSpyObj<DirectoryService>('DirectoryService', ['isMe', 'lookup', 'resolveMissing']);
        directory.isMe.and.callFake((id: string) => id === 'me');
        directory.lookup.and.returnValue({
            userId: 'author',
            name: 'Ada',
            username: null,
            avatarUrl: null,
            resolved: true,
        });
        directory.resolveMissing.and.resolveTo();
        TestBed.configureTestingModule({
            providers: [
                { provide: StickerApiService, useValue: api },
                { provide: DirectoryService, useValue: directory },
            ],
        });
    });

    it('renders a card per pack with the author, count and at most four sticker thumbnails', async () => {
        const root = await render();
        const cards = root.querySelectorAll('.pack');
        expect(cards.length).toBe(2);
        expect(cards[0].textContent).toContain('Pack a');
        expect(cards[0].textContent).toContain('by Ada');
        expect(cards[0].textContent).toContain('3 stickers');
        expect(cards[0].querySelectorAll('img.tile').length).toBe(4);
    });

    it('shows every pack the server returns: it no longer lists empty ones, so nothing is filtered', async () => {
        api.getPublicPacks.and.returnValue(of([summary('a'), summary('b', { sticker_count: 1 })]));
        const root = await render();
        expect(root.querySelectorAll('.pack').length).toBe(2);
    });

    it("names the author from the server's owner_name, with no directory lookup", async () => {
        api.getPublicPacks.and.returnValue(of([summary('a', { owner_name: 'Grace' })]));
        const root = await render();
        expect(root.querySelector('.pack')!.textContent).toContain('by Grace');
        expect(directory.lookup).not.toHaveBeenCalled();
        expect(directory.resolveMissing).not.toHaveBeenCalled();
    });

    it("says You for the user's own packs", async () => {
        api.getPublicPacks.and.returnValue(of([summary('mine', { owner_id: 'me', owner_name: 'Ignored' })]));
        const root = await render();
        expect(root.querySelector('.pack')!.textContent).toContain('by You');
    });

    it("shows skeleton tiles until a pack's stickers arrive", async () => {
        api.getPack.and.returnValue(NEVER);
        const root = await render();
        expect(root.querySelectorAll('.pack app-skeleton').length).toBeGreaterThan(0);
        expect(root.querySelectorAll('img.tile').length).toBe(0);
    });

    it('shows the empty state for a search with no results', async () => {
        api.getPublicPacks.and.returnValue(of([]));
        const root = await render();
        expect(root.textContent).toContain('No public packs yet.');
        fixture.componentInstance.query.set('zzz');
        fixture.detectChanges();
        expect(root.textContent).toContain('No public packs match your search.');
    });

    it('shows an error with a retry that reloads', async () => {
        api.getPublicPacks.and.returnValue(throwError(() => new Error('boom')));
        const root = await render();
        expect(root.querySelector('[role="alert"]')?.textContent).toContain('Could not load');

        api.getPublicPacks.and.returnValue(of([summary('a')]));
        (root.querySelector('.state button') as HTMLButtonElement).click();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(root.querySelectorAll('.pack').length).toBe(1);
    });

    it('adds a pack, then shows Added with a way to remove it', async () => {
        const root = await render();
        const button = () => root.querySelector('.pack .subscribe-btn') as HTMLButtonElement;
        expect(button().textContent).toContain('Add');

        button().click();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(api.subscribe).toHaveBeenCalledWith('a');
        expect(button().textContent).toContain('Added');
        expect(button().textContent).toContain('Remove');

        button().click();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(api.unsubscribe).toHaveBeenCalledWith('a');
        expect(button().textContent).not.toContain('Added');
    });

    it('never offers Add for a pack the user owns', async () => {
        api.getPublicPacks.and.returnValue(of([summary('mine', { owner_id: 'me' })]));
        const root = await render();
        expect(root.querySelector('.subscribe-btn')).toBeNull();
        expect(root.querySelector('.owned')?.textContent).toContain('Yours');
        expect(root.querySelector('.sub')?.textContent).toContain('by You');
    });

    it('pre-marks packs already in the tray as Added', async () => {
        api.getMyPacks.and.returnValue(of([summary('a')]));
        const root = await render();
        expect(root.querySelector('.pack .subscribe-btn')?.textContent).toContain('Added');
    });

    it('offers Load more only when the page was full, and appends the next page', async () => {
        const page = Array.from({ length: 24 }, (_, n) => summary(`p${n}`));
        api.getPublicPacks.and.returnValues(of(page), of([summary('extra')]));
        const root = await render();
        const more = root.querySelector('.more button') as HTMLButtonElement;
        expect(more).not.toBeNull();

        more.click();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(api.getPublicPacks.calls.mostRecent().args).toEqual([undefined, 24, 24]);
        expect(root.querySelectorAll('.pack').length).toBe(25);
        expect(root.querySelector('.more')).toBeNull();
    });

    it('is a labelled modal dialog that emits closed on the close button and the backdrop', async () => {
        const root = await render();
        expect(root.querySelector('[role="dialog"]')?.getAttribute('aria-modal')).toBe('true');
        let closed = 0;
        fixture.componentInstance.closed.subscribe(() => closed++);
        (root.querySelector('.close') as HTMLButtonElement).click();
        (root.querySelector('.backdrop') as HTMLElement).click();
        expect(closed).toBe(2);
    });
});

describe('stickerDiscoveryDeepLinkGuard', () => {
    let router: { navigated: boolean; url: string; parseUrl: jasmine.Spy };
    let service: StickerDiscoveryService;

    beforeEach(() => {
        router = { navigated: false, url: '/', parseUrl: jasmine.createSpy().and.returnValue('REDIRECT') };
        TestBed.configureTestingModule({ providers: [{ provide: Router, useValue: router }] });
        service = TestBed.inject(StickerDiscoveryService);
    });

    const run = () => TestBed.runInInjectionContext(() => stickerDiscoveryDeepLinkGuard({} as never, {} as never));

    it('opens the dialog and sends a cold load to the chat shell', () => {
        expect(run()).toBe('REDIRECT' as never);
        expect(service.isOpen()).toBeTrue();
        expect(router.parseUrl).toHaveBeenCalledWith('/chats');
    });

    it('opens over the current chat without navigating when followed from inside the shell', () => {
        router.navigated = true;
        router.url = '/chats/abc';
        expect(run()).toBeFalse();
        expect(service.isOpen()).toBeTrue();
    });
});
