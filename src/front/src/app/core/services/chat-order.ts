import { Chat } from '../models/chat.model';

/**
 * Pure helpers for the per-user arrangement of the chat list: which chats are pinned, in what
 * order, and how a reorder is turned into the full order the server wants.
 *
 * `pin_position` is an ordering key, not an index: it may have gaps, so everything here sorts by it
 * and never uses it to address anything.
 */

/** Pinned chats first by `pin_position`; a server that predates it falls back to the pin time, oldest first. */
export function comparePinned(a: Chat, b: Chat): number {
    const pa = a.pin_position ?? Number.POSITIVE_INFINITY;
    const pb = b.pin_position ?? Number.POSITIVE_INFINITY;
    if (pa !== pb) {
        return pa < pb ? -1 : 1;
    }
    const ta = a.pinned_at ? Date.parse(a.pinned_at) : 0;
    const tb = b.pinned_at ? Date.parse(b.pinned_at) : 0;
    return ta - tb || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Every pinned chat of the user, archived ones included (they keep their slot), in stored order. */
export function pinnedIdsInOrder(chats: readonly Chat[]): string[] {
    return chats
        .filter((chat) => chat.is_pinned === true)
        .sort(comparePinned)
        .map((chat) => chat.id);
}

/** The order after dropping `id` before the row at `insertionIndex` (0..n, in the pre-move list). */
export function reorderForDrop(ids: readonly string[], id: string, insertionIndex: number): string[] {
    const from = ids.indexOf(id);
    if (from < 0) {
        return [...ids];
    }
    const rest = ids.filter((other) => other !== id);
    const target = Math.max(0, Math.min(insertionIndex > from ? insertionIndex - 1 : insertionIndex, rest.length));
    return [...rest.slice(0, target), id, ...rest.slice(target)];
}

export type PinnedMove = 'up' | 'down' | 'top';

/** One step (or to the top) of `id` inside `ids`; unchanged when it cannot move that way. */
export function moveWithin(ids: readonly string[], id: string, move: PinnedMove): string[] {
    const from = ids.indexOf(id);
    if (from < 0) {
        return [...ids];
    }
    const to = move === 'top' ? 0 : move === 'up' ? from - 1 : from + 1;
    if (to < 0 || to >= ids.length || to === from) {
        return [...ids];
    }
    const next = [...ids];
    next.splice(from, 1);
    next.splice(to, 0, id);
    return next;
}

/**
 * Splice a reordered subset back into the full order. The `visible` ids take, in their new order,
 * the slots the same ids held before; every other pinned chat (archived, or filtered out of the
 * current view) stays exactly where it was. Null when `visible` is not a subset of `full`.
 */
export function mergeVisibleOrder(full: readonly string[], visible: readonly string[]): string[] | null {
    const set = new Set(visible);
    if (set.size !== visible.length || visible.some((id) => !full.includes(id))) {
        return null;
    }
    const queue = [...visible];
    return full.map((id) => (set.has(id) ? queue.shift()! : id));
}

export function sameOrder(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((id, index) => id === b[index]);
}
