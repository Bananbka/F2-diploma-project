import { Pipe, PipeTransform } from '@angular/core';

/**
 * Public-bucket objects (avatars, stickers, pack covers) are stored by the server under an absolute
 * `MINIO_PUBLIC_URL` prefix such as `http://localhost:4200/objects/...`. Opened from any other
 * origin (127.0.0.1, a tunnel on https) that URL is cross-origin, so the CSP `img-src 'self'`
 * blocks it, and on https it is mixed content too. The gateway serves `/objects/` on every origin
 * the app is reached from, so for display only the origin is swapped for the current one.
 *
 * Display only: keep the canonical URL for anything sent to the server or compared with its data.
 */
export function publicObjectUrl(url: string | null | undefined, origin?: string): string {
    if (typeof url !== 'string' || url === '') {
        return '';
    }
    try {
        const parsed = new URL(url);
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.pathname.startsWith('/objects/')) {
            return url;
        }
        const base = origin ?? (typeof location !== 'undefined' ? location.origin : '');
        return base ? `${base}${parsed.pathname}${parsed.search}${parsed.hash}` : url;
    } catch {
        return url;
    }
}

/** Template form of {@link publicObjectUrl}; yields null for an empty value so `[src]` is omitted. */
@Pipe({ name: 'publicObjectUrl', standalone: true })
export class PublicObjectUrlPipe implements PipeTransform {
    transform(url: string | null | undefined): string | null {
        return publicObjectUrl(url) || null;
    }
}
