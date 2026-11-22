import {
    applyEmoji,
    exactShortcode,
    findEmojiQuery,
    loadEmojiSearchData,
    MAX_SUGGESTIONS,
    searchEmoji,
} from './emoji-autocomplete';
import type { EmojiSearchRow } from './emoji-search-data';

const ROWS: readonly EmojiSearchRow[] = [
    [
        '😍',
        'heart_eyes',
        'smiling face with heart-eyes|face love',
        'усміхнене обличчя із серцями замість очей|обличчя кохання',
    ],
    ['❤️', 'heart red_heart', 'red heart|emotion love', 'червоне серце|емоція кохання'],
    ['💔', 'broken_heart', 'broken heart|break', 'розбите серце|розбите'],
    ['🫀', 'anatomical_heart', 'anatomical heart|organ', 'анатомічне серце|орган'],
    ['🔥', 'fire', 'fire|flame hot', 'вогонь|полум’я'],
    ['👍', '+1 thumbsup', 'thumbs up|approve', 'великий палець угору|схвалення'],
];

const emojis = (query: string, recents: string[] = []) => searchEmoji(ROWS, query, recents).map((s) => s.emoji);

describe('findEmojiQuery', () => {
    it('finds :text at the start of the text and at the start of a word', () => {
        expect(findEmojiQuery(':hea', 4)).toEqual({ start: 0, end: 4, query: 'hea', closed: false });
        expect(findEmojiQuery('so :hea', 7)).toEqual({ start: 3, end: 7, query: 'hea', closed: false });
        expect(findEmojiQuery('a\n:fire', 7)?.query).toBe('fire');
    });

    it('reads the query before the caret only, wherever the caret is', () => {
        expect(findEmojiQuery('x :heart y', 8)).toEqual({ start: 2, end: 8, query: 'heart', closed: false });
        expect(findEmojiQuery('x :heart y', 5)?.query).toBe('he');
    });

    it('recognises a completed :name: and spans the closing colon', () => {
        expect(findEmojiQuery(':red_heart:', 11)).toEqual({ start: 0, end: 11, query: 'red_heart', closed: true });
    });

    it('accepts a Ukrainian query', () => {
        expect(findEmojiQuery(':серц', 5)?.query).toBe('серц');
    });

    it('needs two characters', () => {
        expect(findEmojiQuery(':h', 2)).toBeNull();
        expect(findEmojiQuery(':', 1)).toBeNull();
    });

    it('does not trigger on times, smileys, URLs or a colon inside a word', () => {
        expect(findEmojiQuery('12:30', 5)).toBeNull();
        expect(findEmojiQuery('meet at 12:30', 13)).toBeNull();
        expect(findEmojiQuery(':)', 2)).toBeNull();
        expect(findEmojiQuery(':-)', 3)).toBeNull();
        expect(findEmojiQuery('https://example.com', 19)).toBeNull();
        expect(findEmojiQuery('see http://localhost:8080/x', 27)).toBeNull();
        expect(findEmojiQuery('a:heart', 7)).toBeNull();
        expect(findEmojiQuery('note: heart', 11)).toBeNull();
        expect(findEmojiQuery(':8080', 5)).toBeNull();
    });
});

describe('applyEmoji', () => {
    it('replaces the range and puts the caret right after the emoji', () => {
        expect(applyEmoji('a :heart b', { start: 2, end: 8 }, '❤️')).toEqual({
            text: 'a ❤️ b',
            caret: 2 + '❤️'.length,
        });
    });
});

describe('searchEmoji', () => {
    it('ranks an exact short name above a prefix, and a prefix above a partial match', () => {
        const result = emojis('heart');
        expect(result[0]).toBe('❤️');
        expect(result.indexOf('❤️')).toBeLessThan(result.indexOf('🫀'));
        expect(result).toContain('💔');
    });

    it('finds by keyword and by synonym', () => {
        expect(emojis('love')).toEqual(jasmine.arrayContaining(['❤️', '😍']));
        expect(emojis('red_h')[0]).toBe('❤️');
    });

    it('finds by Ukrainian name and keyword', () => {
        expect(emojis('серц')).toEqual(jasmine.arrayContaining(['❤️', '💔', '🫀']));
        expect(emojis('вогон')).toEqual(['🔥']);
        expect(emojis('кохан')).toContain('❤️');
    });

    it('is case-insensitive and returns nothing for no match or a short query', () => {
        expect(emojis('FIRE')).toEqual(['🔥']);
        expect(emojis('zzzzz')).toEqual([]);
        expect(emojis('f')).toEqual([]);
    });

    it('lifts a recently used emoji within a tier', () => {
        expect(emojis('heart')[0]).toBe('❤️');
        expect(emojis('hear', ['🫀'])[0]).toBe('🫀');
    });

    it('never returns more than the strip can show', () => {
        const many: EmojiSearchRow[] = Array.from({ length: 30 }, (_, i) => ['😀', `smile_${i}`, 'x|', 'y|']);
        expect(searchEmoji(many, 'smile').length).toBe(MAX_SUGGESTIONS);
    });

    it('names each suggestion for the tooltip', () => {
        expect(searchEmoji(ROWS, 'fire')[0]).toEqual({ emoji: '🔥', name: 'fire' });
    });
});

describe('exactShortcode', () => {
    it('matches a short name exactly, including synonyms', () => {
        expect(exactShortcode(ROWS, 'red_heart')?.emoji).toBe('❤️');
        expect(exactShortcode(ROWS, 'heart')?.emoji).toBe('❤️');
        expect(exactShortcode(ROWS, 'hear')).toBeNull();
    });
});

describe('the generated dictionary', () => {
    it('loads lazily and resolves both languages', async () => {
        const rows = await loadEmojiSearchData();

        expect(searchEmoji(rows, 'heart').map((s) => s.emoji)).toContain('❤️');
        expect(searchEmoji(rows, 'серц').map((s) => s.emoji)).toContain('❤️');
        expect(exactShortcode(rows, 'red_heart')?.emoji).toBe('❤️');
    });
});

describe('ranking against the real dictionary', () => {
    // 💋 lists "серце" only as a keyword while ❤️ is *named* "серце"; with equal scores and a
    // shorter shortcode the kiss mark used to win.
    for (const query of ['серц', 'сер', 'heart', 'hear', 'love']) {
        it(`puts the red heart first for "${query}"`, async () => {
            const rows = await loadEmojiSearchData();
            expect(searchEmoji(rows, query)[0].emoji).toBe('❤️');
        });
    }

    it('ranks a name match above a keyword match', async () => {
        const rows = await loadEmojiSearchData();
        const result = searchEmoji(rows, 'серц').map((s) => s.emoji);
        expect(result).not.toContain('💋');
    });
});
