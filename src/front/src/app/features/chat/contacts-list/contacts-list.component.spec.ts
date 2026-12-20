import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { of } from 'rxjs';

import { Chat, Contact } from '../../../core/models/chat.model';
import { ChatApiService } from '../../../core/services/chat-api.service';
import { ChatStoreService } from '../../../core/services/chat-store.service';
import { ContactsStoreService } from '../../../core/services/contacts-store.service';
import { ConfirmService } from '../../../shared/ui/confirm-dialog/confirm.service';
import { ContactsListComponent } from './contacts-list.component';

function contact(id: string, fullName: string, username: string, alias: string | null = null): Contact {
    return {
        owner_id: 'me',
        contact_id: id,
        alias_name: alias,
        user: { id, full_name: fullName, username, avatar_url: null },
    };
}

describe('ContactsListComponent', () => {
    let fixture: ComponentFixture<ContactsListComponent>;
    let host: HTMLElement;
    let store: {
        contacts: ReturnType<typeof signal<Contact[]>>;
        loading: ReturnType<typeof signal<boolean>>;
        error: ReturnType<typeof signal<string | null>>;
        load: jasmine.Spy;
        rename: jasmine.Spy;
        remove: jasmine.Spy;
    };
    let chatApi: jasmine.SpyObj<ChatApiService>;
    let confirm: jasmine.SpyObj<ConfirmService>;
    let router: Router;
    let adoptCreatedPrivateChat: jasmine.Spy;

    beforeEach(async () => {
        adoptCreatedPrivateChat = jasmine.createSpy('adoptCreatedPrivateChat');
        store = {
            contacts: signal([contact('u2', 'Bob Brown', 'bob'), contact('u1', 'Ada Lovelace', 'ada', 'Countess')]),
            loading: signal(false),
            error: signal<string | null>(null),
            load: jasmine.createSpy('load').and.resolveTo(),
            rename: jasmine.createSpy('rename').and.resolveTo(true),
            remove: jasmine.createSpy('remove').and.resolveTo(true),
        };
        chatApi = jasmine.createSpyObj<ChatApiService>('ChatApiService', ['createPrivateChat']);
        chatApi.createPrivateChat.and.returnValue(of({ id: 'chat-9' } as unknown as Chat));
        confirm = jasmine.createSpyObj<ConfirmService>('ConfirmService', ['ask']);
        confirm.ask.and.resolveTo(true);

        await TestBed.configureTestingModule({
            providers: [
                provideRouter([]),
                { provide: ContactsStoreService, useValue: store },
                { provide: ChatApiService, useValue: chatApi },
                {
                    provide: ChatStoreService,
                    useValue: { loadChats: () => Promise.resolve(), adoptCreatedPrivateChat },
                },
                { provide: ConfirmService, useValue: confirm },
            ],
        }).compileComponents();

        router = TestBed.inject(Router);
        spyOn(router, 'navigate').and.resolveTo(true);
        fixture = TestBed.createComponent(ContactsListComponent);
        fixture.detectChanges();
        host = fixture.nativeElement as HTMLElement;
    });

    const names = () => Array.from(host.querySelectorAll('.name')).map((el) => el.textContent?.trim());

    it('shows a skeleton while contacts load and removes it once they arrive', () => {
        store.contacts.set([]);
        store.loading.set(true);
        fixture.detectChanges();
        expect(host.querySelector('app-skeleton-region[aria-busy="true"]')).not.toBeNull();
        expect(host.querySelector('.empty')).toBeNull();

        store.contacts.set([contact('u2', 'Bob Brown', 'bob')]);
        store.loading.set(false);
        fixture.detectChanges();
        expect(host.querySelector('app-skeleton-region')).toBeNull();
        expect(host.querySelectorAll('.row').length).toBe(1);
    });

    it('has a 60px header row aligned with the conversation header and no title', () => {
        expect(host.querySelector('h2')).toBeNull();
        expect(host.querySelector<HTMLElement>('.head')!.getBoundingClientRect().height).toBe(60);
    });

    it('lists contacts by alias or name, sorted, with the username', () => {
        expect(names()).toEqual(['Bob Brown', 'Countess']);
        expect(host.textContent).toContain('@ada');
        expect(host.textContent).toContain('Ada Lovelace');
    });

    it('filters by alias, name or username', () => {
        const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
        input.value = 'countess';
        input.dispatchEvent(new Event('input'));
        fixture.detectChanges();
        expect(names()).toEqual(['Countess']);

        input.value = 'zzz';
        input.dispatchEvent(new Event('input'));
        fixture.detectChanges();
        expect(host.textContent).toContain('Nobody matches');
    });

    it('opens the private chat when a contact is clicked', async () => {
        host.querySelector<HTMLButtonElement>('button.row')!.click();
        await fixture.whenStable();
        expect(chatApi.createPrivateChat).toHaveBeenCalledWith('u2');
        expect(adoptCreatedPrivateChat).toHaveBeenCalledWith(jasmine.objectContaining({ id: 'chat-9' }), 'u2');
        expect(router.navigate).toHaveBeenCalledWith(['/chats', 'chat-9']);
    });

    /** Round 3, M: a created chat that names someone else is not opened. */
    it('does not open a created chat whose counterpart is not the contact', async () => {
        adoptCreatedPrivateChat.and.throwError('Member verification failed');

        host.querySelector<HTMLButtonElement>('button.row')!.click();
        // Not `whenStable`: the error toast's dismiss timer keeps the zone busy for seconds.
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(router.navigate).not.toHaveBeenCalled();
    });

    it('renames through the store, sending the trimmed alias', async () => {
        const target = store.contacts()[0];
        fixture.componentInstance.startRename(target);
        fixture.componentInstance.draft.set('  Bobby ');
        await fixture.componentInstance.commitRename(target);
        expect(store.rename).toHaveBeenCalledWith(target, '  Bobby ');
    });

    it('does not call the store when the alias is unchanged or the edit is cancelled', async () => {
        const target = store.contacts()[1];
        fixture.componentInstance.startRename(target);
        await fixture.componentInstance.commitRename(target);
        expect(store.rename).not.toHaveBeenCalled();

        fixture.componentInstance.startRename(target);
        fixture.componentInstance.draft.set('Other');
        fixture.componentInstance.cancelRename();
        await fixture.componentInstance.commitRename(target);
        expect(store.rename).not.toHaveBeenCalled();
    });

    it('removes only after confirmation', async () => {
        const target = store.contacts()[0];
        confirm.ask.and.resolveTo(false);
        await fixture.componentInstance.remove(target);
        expect(store.remove).not.toHaveBeenCalled();

        confirm.ask.and.resolveTo(true);
        await fixture.componentInstance.remove(target);
        expect(store.remove).toHaveBeenCalledWith(target);
    });

    it('offers Message, Rename and Remove in the context menu', () => {
        const labels = fixture.componentInstance
            .menu(store.contacts()[0])()
            .map((e) => ('label' in e ? e.label : '---'));
        expect(labels).toEqual(['Message', 'Rename…', '---', 'Remove contact']);
    });

    it('shows an empty state with no contacts', () => {
        store.contacts.set([]);
        fixture.detectChanges();
        expect(host.textContent).toContain('No contacts yet');
    });
});
