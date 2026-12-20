/**
 * Shortest user-search query the server accepts (`GET /users/search` answers 422 below it).
 * Every search box gates on this one value so the client never sends a request it knows will fail.
 */
export const USER_SEARCH_MIN_LENGTH = 3;

export function isSearchableQuery(query: string): boolean {
    return query.trim().length >= USER_SEARCH_MIN_LENGTH;
}
