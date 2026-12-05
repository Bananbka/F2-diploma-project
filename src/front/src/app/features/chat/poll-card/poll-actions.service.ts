import { inject, Injectable } from '@angular/core';

import { tallyPoll } from '../../../core/polls/poll-tally';
import { ChatStoreService } from '../../../core/services/chat-store.service';
import { DirectoryService } from '../../../core/services/directory.service';
import { contentOf, DecryptedMessage } from '../../../core/services/message.service';
import { PollStoreService } from '../../../core/services/poll-store.service';
import { SessionService } from '../../../core/services/session.service';

/**
 * Poll actions offered from a message's context menu rather than from the card, so the card keeps a
 * constant height. Closing is the author's alone, and only while the poll is still open; for anyone
 * else the entry is absent, not shown inert.
 */
@Injectable({ providedIn: 'root' })
export class PollActionsService {
    private readonly store = inject(ChatStoreService);
    private readonly polls = inject(PollStoreService);
    private readonly directory = inject(DirectoryService);
    private readonly session = inject(SessionService);

    canClose(message: DecryptedMessage): boolean {
        if (message.id.startsWith('local-') || !this.directory.isMe(message.senderId) || !this.store.canSend()) {
            return false;
        }
        const content = contentOf(message);
        if (content.kind !== 'poll') {
            return false;
        }
        const participants = this.store.activeChat()?.participants ?? [];
        const tally = tallyPoll({
            pollId: message.id,
            authorId: message.senderId,
            poll: content.poll,
            controls: this.polls.controls(message.id),
            editedAt: message.isEdited ? message.editedAt : null,
            memberIds: participants.length > 0 ? new Set(participants.map((p) => p.user_id)) : null,
            now: new Date(),
            meId: this.session.user()?.id ?? null,
        });
        return !tally.closed;
    }

    async close(message: DecryptedMessage): Promise<void> {
        if (this.canClose(message)) {
            await this.store.closePoll(message.id);
        }
    }
}
