import type { EmojiSearchRow } from './emoji-search-data';

/** Telegram shows a single strip of six; eight is the most that fits a narrow composer. */
export const MAX_SUGGESTIONS = 8;
export const MIN_QUERY_LENGTH = 2;

export interface EmojiSuggestion {
    emoji: string;
    /** CLDR short name, for the tooltip and the accessible label. */
    name: string;
}

/** The `:text` (or `:text:`) just before the caret, as the range to replace. */
export interface EmojiQuery {
    start: number;
    end: number;
    query: string;
    /** The closing colon was typed too. */
    closed: boolean;
}

/** Characters a short name or a (Ukrainian or English) keyword is made of. */
const NAME_CHAR = /[\p{L}\p{N}_+-]/u;

/**
 * The emoji query at the caret, or null.
 *
 * The colon must open a word (start of text or after whitespace), which is what keeps `12:30`,
 * `https://…`, `a:b` and `:)` from ever triggering. The query must start with a letter and be at
 * least two characters long, so `:8080` and a lone `:s` are left alone.
 */
export function findEmojiQuery(text: string, caret: number): EmojiQuery | null {
    if (caret < 0 || caret > text.length) {
        return null;
    }
    const closed = text[caret - 1] === ':';
    const end = closed ? caret - 1 : caret;

    let start = end;
    while (start > 0 && NAME_CHAR.test(text[start - 1])) {
        start -= 1;
    }
    const colon = start - 1;
    if (colon < 0 || text[colon] !== ':') {
        return null;
    }
    if (colon > 0 && !/\s/.test(text[colon - 1])) {
        return null;
    }

    const query = text.slice(start, end).toLowerCase();
    if (query.length < MIN_QUERY_LENGTH || !/^\p{L}/u.test(query)) {
        return null;
    }
    return { start: colon, end: caret, query, closed };
}

/** What the replaced range becomes, and where the caret goes. */
export function applyEmoji(text: string, range: Pick<EmojiQuery, 'start' | 'end'>, emoji: string) {
    return {
        text: text.slice(0, range.start) + emoji + text.slice(range.end),
        caret: range.start + emoji.length,
    };
}

interface Prepared {
    emoji: string;
    codes: string[];
    label: string;
    /** Words of the primary labels (english and ukrainian): what the emoji is called. */
    titleWords: string[];
    /** Words of the keyword lists: what it is merely associated with. */
    words: string[];
    order: number;
}

let preparedFor: readonly EmojiSearchRow[] | null = null;
let prepared: Prepared[] = [];

function prepare(rows: readonly EmojiSearchRow[]): Prepared[] {
    if (preparedFor === rows) {
        return prepared;
    }
    prepared = rows.map(([emoji, codes, en, uk], order) => {
        const [label = '', enTags = ''] = en.split('|');
        const [ukLabel = '', ukTags = ''] = uk.split('|');
        const clean = (text: string) =>
            text
                .split(' ')
                .map((w) => w.replace(/[,.;]+$/, ''))
                .filter((w) => w.length > 0);
        return {
            emoji,
            codes: codes ? codes.split(' ') : [],
            label,
            titleWords: [...clean(label), ...clean(ukLabel)],
            words: [...clean(enTags), ...clean(ukTags)],
            order,
        };
    });
    preparedFor = rows;
    return prepared;
}

/**
 * The emoji people mean by default when a query is broad ("love", "heart"). The dictionary order
 * is Unicode order, which buries the red heart behind a dozen decorated variants, so these get a
 * small lift: enough to settle ties and near-ties, never enough to beat a literal shortcode match.
 */
const CANONICAL = new Set(['❤️', '😂', '👍', '🔥', '😊', '😭', '🙏']);
const CANONICAL_BOOST = 12;

/** Length of the shortest shortcode the query actually hit: `heart` beats `heart_with_arrow`. */
function matchedCodeLength(entry: Prepared, query: string): number {
    let shortest = 99;
    for (const code of entry.codes) {
        if (code.includes(query) && code.length < shortest) {
            shortest = code.length;
        }
    }
    return shortest;
}

function score(entry: Prepared, query: string): number {
    let best = 0;
    for (const code of entry.codes) {
        if (code === query) {
            best = Math.max(best, 100);
        } else if (code.startsWith(query)) {
            best = Math.max(best, 80);
        } else if (code.split('_').some((part) => part.startsWith(query))) {
            best = Math.max(best, 70);
        } else if (code.includes(query)) {
            best = Math.max(best, 35);
        }
    }
    // A match in the emoji's own name outranks the same match in its keyword list: "серце" is
    // what the red heart is called, but only something the kiss mark is associated with.
    for (const word of entry.titleWords) {
        if (word === query) {
            best = Math.max(best, 76);
        } else if (word.startsWith(query)) {
            best = Math.max(best, 65);
        } else if (word.includes(query)) {
            best = Math.max(best, 32);
        }
    }
    for (const word of entry.words) {
        if (word === query) {
            best = Math.max(best, 72);
        } else if (word.startsWith(query)) {
            best = Math.max(best, 58);
        } else if (word.includes(query)) {
            best = Math.max(best, 30);
        }
    }
    return best;
}

/**
 * Rank exact > prefix > partial, with recently used emoji lifted within (and slightly across) a
 * tier. Ties fall back to the shorter name, then the dataset's own (Unicode) order, so the result
 * is stable.
 */
export function searchEmoji(
    rows: readonly EmojiSearchRow[],
    rawQuery: string,
    recents: readonly string[] = [],
    limit = MAX_SUGGESTIONS
): EmojiSuggestion[] {
    const query = rawQuery.trim().toLowerCase();
    if (query.length < MIN_QUERY_LENGTH) {
        return [];
    }

    const scored: { entry: Prepared; value: number }[] = [];
    for (const entry of prepare(rows)) {
        const base = score(entry, query);
        if (base === 0) {
            continue;
        }
        const recentIndex = recents.indexOf(entry.emoji);
        const boost = recentIndex === -1 ? 0 : 15 - Math.min(recentIndex, 10) * 0.5;
        // Once the user has any history, it decides instead of the built-in prior.
        const canonical = base >= 58 && recents.length === 0 && CANONICAL.has(entry.emoji) ? CANONICAL_BOOST : 0;
        scored.push({ entry, value: base + boost + canonical });
    }

    scored.sort(
        (a, b) =>
            b.value - a.value ||
            matchedCodeLength(a.entry, query) - matchedCodeLength(b.entry, query) ||
            a.entry.label.length - b.entry.label.length ||
            a.entry.order - b.entry.order
    );
    return scored.slice(0, limit).map(({ entry }) => ({
        emoji: entry.emoji,
        name: entry.label || entry.codes[0]?.replace(/_/g, ' ') || entry.emoji,
    }));
}

/** `:red_heart:` typed in full: the emoji whose short name is exactly this, if any. */
export function exactShortcode(rows: readonly EmojiSearchRow[], rawQuery: string): EmojiSuggestion | null {
    const query = rawQuery.trim().toLowerCase();
    for (const entry of prepare(rows)) {
        if (entry.codes.includes(query)) {
            return { emoji: entry.emoji, name: entry.label || query };
        }
    }
    return null;
}

let loading: Promise<readonly EmojiSearchRow[]> | null = null;

/** Loads the dictionary on first use: its own chunk, so the main bundle does not carry it. */
export function loadEmojiSearchData(): Promise<readonly EmojiSearchRow[]> {
    loading ??= import('./emoji-search-data').then((module) => module.EMOJI_SEARCH_DATA);
    loading.catch(() => (loading = null));
    return loading;
}
