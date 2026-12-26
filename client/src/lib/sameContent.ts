/** JSON with object keys in sorted order, so two values with the same content serialize alike however they were built. */
function canonicalJson(value: unknown): string {
    return JSON.stringify(value, (_key, nested: unknown) => {
        if (typeof nested !== 'object' || nested === null || Array.isArray(nested)) {
            return nested;
        }
        return Object.fromEntries(Object.entries(nested).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    });
}

/**
 * Whether two JSON-shaped values (stored rows) hold the same content, whatever the order of their
 * keys — a row read back from IndexedDB and the same row built by a spread differ only in that.
 * A key holding `undefined` counts as absent.
 */
export function hasSameContent(a: unknown, b: unknown): boolean {
    return canonicalJson(a) === canonicalJson(b);
}
