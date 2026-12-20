import { formatBytes } from './format';

describe('formatBytes', () => {
    it('uses bytes, whole kilobytes, then one-decimal megabytes', () => {
        expect(formatBytes(512)).toBe('512 B');
        expect(formatBytes(1536)).toBe('2 KB');
        expect(formatBytes(1024 * 1024 * 1.5)).toBe('1.5 MB');
    });
});
