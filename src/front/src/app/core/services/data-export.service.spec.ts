import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { encryptAttachment } from '../crypto/attachment-crypto';
import { Chat } from '../models/chat.model';
import { ChatKeys, MessageAttachment } from '../models/crypto.model';
import { AttachmentBatchService } from './attachment-batch.service';
import { ChatApiService } from './chat-api.service';
import { ExportCancelledError } from './chat-export.service';
import { CryptoApiService } from './crypto-api.service';
import { dataExportFileName,DataExportProgress, DataExportService } from './data-export.service';
import { DecryptedMessage, MessageService } from './message.service';
import { PrivacyApiService, ServerExportDocument } from './privacy-api.service';
import { SessionService } from './session.service';

const ME = 'me';
const C1 = '11111111-1111-4111-8111-111111111111';
const C2 = '22222222-2222-4222-8222-222222222222';
const BAD = '33333333-3333-4333-8333-333333333333';
const CH = '44444444-4444-4444-8444-444444444444';

function message(id: string, over: Partial<DecryptedMessage> = {}): DecryptedMessage {
    return {
        id,
        chatId: C1,
        senderId: ME,
        createdAt: '2026-12-01T10:00:00Z',
        text: `text ${id}`,
        status: 'ok',
        isEdited: false,
        replyToId: null,
        forwardedFrom: null,
        attachments: [],
        senderVerified: true,
        reactions: [],
        isPinned: false,
        ...over,
    };
}

function chat(id: string, type: Chat['chat_type'] = 'group'): Chat {
    return { id, chat_type: type, title: `Chat ${id}`, participants: [] } as unknown as Chat;
}

const SERVER_DOC: ServerExportDocument = {
    exported_at: '2026-12-20T00:00:00Z',
    format_version: 1,
    account: { id: ME, username: 'iryna_k' },
    privacy_settings: {},
    appearance: null,
    contacts: [],
    folders: [],
    blocked: [],
    devices: [],
    memberships: [],
    sign_in_history: [],
};

/** Reads stored entries back out of the archive. */
async function unzip(blob: Blob): Promise<Map<string, Uint8Array>> {
    const buffer = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(buffer.buffer);
    const end = buffer.length - 22;
    const count = view.getUint16(end + 10, true);
    let position = view.getUint32(end + 16, true);
    const out = new Map<string, Uint8Array>();
    for (let i = 0; i < count; i++) {
        const size = view.getUint32(position + 24, true);
        const nameLength = view.getUint16(position + 28, true);
        const local = view.getUint32(position + 42, true);
        const name = new TextDecoder().decode(buffer.subarray(position + 46, position + 46 + nameLength));
        const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        out.set(name, buffer.slice(start, start + size));
        position += 46 + nameLength;
    }
    return out;
}

const json = (bytes: Uint8Array | undefined) => JSON.parse(new TextDecoder().decode(bytes!));

describe('DataExportService', () => {
    let service: DataExportService;
    let privacyApi: jasmine.SpyObj<PrivacyApiService>;
    let chatApi: jasmine.SpyObj<ChatApiService>;
    let cryptoApi: jasmine.SpyObj<CryptoApiService>;
    let messages: jasmine.SpyObj<MessageService>;
    let attachments: jasmine.SpyObj<AttachmentBatchService>;

    /** `pages[chatId]` is the history of that chat, oldest first; `loadMessages` pages through it like the server. */
    function serve(history: Record<string, DecryptedMessage[]>): void {
        messages.loadMessages.and.callFake(async (chatId, limit = 50, before) => {
            const all = history[chatId] ?? [];
            const eligible = before ? all.filter((m) => m.id < before) : all;
            const page = eligible.slice(-limit);
            return { raw: page.map((m) => ({ _id: m.id }) as never), messages: page };
        });
    }

    beforeEach(() => {
        privacyApi = jasmine.createSpyObj<PrivacyApiService>('PrivacyApiService', ['requestExport']);
        privacyApi.requestExport.and.returnValue(of(SERVER_DOC));
        chatApi = jasmine.createSpyObj<ChatApiService>('ChatApiService', ['getChats']);
        cryptoApi = jasmine.createSpyObj<CryptoApiService>('CryptoApiService', ['getChatKeys']);
        cryptoApi.getChatKeys.and.returnValue(of({} as ChatKeys));
        messages = jasmine.createSpyObj<MessageService>('MessageService', ['loadMessages']);
        attachments = jasmine.createSpyObj<AttachmentBatchService>('AttachmentBatchService', ['fetch']);

        TestBed.configureTestingModule({
            providers: [
                { provide: PrivacyApiService, useValue: privacyApi },
                { provide: ChatApiService, useValue: chatApi },
                { provide: CryptoApiService, useValue: cryptoApi },
                { provide: MessageService, useValue: messages },
                { provide: AttachmentBatchService, useValue: attachments },
                { provide: SessionService, useValue: { user: signal({ id: ME }) } },
            ],
        });
        service = TestBed.inject(DataExportService);
    });

    it('builds an archive with account.json and one file per chat, own messages only', async () => {
        chatApi.getChats.and.returnValue(of([chat(C1), chat(C2)]));
        serve({
            [C1]: [message('000000000000000000000001'), message('000000000000000000000002', { senderId: 'them' })],
            [C2]: [message('000000000000000000000003')],
        });

        const result = await service.run('pw');
        const files = await unzip(result.blob);

        expect(privacyApi.requestExport).toHaveBeenCalledWith('pw');
        expect([...files.keys()].sort()).toEqual(['account.json', `chats/${C1}.json`, `chats/${C2}.json`]);
        expect(json(files.get('account.json')).account.username).toBe('iryna_k');
        const first = json(files.get(`chats/${C1}.json`));
        expect(first.messages.map((m: { id: string }) => m.id)).toEqual(['000000000000000000000001']);
        expect(first.messages[0].text).toBe('text 000000000000000000000001');
        expect(result).toEqual(
            jasmine.objectContaining({ chatCount: 2, messageCount: 2, unreadableCount: 0, fileName: dataExportFileName(new Date()) })
        );
    });

    it('lists a message it could not decrypt, with its status and no content, and counts it', async () => {
        chatApi.getChats.and.returnValue(of([chat(C1)]));
        serve({ [C1]: [message('000000000000000000000001', { status: 'no_key', text: null })] });

        const result = await service.run('pw');
        const entry = json((await unzip(result.blob)).get(`chats/${C1}.json`)).messages[0];

        expect(entry.status).toBe('no_key');
        expect(entry.kind).toBe('unreadable');
        expect(entry.text).toBeNull();
        expect(entry.note).toContain('could not be opened');
        expect(result.unreadableCount).toBe(1);
    });

    it('reads a long history across pages', async () => {
        chatApi.getChats.and.returnValue(of([chat(C1)]));
        const history = Array.from({ length: 120 }, (_, i) => message(String(i + 1).padStart(24, '0')));
        serve({ [C1]: history });

        const result = await service.run('pw');

        expect(result.messageCount).toBe(120);
        expect(messages.loadMessages.calls.count()).toBe(3);
    });

    it('fetches and decrypts its own attachments and stores them in the archive', async () => {
        const plain = new TextEncoder().encode('photo bytes');
        const { blob, key } = await encryptAttachment(plain);
        const file: MessageAttachment = {
            url: 'http://x/obj/abc.jpg',
            name: 'holiday/../pic.jpg',
            size: plain.length,
            content_type: 'image/jpeg',
            decryptionKey: key,
        };
        chatApi.getChats.and.returnValue(of([chat(C1)]));
        serve({ [C1]: [message('000000000000000000000001', { attachments: [file] })] });
        attachments.fetch.and.resolveTo(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength) as ArrayBuffer);

        const result = await service.run('pw');
        const files = await unzip(result.blob);

        expect(attachments.fetch).toHaveBeenCalledWith(C1, file.url);
        const path = [...files.keys()].find((name) => name.startsWith('attachments/'))!;
        expect(path).toBe(`attachments/${C1}/000000000000000000000001-1-holiday_.._pic.jpg`);
        expect(new TextDecoder().decode(files.get(path))).toBe('photo bytes');
        const entry = json(files.get(`chats/${C1}.json`)).messages[0];
        expect(entry.attachments[0].file).toBe(path);
        expect(result.attachmentCount).toBe(1);
        expect(result.attachmentFailures).toBe(0);
    });

    it('marks an attachment it could not fetch instead of dropping the message or failing the export', async () => {
        const file: MessageAttachment = {
            url: 'http://x/obj/gone.bin',
            name: 'gone.bin',
            size: 1,
            content_type: 'application/octet-stream',
            decryptionKey: new Uint8Array(32),
        };
        chatApi.getChats.and.returnValue(of([chat(C1)]));
        serve({ [C1]: [message('000000000000000000000001', { attachments: [file] })] });
        attachments.fetch.and.rejectWith(new Error('gone'));

        const result = await service.run('pw');
        const files = await unzip(result.blob);
        const entry = json(files.get(`chats/${C1}.json`)).messages[0];

        expect(entry.attachments[0].file).toBeNull();
        expect(entry.attachments[0].note).toContain('could not be fetched');
        expect(result.attachmentFailures).toBe(1);
        expect([...files.keys()].some((name) => name.startsWith('attachments/'))).toBeFalse();
    });

    it('says why an attachment without a key is not included', async () => {
        const file: MessageAttachment = { url: 'u', name: 'a.png', size: 3, content_type: 'image/png' };
        chatApi.getChats.and.returnValue(of([chat(C1)]));
        serve({ [C1]: [message('000000000000000000000001', { attachments: [file] })] });

        const result = await service.run('pw');
        const entry = json((await unzip(result.blob)).get(`chats/${C1}.json`)).messages[0];

        expect(attachments.fetch).not.toHaveBeenCalled();
        expect(entry.attachments[0].note).toContain('No key');
    });

    it('marks a chat it could not read, and carries on with the others', async () => {
        chatApi.getChats.and.returnValue(of([chat(BAD), chat(C1)]));
        messages.loadMessages.and.callFake(async (chatId) => {
            if (chatId === BAD) {
                throw new Error('boom');
            }
            const m = message('000000000000000000000001');
            return { raw: [{ _id: m.id } as never], messages: [m] };
        });

        const result = await service.run('pw');
        const files = await unzip(result.blob);

        expect(json(files.get(`chats/${BAD}.json`)).error).toContain('could not be read');
        expect(json(files.get(`chats/${C1}.json`)).messages.length).toBe(1);
        expect(result.chatFailures).toBe(1);
    });

    it('marks a chat with a malformed id as unreadable under a neutral name, and carries on', async () => {
        chatApi.getChats.and.returnValue(of([chat('../../evil'), chat(C1)]));
        serve({ [C1]: [message('000000000000000000000001')], '../../evil': [message('000000000000000000000002')] });

        const result = await service.run('pw');
        const files = await unzip(result.blob);

        expect([...files.keys()].sort()).toEqual(['account.json', `chats/${C1}.json`, 'chats/unreadable-1.json']);
        expect(json(files.get('chats/unreadable-1.json')).error).toContain('could not be read');
        expect(result.chatFailures).toBe(1);
        expect(messages.loadMessages).toHaveBeenCalledTimes(1);
    });

    it('does not put a malformed message id into an attachment path', async () => {
        const file: MessageAttachment = { url: 'u', name: 'a.png', size: 3, content_type: 'image/png', decryptionKey: new Uint8Array(32) };
        chatApi.getChats.and.returnValue(of([chat(C1)]));
        serve({ [C1]: [message('../x', { attachments: [file] })] });

        const result = await service.run('pw');
        const files = await unzip(result.blob);

        expect(attachments.fetch).not.toHaveBeenCalled();
        expect(result.attachmentFailures).toBe(1);
        expect([...files.keys()].some((name) => name.startsWith('attachments/'))).toBeFalse();
    });

    it('reads a chat without encryption settings as plain history, but a failing key fetch fails that chat', async () => {
        chatApi.getChats.and.returnValue(of([chat(C1, 'private')]));
        serve({ [C1]: [message('000000000000000000000001', { status: 'legacy', text: null })] });
        cryptoApi.getChatKeys.and.returnValue(
            throwError(() => new HttpErrorResponse({ status: 404, error: { error_code: 'CRYPTO_NOT_ENABLED' } }))
        );

        const plain = await service.run('pw');
        expect(plain.chatFailures).toBe(0);
        expect(messages.loadMessages.calls.mostRecent().args[3]).toBeNull();

        cryptoApi.getChatKeys.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
        const failed = await service.run('pw');
        expect(failed.chatFailures).toBe(1);
    });

    it('does not ask for keys on a channel, whose posts are signed rather than sealed', async () => {
        chatApi.getChats.and.returnValue(of([chat(CH, 'channel')]));
        serve({ [CH]: [message('000000000000000000000001', { status: 'plaintext' })] });

        await service.run('pw');

        expect(cryptoApi.getChatKeys).not.toHaveBeenCalled();
    });

    it('reports its stages in order', async () => {
        chatApi.getChats.and.returnValue(of([chat(C1)]));
        serve({ [C1]: [message('000000000000000000000001')] });
        const seen: DataExportProgress['stage'][] = [];

        await service.run('pw', (p) => {
            if (seen[seen.length - 1] !== p.stage) {
                seen.push(p.stage);
            }
        });

        expect(seen).toEqual(['server', 'messages', 'attachments', 'packing']);
    });

    it('stops when cancelled, before and during the work, and never builds an archive', async () => {
        chatApi.getChats.and.returnValue(of([chat(C1), chat(C2)]));
        const controller = new AbortController();
        messages.loadMessages.and.callFake(async () => {
            controller.abort();
            return { raw: [], messages: [] };
        });

        await expectAsync(service.run('pw', undefined, controller.signal)).toBeRejectedWithError(ExportCancelledError);
        expect(messages.loadMessages).toHaveBeenCalledTimes(1);

        const early = new AbortController();
        early.abort();
        privacyApi.requestExport.calls.reset();
        await expectAsync(service.run('pw', undefined, early.signal)).toBeRejectedWithError(ExportCancelledError);
    });

    it('names the file after the date', () => {
        expect(dataExportFileName(new Date(2026, 11, 5))).toBe('messgags-data-2026-12-05.zip');
    });
});
