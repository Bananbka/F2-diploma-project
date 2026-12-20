import { inject, Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { safeFileName } from '../../shared/utils/safe-file-name';
import { decryptAttachment } from '../crypto/attachment-crypto';
import { isReadable } from '../export/chat-export';
import { ZipWriter } from '../export/zip-writer';
import { Chat } from '../models/chat.model';
import { ChatKeys, MessageAttachment } from '../models/crypto.model';
import { AttachmentBatchService } from './attachment-batch.service';
import { ChatApiService } from './chat-api.service';
import { ExportCancelledError } from './chat-export.service';
import { CryptoApiService } from './crypto-api.service';
import { isCryptoNotEnabled } from './crypto-errors';
import { contentOf, DecryptedMessage, MessageService } from './message.service';
import { PrivacyApiService } from './privacy-api.service';
import { SessionService } from './session.service';

const PAGE_SIZE = 50;

// Ids come from the server and end up in archive paths, so they are checked before they are used.
const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MESSAGE_ID = /^[0-9a-f]{24}$/i;
const INDEX = /^\d{1,6}$/;

export type DataExportStage = 'server' | 'messages' | 'attachments' | 'packing';

export interface DataExportProgress {
    stage: DataExportStage;
    /** Chats read so far (`messages`) or files fetched so far (`attachments`). */
    done: number;
    total: number | null;
}

export interface DataExportResult {
    blob: Blob;
    fileName: string;
    chatCount: number;
    messageCount: number;
    /** Own messages whose content could not be opened; they are in the file with their status. */
    unreadableCount: number;
    attachmentCount: number;
    /** Attachments that could not be fetched or decrypted; each is marked in its message. */
    attachmentFailures: number;
    /** Chats whose history could not be read at all; each file says so. */
    chatFailures: number;
}

interface PendingAttachment {
    chatId: string;
    messageId: string;
    index: number;
    file: MessageAttachment;
    /** Where the attachment is described in the chat file, patched once its bytes are in the archive. */
    target: ExportedAttachment;
}

interface ExportedAttachment {
    name: string;
    type: string;
    size: number;
    kind: string | null;
    /** Path inside the archive, or null when the bytes are not in it. */
    file: string | null;
    /** Why the bytes are not in the archive, when they are not. */
    note: string | null;
}

/**
 * Builds the "download my data" archive, entirely on this device.
 *
 * The server contributes one JSON document (`POST /profile/export`: profile, settings, contacts,
 * folders, devices, memberships, sign-in history). Everything else is read through the services the
 * conversation already uses and decrypted here: the user's own messages in every chat, and their
 * own attachments. Nothing is sent to the server beyond that one request, so the server never sees
 * the plaintext that ends up in the file. The result is a stored-only ZIP built by `ZipWriter`.
 *
 * Only the user's own messages are exported. What others wrote is theirs, and the right of access
 * covers the data about the requester. Messages that cannot be opened are listed with the status
 * saying why, never dropped, so the file does not claim a completeness it does not have.
 */
@Injectable({ providedIn: 'root' })
export class DataExportService {
    private readonly privacyApi = inject(PrivacyApiService);
    private readonly chatApi = inject(ChatApiService);
    private readonly cryptoApi = inject(CryptoApiService);
    private readonly messages = inject(MessageService);
    private readonly attachments = inject(AttachmentBatchService);
    private readonly session = inject(SessionService);

    async run(
        password: string,
        onProgress: (progress: DataExportProgress) => void = () => undefined,
        signal?: AbortSignal
    ): Promise<DataExportResult> {
        const me = this.session.user();
        if (!me) {
            throw new Error('not signed in');
        }
        const check = () => {
            if (signal?.aborted) {
                throw new ExportCancelledError();
            }
        };

        onProgress({ stage: 'server', done: 0, total: null });
        const account = await firstValueFrom(this.privacyApi.requestExport(password));
        check();

        const chats = await firstValueFrom(this.chatApi.getChats());
        check();

        const zip = new ZipWriter();
        const exportedAt = new Date();
        const pending: PendingAttachment[] = [];
        const chatFiles: { path: string; document: Record<string, unknown> }[] = [];
        let messageCount = 0;
        let unreadableCount = 0;
        let chatFailures = 0;

        for (let index = 0; index < chats.length; index++) {
            check();
            onProgress({ stage: 'messages', done: index, total: chats.length });
            const chat = chats[index];
            const base = { id: chat.id, type: chat.chat_type, title: chat.title };

            try {
                if (!CHAT_ID.test(String(chat.id))) {
                    throw new Error('invalid chat id');
                }
                const own = await this.readOwnMessages(chat, me.id, check);
                const exported = own.map((message) => this.describe(message, chat.id, pending));
                messageCount += exported.length;
                unreadableCount += own.filter((message) => !isReadable(message.status)).length;
                chatFiles.push({
                    path: `chats/${chat.id}.json`,
                    document: {
                        chat: base,
                        message_count: exported.length,
                        unreadable_count: own.filter((message) => !isReadable(message.status)).length,
                        messages: exported,
                    },
                });
            } catch (error) {
                if (error instanceof ExportCancelledError) {
                    throw error;
                }
                chatFailures += 1;
                chatFiles.push({
                    path: CHAT_ID.test(String(chat.id)) ? `chats/${chat.id}.json` : `chats/unreadable-${index + 1}.json`,
                    document: {
                        chat: base,
                        error: 'This chat could not be read, so none of your messages in it are in this file.',
                        messages: [],
                    },
                });
            }
        }
        onProgress({ stage: 'messages', done: chats.length, total: chats.length });

        let fetched = 0;
        let attachmentFailures = 0;
        for (const item of pending) {
            check();
            onProgress({ stage: 'attachments', done: fetched, total: pending.length });
            try {
                if (!CHAT_ID.test(item.chatId) || !MESSAGE_ID.test(item.messageId) || !INDEX.test(String(item.index + 1))) {
                    throw new Error('invalid id in attachment path');
                }
                const ciphertext = await this.attachments.fetch(item.chatId, item.file.url);
                const plain = await decryptAttachment(new Uint8Array(ciphertext), item.file.decryptionKey!);
                const path = `attachments/${item.chatId}/${item.messageId}-${item.index + 1}-${safeFileName(item.file.name)}`;
                zip.add(path, plain, exportedAt);
                item.target.file = path;
            } catch {
                attachmentFailures += 1;
                item.target.note = 'This attachment could not be fetched or decrypted, so it is not in the archive.';
            }
            fetched += 1;
        }
        onProgress({ stage: 'attachments', done: pending.length, total: pending.length });

        check();
        onProgress({ stage: 'packing', done: 0, total: null });
        zip.add(
            'account.json',
            JSON.stringify(
                {
                    ...account,
                    note: 'Prepared on your device. Messages and attachments are in the chats and attachments folders.',
                },
                null,
                2
            ),
            exportedAt
        );
        for (const file of chatFiles) {
            zip.add(file.path, JSON.stringify(file.document, null, 2), exportedAt);
        }

        return {
            blob: zip.finish(),
            fileName: dataExportFileName(exportedAt),
            chatCount: chats.length,
            messageCount,
            unreadableCount,
            attachmentCount: pending.length - attachmentFailures,
            attachmentFailures,
            chatFailures,
        };
    }

    /** Hand the archive to the browser through a short-lived object URL (the CSP allows `blob:`). */
    save(blob: Blob, fileName: string): void {
        const url = URL.createObjectURL(blob);
        try {
            const link = document.createElement('a');
            link.href = url;
            link.download = fileName;
            link.rel = 'noopener';
            document.body.appendChild(link);
            link.click();
            link.remove();
        } finally {
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
    }

    /** Pages through one chat's whole history and keeps only what `meId` wrote. */
    private async readOwnMessages(chat: Chat, meId: string, check: () => void): Promise<DecryptedMessage[]> {
        const keys = chat.chat_type === 'channel' ? null : await this.tryKeys(chat.id);
        const pages: DecryptedMessage[][] = [];
        let before: string | undefined;
        for (;;) {
            check();
            const { raw, messages } = await this.messages.loadMessages(chat.id, PAGE_SIZE, before, keys);
            if (raw.length === 0) {
                break;
            }
            pages.push(messages.filter((message) => message.senderId === meId && !message.isControl));
            before = messages[0]?.id ?? raw[raw.length - 1]?._id;
            if (raw.length < PAGE_SIZE || !before) {
                break;
            }
        }
        return pages.reverse().flat();
    }

    private async tryKeys(chatId: string): Promise<ChatKeys | null> {
        try {
            return await firstValueFrom(this.cryptoApi.getChatKeys(chatId));
        } catch (error) {
            if (isCryptoNotEnabled(error)) {
                return null;
            }
            throw error;
        }
    }

    /** One message as it appears in the chat file; its attachments are queued for fetching. */
    private describe(message: DecryptedMessage, chatId: string, pending: PendingAttachment[]): Record<string, unknown> {
        const readable = isReadable(message.status);
        const content = contentOf(message);
        const entry: Record<string, unknown> = {
            id: message.id,
            sent_at: message.createdAt,
            status: message.status,
            sender_verified: message.senderVerified,
            kind: readable ? content.kind : 'unreadable',
            text: null,
            reply_to: message.replyToId,
            forwarded_from: message.forwardedFrom,
            edited: message.isEdited,
            edited_at: message.editedAt ?? null,
        };
        if (!readable) {
            // The status says why; nothing is guessed at.
            entry['note'] = 'This message could not be opened on this device, so its content is not in the file.';
            return entry;
        }

        switch (content.kind) {
            case 'poll':
                entry['poll'] = content.poll;
                break;
            case 'location':
                entry['location'] = content.location;
                break;
            case 'unsupported':
                entry['unsupported_reason'] = content.reason;
                break;
            default:
                entry['text'] = message.text;
        }

        const described: ExportedAttachment[] = message.attachments.map((file) => ({
            name: String(file.name ?? ''),
            type: String(file.content_type ?? ''),
            size: Number.isFinite(file.size) ? file.size : 0,
            kind: file.kind ?? null,
            file: null,
            note: null,
        }));
        message.attachments.forEach((file, index) => {
            if (file.decryptionKey) {
                pending.push({ chatId, messageId: message.id, index, file, target: described[index] });
            } else {
                described[index].note =
                    file.kind === 'sticker'
                        ? 'Stickers are shared by reference, so the image is not in the archive.'
                        : 'No key for this attachment, so it is not in the archive.';
            }
        });
        entry['attachments'] = described;
        return entry;
    }
}

export function dataExportFileName(when: Date): string {
    const two = (n: number) => String(n).padStart(2, '0');
    return `messgags-data-${when.getFullYear()}-${two(when.getMonth() + 1)}-${two(when.getDate())}.zip`;
}
