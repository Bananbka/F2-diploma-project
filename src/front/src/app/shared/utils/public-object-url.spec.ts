import { publicObjectUrl } from './public-object-url';

describe('publicObjectUrl', () => {
    const origin = 'https://abc.ngrok-free.app';

    it('re-roots an absolute localhost object URL onto the given origin', () => {
        expect(publicObjectUrl('http://localhost:4200/objects/avatars/a.png', origin)).toBe(
            'https://abc.ngrok-free.app/objects/avatars/a.png'
        );
    });

    it('handles 127.0.0.1 and an ngrok https source', () => {
        expect(publicObjectUrl('http://127.0.0.1:4200/objects/stickers/s.webp', origin)).toBe(
            `${origin}/objects/stickers/s.webp`
        );
        expect(publicObjectUrl('https://abc.ngrok-free.app/objects/x/y.png', 'http://127.0.0.1:4200')).toBe(
            'http://127.0.0.1:4200/objects/x/y.png'
        );
    });

    it('uses the current location when no origin is given', () => {
        expect(publicObjectUrl('http://localhost:9999/objects/b/k.png')).toBe(`${location.origin}/objects/b/k.png`);
    });

    it('leaves relative, data:, blob: and non-object URLs untouched', () => {
        for (const url of [
            '/objects/a/b.png',
            'data:image/png;base64,AAAA',
            'blob:http://localhost:4200/1234',
            'http://localhost:4200/api/files/x.png',
            'https://cdn.example.com/avatar.png',
            'string',
        ]) {
            expect(publicObjectUrl(url, origin)).toBe(url);
        }
    });

    it('never throws on garbage and maps empty values to an empty string', () => {
        expect(publicObjectUrl(null, origin)).toBe('');
        expect(publicObjectUrl(undefined, origin)).toBe('');
        expect(publicObjectUrl('', origin)).toBe('');
        expect(publicObjectUrl('http://[::bad/objects/x', origin)).toBe('http://[::bad/objects/x');
        expect(publicObjectUrl(42 as unknown as string, origin)).toBe('');
    });
});
