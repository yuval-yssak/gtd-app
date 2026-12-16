/**
 * Reads a wire body as an object with only the named keys, each `unknown`. Safe cast: every
 * property stays `unknown` and gets narrowed by the caller, so nothing is trusted from the wire.
 */
export function asLooseObject<K extends string>(value: unknown): { [P in K]?: unknown } | undefined {
    return typeof value === 'object' && value !== null ? (value as { [P in K]?: unknown }) : undefined;
}
