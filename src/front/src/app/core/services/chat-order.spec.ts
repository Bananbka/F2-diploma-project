import { Chat } from '../models/chat.model';
import { comparePinned, mergeVisibleOrder, moveWithin, pinnedIdsInOrder, reorderForDrop } from './chat-order';

function pin(id: string, position: number | null, extra: Partial<Chat> = {}): Chat {
    return {
        id,
        chat_type: 'group',
        title: id,
        avatar_url: null,
        unread_count: 0,
        last_message: null,
        created_at: '',
        updated_at: null,
        participants: [],
        muted_until: null,
        is_muted: false,
        is_pinned: position !== null,
        pin_position: position,
        ...extra,
    };
}

describe('chat order', () => {
    it('sorts pinned chats by position, tolerating gaps', () => {
        const chats = [pin('c', 7), pin('a', 0), pin('x', null), pin('b', 3)];

        expect(pinnedIdsInOrder(chats)).toEqual(['a', 'b', 'c']);
    });

    it('falls back to the pin time, oldest first, when a server sends no position', () => {
        const older = pin('old', null, { is_pinned: true, pinned_at: '2026-01-01T00:00:00Z', pin_position: undefined });
        const newer = pin('new', null, { is_pinned: true, pinned_at: '2026-02-01T00:00:00Z', pin_position: undefined });

        expect([newer, older].sort(comparePinned).map((c) => c.id)).toEqual(['old', 'new']);
    });

    it('drops a row into a gap, adjusting for its own removal', () => {
        const ids = ['a', 'b', 'c', 'd'];

        expect(reorderForDrop(ids, 'a', 3)).toEqual(['b', 'c', 'a', 'd']);
        expect(reorderForDrop(ids, 'd', 0)).toEqual(['d', 'a', 'b', 'c']);
        expect(reorderForDrop(ids, 'b', 1)).toEqual(ids);
        expect(reorderForDrop(ids, 'b', 2)).toEqual(ids);
        expect(reorderForDrop(ids, 'a', 4)).toEqual(['b', 'c', 'd', 'a']);
    });

    it('moves one step or to the top, and not past the ends', () => {
        const ids = ['a', 'b', 'c'];

        expect(moveWithin(ids, 'b', 'up')).toEqual(['b', 'a', 'c']);
        expect(moveWithin(ids, 'b', 'down')).toEqual(['a', 'c', 'b']);
        expect(moveWithin(ids, 'c', 'top')).toEqual(['c', 'a', 'b']);
        expect(moveWithin(ids, 'a', 'up')).toEqual(ids);
        expect(moveWithin(ids, 'c', 'down')).toEqual(ids);
    });

    it('splices a reordered subset back into the slots it held', () => {
        expect(mergeVisibleOrder(['a', 'b', 'c', 'd'], ['c', 'a'])).toEqual(['c', 'b', 'a', 'd']);
        expect(mergeVisibleOrder(['a', 'b'], ['x'])).toBeNull();
        expect(mergeVisibleOrder(['a', 'b'], ['a', 'a'])).toBeNull();
    });
});
