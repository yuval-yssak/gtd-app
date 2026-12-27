// A short-or-full commit hash. Rejects the client build's 'unknown' fallback (built outside a
// repository checkout) along with anything else, since the value is rendered in Settings and logged.
export const COMMIT_HASH_PATTERN = /^[0-9a-f]{7,40}$/;
