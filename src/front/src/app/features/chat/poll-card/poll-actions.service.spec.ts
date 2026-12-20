import { TestBed } from '@angular/core/testing';

import { PollControl } from '../../../core/polls/poll-tally';
import { ChatStoreService } from '../../../core/services/chat-store.service';
import { DirectoryService } from '../../../core/services/directory.service';
import { DecryptedMessage } from '../../../core/services/message.service';
import { PollStoreService } from '../../../core/services/poll-store.service';
import { SessionService } from '../../../core/services/session.service';
import { PollActionsService } from './poll-actions.service';

const POLL_ID = '64b000000000000000000100';
const ME = 'me';

function pollMessage(overrides: Partial<DecryptedMessage> = {}): DecryptedMessage {
    return {
        id: POLL_ID,
        chatId: 'chat',
        senderId: ME,
        createdAt: '2026-06-01T10:00:00Z',
        text: null,
        status: 'ok',
        isEdited: false,
        replyToId: null,
        forwardedFrom: null,
        attachments: [],
        senderVerified: true,
        reactions: [],
        isPinned: false,
        content: {
            kind: 'poll',
            poll: { question: 'Lunch?', options: ['a', 'b'], multiple: false, anonymous: false, closesAt: null },
        },
        ...overrides,
    };
}

describe('PollActionsService', () => {
    let service: PollActionsService;
    let controls: PollControl[];
    let store: { activeChat: () => unknown; canSend: () => boolean; closePoll: jasmine.Spy };

    beforeEach(() => {
        controls = [];
        store = {
            activeChat: () => ({ participants: [{ user_id: ME }, { user_id: 'other' }] }),
            canSend: () => true,
            closePoll: jasmine.createSpy('closePoll').and.resolveTo(undefined),
        };
        TestBed.configureTestingModule({
            providers: [
                { provide: ChatStoreService, useValue: store },
                { provide: PollStoreService, useValue: { controls: () => controls } },
                { provide: DirectoryService, useValue: { isMe: (id: string) => id === ME } },
                { provide: SessionService, useValue: { user: () => ({ id: ME }) } },
            ],
        });
        service = TestBed.inject(PollActionsService);
    });

    it('lets the author close an open poll', async () => {
        expect(service.canClose(pollMessage())).toBeTrue();
        await service.close(pollMessage());
        expect(store.closePoll).toHaveBeenCalledOnceWith(POLL_ID);
    });

    it('does not offer it to anyone else', async () => {
        const message = pollMessage({ senderId: 'other' });
        expect(service.canClose(message)).toBeFalse();
        await service.close(message);
        expect(store.closePoll).not.toHaveBeenCalled();
    });

    it('does not offer it once closed, while sending, or for a non-poll', () => {
        controls = [
            {
                id: '64b000000000000000000209',
                senderId: ME,
                createdAt: '2026-06-01T11:00:00Z',
                pollMessageId: POLL_ID,
                trusted: true,
                content: { kind: 'poll_close', close: { pollId: POLL_ID } },
            },
        ];
        expect(service.canClose(pollMessage())).toBeFalse();
        controls = [];
        expect(service.canClose(pollMessage({ id: 'local-1' }))).toBeFalse();
        expect(service.canClose(pollMessage({ content: { kind: 'text', text: 'hi' } as never }))).toBeFalse();
    });
});
