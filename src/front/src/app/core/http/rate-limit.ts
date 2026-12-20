import { HttpErrorResponse } from '@angular/common/http';

/** Used when a 429 names no wait at all: long enough to matter, short enough not to feel stuck. */
export const DEFAULT_RETRY_AFTER_SECONDS = 5;
/** A server-supplied wait is clamped so a bogus value can neither be zero nor lock the UI for an hour. */
const MAX_RETRY_AFTER_SECONDS = 600;

/** True for the backend's rate-limit refusal: HTTP 429, or any error body carrying `RATE_LIMITED`. */
export function isRateLimited(error: unknown): boolean {
    if (!(error instanceof HttpErrorResponse)) {
        return false;
    }
    return error.status === 429 || (error.error as { error_code?: unknown } | null)?.error_code === 'RATE_LIMITED';
}

function positiveInt(value: unknown): number | null {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.ceil(n) : null;
}

/**
 * Seconds to wait before retrying a rate-limited request, or null when `error` is not one.
 * Preference: `details.retry_after_seconds` in the body, then the `Retry-After` header (delta
 * seconds), then a short default.
 */
export function retryAfterSeconds(error: unknown): number | null {
    if (!isRateLimited(error)) {
        return null;
    }
    const http = error as HttpErrorResponse;
    const body = http.error as { details?: { retry_after_seconds?: unknown } } | null;
    const seconds =
        positiveInt(body?.details?.retry_after_seconds) ??
        positiveInt(http.headers?.get('Retry-After')) ??
        DEFAULT_RETRY_AFTER_SECONDS;
    return Math.min(seconds, MAX_RETRY_AFTER_SECONDS);
}
