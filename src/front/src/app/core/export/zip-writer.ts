/**
 * A small ZIP writer: stored entries only (no compression), UTF-8 names, no ZIP64.
 *
 * It exists so the data archive can be built in the browser without a dependency. Stored rather than
 * deflated because the interesting bytes are already compressed (photos, video, voice) or small
 * (JSON), and a stored entry needs nothing but a CRC. The limits of the format without ZIP64 are
 * checked and reported rather than silently producing an archive other tools cannot read.
 */

const TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c >>> 0;
    }
    return table;
})();

/** CRC-32 (the zlib/PKZIP polynomial) of `bytes`, as an unsigned integer. */
export function crc32(bytes: Uint8Array, seed = 0): number {
    let crc = ~seed >>> 0;
    for (let i = 0; i < bytes.length; i++) {
        crc = TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return ~crc >>> 0;
}

const MAX_ENTRIES = 0xffff;
const MAX_SIZE = 0xffffffff;
const UTF8_FLAG = 0x0800;

/** The archive would need ZIP64 (more than 65,535 files, or 4 GiB). */
export class ZipLimitError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ZipLimitError';
    }
}

interface Entry {
    name: Uint8Array;
    crc: number;
    size: number;
    offset: number;
    time: number;
    date: number;
}

function dosDateTime(when: Date): { time: number; date: number } {
    // DOS dates start in 1980 and have two-second resolution.
    const year = Math.max(1980, when.getFullYear());
    return {
        date: ((year - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate(),
        time: (when.getHours() << 11) | (when.getMinutes() << 5) | Math.floor(when.getSeconds() / 2),
    };
}

function hasForbiddenCharacter(path: string): boolean {
    for (let i = 0; i < path.length; i++) {
        const code = path.charCodeAt(i);
        if (code === 0x5c || code < 0x20 || code === 0x7f) {
            return true;
        }
    }
    return false;
}

export class ZipWriter {
    private readonly parts: Uint8Array[] = [];
    private readonly entries: Entry[] = [];
    private readonly names = new Set<string>();
    private offset = 0;

    /** Bytes written so far, headers included (the final archive adds the central directory). */
    get size(): number {
        return this.offset;
    }

    get count(): number {
        return this.entries.length;
    }

    add(path: string, data: Uint8Array | string, modified: Date = new Date()): void {
        // Backslashes and control characters are path separators or terminators to some extractors.
        if (hasForbiddenCharacter(path)) {
            throw new Error('invalid zip path: contains a backslash or control character');
        }
        if (!path || path.startsWith('/') || path.split('/').some((segment) => segment === '..' || segment === '')) {
            throw new Error(`invalid zip path: ${path}`);
        }
        if (this.names.has(path)) {
            throw new Error(`duplicate zip path: ${path}`);
        }
        if (this.entries.length >= MAX_ENTRIES) {
            throw new ZipLimitError('Too many files for a ZIP archive.');
        }

        const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
        const name = new TextEncoder().encode(path);
        if (name.length > 0xffff || bytes.length > MAX_SIZE || this.offset + 30 + name.length + bytes.length > MAX_SIZE) {
            throw new ZipLimitError('The archive is too large for the ZIP format used here (4 GB).');
        }

        const { time, date } = dosDateTime(modified);
        const crc = crc32(bytes);

        const header = new Uint8Array(30 + name.length);
        const view = new DataView(header.buffer);
        view.setUint32(0, 0x04034b50, true);
        view.setUint16(4, 20, true); // version needed
        view.setUint16(6, UTF8_FLAG, true);
        view.setUint16(8, 0, true); // stored
        view.setUint16(10, time, true);
        view.setUint16(12, date, true);
        view.setUint32(14, crc, true);
        view.setUint32(18, bytes.length, true);
        view.setUint32(22, bytes.length, true);
        view.setUint16(26, name.length, true);
        view.setUint16(28, 0, true); // no extra field
        header.set(name, 30);

        this.entries.push({ name, crc, size: bytes.length, offset: this.offset, time, date });
        this.names.add(path);
        this.parts.push(header, bytes);
        this.offset += header.length + bytes.length;
    }

    /** Close the archive. The writer cannot be added to afterwards. */
    finish(): Blob {
        const directoryStart = this.offset;
        const directory: Uint8Array[] = [];
        let directorySize = 0;

        for (const entry of this.entries) {
            const record = new Uint8Array(46 + entry.name.length);
            const view = new DataView(record.buffer);
            view.setUint32(0, 0x02014b50, true);
            view.setUint16(4, 20, true); // made by
            view.setUint16(6, 20, true); // needed
            view.setUint16(8, UTF8_FLAG, true);
            view.setUint16(10, 0, true);
            view.setUint16(12, entry.time, true);
            view.setUint16(14, entry.date, true);
            view.setUint32(16, entry.crc, true);
            view.setUint32(20, entry.size, true);
            view.setUint32(24, entry.size, true);
            view.setUint16(28, entry.name.length, true);
            // extra, comment, disk number, internal and external attributes: all zero.
            view.setUint32(42, entry.offset, true);
            record.set(entry.name, 46);
            directory.push(record);
            directorySize += record.length;
        }

        if (directoryStart + directorySize > MAX_SIZE) {
            throw new ZipLimitError('The archive is too large for the ZIP format used here (4 GB).');
        }

        const end = new Uint8Array(22);
        const endView = new DataView(end.buffer);
        endView.setUint32(0, 0x06054b50, true);
        endView.setUint16(8, this.entries.length, true);
        endView.setUint16(10, this.entries.length, true);
        endView.setUint32(12, directorySize, true);
        endView.setUint32(16, directoryStart, true);

        return new Blob([...this.parts, ...directory, end] as BlobPart[], { type: 'application/zip' });
    }
}
