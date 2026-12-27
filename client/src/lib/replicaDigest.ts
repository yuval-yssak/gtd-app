/**
 * The fingerprint a device and the server compare to prove the device holds what the server
 * holds (docs/plans/sync-convergence.md § 4.6). Rows are split into 256 buckets by a hash of their
 * id; a bucket's hash covers the `(type, id, version)` of every row in it. Equal bucket hashes mean
 * equal row sets; a differing bucket names the ~0.4% of rows worth listing. Only ids and versions
 * enter it — never content. The version is the row's `updatedTs` (its `rev` from Phase 3).
 *
 * MIRROR of api-server/src/lib/replicaDigest.ts (node:crypto there, WebCrypto here — so hashing is
 * asynchronous on a device, and runs off the main thread in the browser's own code). The parity
 * fixtures in both packages' replicaDigest.test.ts pin the outputs — change both together.
 * Nothing here touches `window` or the DOM: it runs in a tab and in the Service Worker alike.
 */

export const DIGEST_BUCKET_COUNT = 256;

/** One row as the fingerprint sees it. */
export interface DigestEntry {
    entityType: string;
    entityId: string;
    /** `updatedTs`, or '' for a row without one. */
    version: string;
}

/** Bucket index (as a decimal string) → that bucket's hash. A bucket without rows has no entry. */
export type BucketHashes = Record<string, string>;

export interface ReplicaDigest {
    buckets: BucketHashes;
    /** One hash over all buckets: equal digests mean equal replicas, in one comparison. */
    digest: string;
    rowCount: number;
}

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/**
 * The bucket a row belongs to: FNV-1a over the id's UTF-16 code units, folded to one byte. By id
 * alone, so an item and its brief (same id) land in one bucket. Not cryptographic — it only has to
 * spread ids evenly and give the same answer in every JavaScript engine.
 */
export function bucketOf(entityId: string): number {
    // A plain loop, on purpose: this runs once per row on a device's main thread at every check.
    let hash = FNV_OFFSET_BASIS;
    for (let index = 0; index < entityId.length; index++) {
        hash = Math.imul(hash ^ entityId.charCodeAt(index), FNV_PRIME);
    }
    return (hash ^ (hash >>> 8) ^ (hash >>> 16) ^ (hash >>> 24)) & 0xff;
}

// U+0000 cannot appear in an entity type, and separates the fields so no two rows share a line.
const FIELD_SEPARATOR = '\u0000';

const lineOf = (entry: DigestEntry) => [entry.entityType, entry.entityId, entry.version].join(FIELD_SEPARATOR);

const encoder = new TextEncoder();

/** 64 bits of SHA-256, hex. Enough to make an unnoticed difference a 1-in-2^64 event per bucket. */
async function shortHash(text: string): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
    return Array.from(digest.subarray(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Lines sorted by code unit (the default sort), so the order the rows were read in does not matter. */
const hashOfLines = (lines: string[]) => shortHash(lines.sort().join('\n'));

function linesByBucket(entries: readonly DigestEntry[]): Map<number, string[]> {
    // Appends in place (the map is local): copying a bucket per row is quadratic at 20,000 rows.
    const byBucket = new Map<number, string[]>();
    for (const entry of entries) {
        const bucket = bucketOf(entry.entityId);
        const lines = byBucket.get(bucket);
        if (lines) {
            lines.push(lineOf(entry));
        } else {
            byBucket.set(bucket, [lineOf(entry)]);
        }
    }
    return byBucket;
}

/** The digest over the bucket hashes themselves, in bucket order. */
export function overallDigest(buckets: BucketHashes): Promise<string> {
    const lines = Object.keys(buckets)
        .map(Number)
        .sort((a, b) => a - b)
        .map((bucket) => `${bucket}:${buckets[String(bucket)]}`);
    return shortHash(lines.join('\n'));
}

export async function digestOf(entries: readonly DigestEntry[]): Promise<ReplicaDigest> {
    const hashed = await Promise.all([...linesByBucket(entries)].map(async ([bucket, lines]) => [String(bucket), await hashOfLines(lines)] as const));
    const buckets: BucketHashes = Object.fromEntries(hashed);
    return { buckets, digest: await overallDigest(buckets), rowCount: entries.length };
}

/** The buckets two fingerprints disagree on, including buckets only one of them has. Ascending. */
export function differingBuckets(mine: BucketHashes, theirs: BucketHashes): number[] {
    return [...new Set([...Object.keys(mine), ...Object.keys(theirs)])]
        .filter((bucket) => mine[bucket] !== theirs[bucket])
        .map(Number)
        .sort((a, b) => a - b);
}

export function entriesInBuckets<T extends DigestEntry>(entries: readonly T[], buckets: readonly number[]): T[] {
    const wanted = new Set(buckets);
    return entries.filter((entry) => wanted.has(bucketOf(entry.entityId)));
}
