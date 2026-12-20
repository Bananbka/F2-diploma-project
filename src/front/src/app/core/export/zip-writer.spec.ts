import { crc32, ZipWriter } from './zip-writer';

const bytes = (text: string) => new TextEncoder().encode(text);

/** Reads the central directory back, the way an unzip tool would. */
async function readArchive(blob: Blob): Promise<{ name: string; crc: number; data: Uint8Array }[]> {
    const buffer = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(buffer.buffer);
    const end = buffer.length - 22;
    expect(view.getUint32(end, true)).toBe(0x06054b50);
    const count = view.getUint16(end + 10, true);
    let position = view.getUint32(end + 16, true);
    const out: { name: string; crc: number; data: Uint8Array }[] = [];
    for (let i = 0; i < count; i++) {
        expect(view.getUint32(position, true)).toBe(0x02014b50);
        const crc = view.getUint32(position + 16, true);
        const size = view.getUint32(position + 24, true);
        const nameLength = view.getUint16(position + 28, true);
        const local = view.getUint32(position + 42, true);
        const name = new TextDecoder().decode(buffer.subarray(position + 46, position + 46 + nameLength));
        // The local header repeats the same facts and is followed by the data.
        expect(view.getUint32(local, true)).toBe(0x04034b50);
        expect(view.getUint16(local + 8, true)).toBe(0); // stored
        expect(view.getUint32(local + 14, true)).toBe(crc);
        const dataStart = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        out.push({ name, crc, data: buffer.slice(dataStart, dataStart + size) });
        position += 46 + nameLength;
    }
    return out;
}

describe('crc32', () => {
    it('matches the published check values', () => {
        expect(crc32(new Uint8Array())).toBe(0);
        expect(crc32(bytes('a'))).toBe(0xe8b7be43);
        expect(crc32(bytes('123456789'))).toBe(0xcbf43926);
        expect(crc32(bytes('The quick brown fox jumps over the lazy dog'))).toBe(0x414fa339);
    });

    it('can be continued from an earlier value', () => {
        expect(crc32(bytes('6789'), crc32(bytes('12345')))).toBe(crc32(bytes('123456789')));
    });
});

describe('ZipWriter', () => {
    it('writes an archive whose directory, sizes and checksums read back', async () => {
        const zip = new ZipWriter();
        zip.add('account.json', '{"a":1}');
        zip.add('chats/one.json', 'привіт');
        zip.add('attachments/blob.bin', new Uint8Array([0, 1, 2, 255]));

        const entries = await readArchive(zip.finish());

        expect(entries.map((e) => e.name)).toEqual(['account.json', 'chats/one.json', 'attachments/blob.bin']);
        expect(new TextDecoder().decode(entries[0].data)).toBe('{"a":1}');
        expect(new TextDecoder().decode(entries[1].data)).toBe('привіт');
        expect([...entries[2].data]).toEqual([0, 1, 2, 255]);
        for (const entry of entries) {
            expect(crc32(entry.data)).toBe(entry.crc);
        }
    });

    it('writes a valid empty archive', async () => {
        expect(await readArchive(new ZipWriter().finish())).toEqual([]);
    });

    it('rejects paths that could escape the extraction folder, and duplicates', () => {
        const zip = new ZipWriter();
        expect(() => zip.add('../evil', 'x')).toThrow();
        expect(() => zip.add('/abs', 'x')).toThrow();
        expect(() => zip.add('a//b', 'x')).toThrow();
        expect(() => zip.add('a\\b', 'x')).toThrow();
        expect(() => zip.add('a/b\u0000.txt', 'x')).toThrow();
        expect(() => zip.add('a/b\n.txt', 'x')).toThrow();
        zip.add('ok', 'x');
        expect(() => zip.add('ok', 'y')).toThrow();
    });

    it('counts entries and bytes as it goes', () => {
        const zip = new ZipWriter();
        zip.add('a', 'abc');
        expect(zip.count).toBe(1);
        expect(zip.size).toBe(30 + 1 + 3);
    });
});
