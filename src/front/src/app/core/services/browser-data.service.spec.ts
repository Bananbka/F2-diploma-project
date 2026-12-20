import { TestBed } from '@angular/core/testing';

import { BrowserDataService, forgetAccountData, forgetBrowserData, PAGE_NAVIGATE } from './browser-data.service';
import { SESSION_HINT_KEY } from './session.service';
import { THEME_STORAGE_KEY } from './theme.service';

class MemoryStorage implements Storage {
    private readonly map = new Map<string, string>();
    get length(): number {
        return this.map.size;
    }
    clear(): void {
        this.map.clear();
    }
    getItem(key: string): string | null {
        return this.map.get(key) ?? null;
    }
    key(index: number): string | null {
        return [...this.map.keys()][index] ?? null;
    }
    removeItem(key: string): void {
        this.map.delete(key);
    }
    setItem(key: string, value: string): void {
        this.map.set(key, value);
    }
    keys(): string[] {
        return [...this.map.keys()].sort();
    }
}

describe('forgetBrowserData', () => {
    let storage: MemoryStorage;

    beforeEach(() => {
        storage = new MemoryStorage();
        for (const key of [
            'ns.trusted_peers',
            'ns.private_peers',
            'ns.encrypted_chats',
            'ns.refusals',
            'ns.something_new',
            'mg.maps-auto.v1',
            'picker-recents:me:emoji',
            'picker-recents:me:stickers',
            'reaction-recents.v1:me',
            THEME_STORAGE_KEY,
            'ns.device_id',
            SESSION_HINT_KEY,
            'chat-panel-open',
            'emoji-skin-tone',
            'appearance.v1',
        ]) {
            storage.setItem(key, 'x');
        }
    });

    it('clears the trust, pin, refusal and recents records and any other ns.* or mg.* key', () => {
        forgetBrowserData(storage);
        expect(storage.keys()).not.toContain('ns.trusted_peers');
        expect(storage.keys()).not.toContain('ns.private_peers');
        expect(storage.keys()).not.toContain('ns.encrypted_chats');
        expect(storage.keys()).not.toContain('ns.refusals');
        expect(storage.keys()).not.toContain('ns.something_new');
        expect(storage.keys()).not.toContain('mg.maps-auto.v1');
        expect(storage.keys()).not.toContain('picker-recents:me:emoji');
        expect(storage.keys()).not.toContain('picker-recents:me:stickers');
        expect(storage.keys()).not.toContain('reaction-recents.v1:me');
    });

    it('keeps the theme, this device id and the session hint, and plain interface preferences', () => {
        forgetBrowserData(storage);
        expect(storage.keys()).toEqual(
            ['appearance.v1', 'chat-panel-open', 'emoji-skin-tone', 'ns.device_id', SESSION_HINT_KEY, THEME_STORAGE_KEY].sort()
        );
    });

    it('reports what it removed, and survives storage that throws', () => {
        expect(forgetBrowserData(storage)).toContain('ns.refusals');
        const broken = {
            get length(): number {
                throw new Error('blocked');
            },
        } as unknown as Storage;
        expect(forgetBrowserData(broken)).toEqual([]);
    });
});

describe('forgetAccountData', () => {
    it('removes only the one account\'s entries from the shared maps, and its own recents', () => {
        const storage = new MemoryStorage();
        storage.setItem('ns.trusted_peers', JSON.stringify({ 'me:a': 1, 'other:b': 2 }));
        storage.setItem('ns.private_peers', JSON.stringify({ 'me:chat1': 'a' }));
        storage.setItem('ns.refusals', JSON.stringify({ 'chat1|me:a': {}, 'chat2|other:b': {} }));
        storage.setItem('ns.encrypted_chats', JSON.stringify({ 'other:chat9': 'group' }));
        storage.setItem('picker-recents:me:emoji', '[]');
        storage.setItem('picker-recents:other:emoji', '[]');
        storage.setItem('reaction-recents.v1:me', '[]');
        storage.setItem('mg.maps-auto.v1', '1');

        const touched = forgetAccountData('me', storage);

        expect(JSON.parse(storage.getItem('ns.trusted_peers')!)).toEqual({ 'other:b': 2 });
        expect(storage.getItem('ns.private_peers')).toBeNull();
        expect(JSON.parse(storage.getItem('ns.refusals')!)).toEqual({ 'chat2|other:b': {} });
        // Nothing of ours in it: left exactly as it was.
        expect(storage.getItem('ns.encrypted_chats')).toBe(JSON.stringify({ 'other:chat9': 'group' }));
        expect(storage.getItem('picker-recents:me:emoji')).toBeNull();
        expect(storage.getItem('reaction-recents.v1:me')).toBeNull();
        expect(storage.getItem('picker-recents:other:emoji')).toBe('[]');
        expect(storage.getItem('mg.maps-auto.v1')).toBe('1');
        expect(touched).not.toContain('ns.encrypted_chats');
    });

    it('does nothing for an empty account id, and ignores values that are not maps', () => {
        const storage = new MemoryStorage();
        storage.setItem('ns.trusted_peers', 'not json');
        storage.setItem('ns.refusals', '[1,2]');
        expect(forgetAccountData('', storage)).toEqual([]);
        expect(forgetAccountData('me', storage)).toEqual([]);
        expect(storage.getItem('ns.trusted_peers')).toBe('not json');
    });
});

describe('BrowserDataService', () => {
    it('clears the record and loads the page afresh', () => {
        localStorage.setItem('ns.spec_probe', '1');
        const navigate = jasmine.createSpy('navigate');
        TestBed.configureTestingModule({ providers: [{ provide: PAGE_NAVIGATE, useValue: navigate }] });

        TestBed.inject(BrowserDataService).forgetAndReload('/chats');

        expect(localStorage.getItem('ns.spec_probe')).toBeNull();
        expect(navigate).toHaveBeenCalledWith('/chats');
    });
});
