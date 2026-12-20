import { isSearchableQuery, USER_SEARCH_MIN_LENGTH } from './user-search';

describe('user search gate', () => {
    it('matches the length the server enforces', () => {
        expect(USER_SEARCH_MIN_LENGTH).toBe(3);
    });

    it('rejects queries shorter than the minimum, ignoring surrounding whitespace', () => {
        expect(isSearchableQuery('ab')).toBeFalse();
        expect(isSearchableQuery('  ab  ')).toBeFalse();
        expect(isSearchableQuery('abc')).toBeTrue();
        expect(isSearchableQuery(' abc ')).toBeTrue();
    });
});
