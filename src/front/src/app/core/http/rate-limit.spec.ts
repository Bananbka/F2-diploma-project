import { HttpErrorResponse, HttpHeaders } from '@angular/common/http';

import { DEFAULT_RETRY_AFTER_SECONDS, isRateLimited, retryAfterSeconds } from './rate-limit';

const make = (status: number, body: unknown, headers?: Record<string, string>) =>
    new HttpErrorResponse({ status, error: body, headers: new HttpHeaders(headers) });

describe('rate-limit helper', () => {
    it('reads details.retry_after_seconds first', () => {
        const e = make(
            429,
            { error_code: 'RATE_LIMITED', details: { retry_after_seconds: 7 } },
            { 'Retry-After': '3' }
        );
        expect(retryAfterSeconds(e)).toBe(7);
    });

    it('falls back to the Retry-After header', () => {
        expect(retryAfterSeconds(make(429, null, { 'Retry-After': '4' }))).toBe(4);
    });

    it('falls back to a default when neither is usable', () => {
        expect(retryAfterSeconds(make(429, {}, { 'Retry-After': 'soon' }))).toBe(DEFAULT_RETRY_AFTER_SECONDS);
    });

    it('rounds fractions up and clamps absurd values', () => {
        expect(retryAfterSeconds(make(429, { details: { retry_after_seconds: 1.2 } }))).toBe(2);
        expect(retryAfterSeconds(make(429, { details: { retry_after_seconds: 99999 } }))).toBe(600);
    });

    it('is null for anything that is not a rate limit', () => {
        expect(retryAfterSeconds(make(500, {}))).toBeNull();
        expect(retryAfterSeconds(new Error('x'))).toBeNull();
        expect(isRateLimited(make(429, {}))).toBeTrue();
    });
});
