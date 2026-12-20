/**
 * True when the primary pointer is a finger (a phone or tablet), which is when an on-screen keyboard
 * exists and when hover is not available. Guarded because `matchMedia` is missing in some test hosts.
 */
export function isTouchPrimary(): boolean {
    return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
}
