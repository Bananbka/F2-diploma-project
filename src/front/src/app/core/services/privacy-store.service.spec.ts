import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { UserProfile } from '../models/chat.model';
import { BlockApiService } from './block-api.service';
import { PrivacyApiService, PrivacySettings } from './privacy-api.service';
import { PrivacyStoreService } from './privacy-store.service';
import { SessionService } from './session.service';

const DEFAULTS: PrivacySettings = {
    show_online: true,
    show_typing: true,
    send_read_receipts: true,
    find_by_phone: false,
};

describe('PrivacyStoreService', () => {
    let store: PrivacyStoreService;
    let api: jasmine.SpyObj<PrivacyApiService>;
    let blocks: jasmine.SpyObj<BlockApiService>;
    let user: ReturnType<typeof signal<Partial<UserProfile> | null>>;

    beforeEach(() => {
        api = jasmine.createSpyObj<PrivacyApiService>('PrivacyApiService', ['getPrivacy', 'patchPrivacy']);
        api.getPrivacy.and.returnValue(of({ ...DEFAULTS }));
        api.patchPrivacy.and.callFake((patch) => of({ ...DEFAULTS, ...patch }));
        blocks = jasmine.createSpyObj<BlockApiService>('BlockApiService', ['list', 'block', 'unblock']);
        blocks.list.and.returnValue(of([{ id: 'b1', full_name: 'B One', username: 'b_one', avatar_url: null }]));
        blocks.block.and.returnValue(of(null));
        blocks.unblock.and.returnValue(of(null));
        user = signal<Partial<UserProfile> | null>({ id: 'me' });

        TestBed.configureTestingModule({
            providers: [
                { provide: PrivacyApiService, useValue: api },
                { provide: BlockApiService, useValue: blocks },
                { provide: SessionService, useValue: { user } },
            ],
        });
        store = TestBed.inject(PrivacyStoreService);
    });

    it('loads the switches and the block list once per account', async () => {
        await store.load();
        await store.load();

        expect(store.settings()).toEqual(DEFAULTS);
        expect(store.blockedIds().has('b1')).toBeTrue();
        expect(api.getPrivacy).toHaveBeenCalledTimes(1);

        user.set({ id: 'someone-else' });
        await store.load();
        expect(api.getPrivacy).toHaveBeenCalledTimes(2);
    });

    it('records a failed load instead of pretending the defaults are saved', async () => {
        api.getPrivacy.and.returnValue(throwError(() => new Error('down')));
        await store.load();

        expect(store.loadFailed()).toBeTrue();
        expect(store.settings()).toBeNull();
    });

    it('sends only the one changed switch', async () => {
        await store.load();
        expect(await store.setSwitch('send_read_receipts', false)).toBeTrue();

        expect(api.patchPrivacy).toHaveBeenCalledWith({ send_read_receipts: false });
        expect(store.settings()!.send_read_receipts).toBeFalse();
    });

    it('restores the previous value when the server refuses a change', async () => {
        await store.load();
        api.patchPrivacy.and.returnValue(throwError(() => new Error('refused')));

        expect(await store.setSwitch('find_by_phone', true)).toBeFalse();
        expect(store.settings()!.find_by_phone).toBeFalse();
    });

    it('will not change a switch before the settings are known', async () => {
        expect(await store.setSwitch('show_online', false)).toBeFalse();
        expect(api.patchPrivacy).not.toHaveBeenCalled();
    });

    it('blocks and unblocks, and does not list the same person twice', async () => {
        await store.load();
        const person = { id: 'p2', full_name: 'P Two', username: 'p_two', avatar_url: null };

        expect(await store.block(person)).toBeTrue();
        expect(await store.block(person)).toBeTrue();
        expect(store.blocked().filter((u) => u.id === 'p2').length).toBe(1);

        expect(await store.unblock('p2')).toBeTrue();
        expect(store.blockedIds().has('p2')).toBeFalse();
    });

    it('leaves the list alone when the server refuses to block', async () => {
        await store.load();
        blocks.block.and.returnValue(throwError(() => new Error('no')));

        expect(await store.block({ id: 'p3', full_name: 'P', username: 'p' })).toBeFalse();
        expect(store.blockedIds().has('p3')).toBeFalse();
    });

    it('reads only the block list when that is all a screen needs, and forgets everything on clear', async () => {
        await store.loadBlocked();
        expect(api.getPrivacy).not.toHaveBeenCalled();
        expect(store.blockedLoaded()).toBeTrue();

        store.clear();
        expect(store.blocked()).toEqual([]);
        expect(store.settings()).toBeNull();
        expect(store.blockedLoaded()).toBeFalse();
    });
});
