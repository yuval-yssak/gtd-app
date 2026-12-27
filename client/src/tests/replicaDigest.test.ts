import { describe, expect, it } from 'vitest';
import { bucketOf, DIGEST_BUCKET_COUNT, type DigestEntry, differingBuckets, digestOf, entriesInBuckets } from '../lib/replicaDigest';

/**
 * Parity fixture — the SAME literal tables live in api-server/src/tests/replicaDigest.test.ts. The
 * server hashes with node:crypto, the client with WebCrypto; a device whose fingerprint is computed
 * differently reports every row as drifted, so a change on either side must break here first.
 */
const BUCKET_PARITY: ReadonlyArray<readonly [entityId: string, bucket: number]> = [
    ['', 197],
    ['a', 237],
    ['3da45a02-e83f-49c9-bf16-727d58bd6c44', 74],
    ['c17a2526-fc2d-41d5-a068-6aecc418974e', 197],
    ['956af2fe-0528-4433-be50-c07cbe0a2b61', 251],
    ['item-drift', 53],
    ['שלום', 87],
    ['😀', 134],
];

const PARITY_ENTRIES: DigestEntry[] = [
    { entityType: 'item', entityId: '3da45a02-e83f-49c9-bf16-727d58bd6c44', version: '2026-11-10T12:37:04.000Z' },
    { entityType: 'itemBrief', entityId: '3da45a02-e83f-49c9-bf16-727d58bd6c44', version: '2026-10-21T07:30:56.466Z' },
    { entityType: 'item', entityId: 'c17a2526-fc2d-41d5-a068-6aecc418974e', version: '2026-10-15T08:00:00.000Z' },
    { entityType: 'routine', entityId: '956af2fe-0528-4433-be50-c07cbe0a2b61', version: '2026-12-23T17:46:26.408Z' },
    { entityType: 'person', entityId: 'שלום', version: '' },
    { entityType: 'workContext', entityId: '😀', version: '2026-01-01T00:00:00.000Z' },
];

const PARITY_DIGEST = {
    buckets: { '74': '89599163f9171db7', '87': '41eb0ec72abbb775', '134': 'ed1ef311e0a5c032', '197': 'cc32d4c337100004', '251': '6cef91d01b69c6a8' },
    digest: '52e03ffd0f42c81a',
    rowCount: 6,
};

describe('bucketOf', () => {
    it.each(BUCKET_PARITY)('parity fixture: bucketOf(%j) === %i', (entityId, bucket) => {
        expect(bucketOf(entityId)).toBe(bucket);
    });

    it('spreads ids over all 256 buckets', () => {
        const used = new Set(Array.from({ length: 20_000 }, (_, index) => bucketOf(`id-${index}`)));
        expect(used.size).toBe(DIGEST_BUCKET_COUNT);
    });
});

describe('digestOf', () => {
    it('parity fixture: bucket hashes and the overall digest are pinned', async () => {
        expect(await digestOf(PARITY_ENTRIES)).toEqual(PARITY_DIGEST);
    });

    it('does not depend on the order the rows were read in', async () => {
        expect(await digestOf([...PARITY_ENTRIES].reverse())).toEqual(await digestOf(PARITY_ENTRIES));
    });

    it('an empty replica has no buckets and a digest of its own', async () => {
        const empty = await digestOf([]);
        expect(empty.buckets).toEqual({});
        expect(empty.rowCount).toBe(0);
        expect(empty.digest).toMatch(/^[0-9a-f]{16}$/);
    });

    it('changes exactly the bucket of a row whose version changed', async () => {
        const [first, ...rest] = PARITY_ENTRIES;
        if (!first) throw new Error('expected a fixture entry');
        const [original, changed] = [await digestOf(PARITY_ENTRIES), await digestOf([{ ...first, version: '2026-11-10T12:37:04.001Z' }, ...rest])];
        expect(differingBuckets(original.buckets, changed.buckets)).toEqual([bucketOf(first.entityId)]);
        expect(changed.digest).not.toBe(original.digest);
    });

    it('tells an item from its brief: the same id and version under another type is another fingerprint', async () => {
        const asItem = await digestOf([{ entityType: 'item', entityId: 'x', version: 'v' }]);
        const asBrief = await digestOf([{ entityType: 'itemBrief', entityId: 'x', version: 'v' }]);
        expect(asItem.digest).not.toBe(asBrief.digest);
    });

    it('a field boundary cannot be shifted: (ab, c) and (a, bc) differ', async () => {
        const left = await digestOf([{ entityType: 'item', entityId: 'ab', version: 'c' }]);
        const right = await digestOf([{ entityType: 'item', entityId: 'a', version: 'bc' }]);
        expect(left.buckets).not.toEqual(right.buckets);
    });
});

describe('differingBuckets', () => {
    it('names buckets that differ, and buckets only one side has, in ascending order', () => {
        expect(differingBuckets({ '1': 'a', '2': 'b', '200': 'c' }, { '2': 'x', '3': 'd', '200': 'c' })).toEqual([1, 2, 3]);
    });

    it('is empty for equal fingerprints', () => {
        expect(differingBuckets({ '7': 'a' }, { '7': 'a' })).toEqual([]);
    });
});

describe('entriesInBuckets', () => {
    it('keeps the rows of the named buckets only', () => {
        const kept = entriesInBuckets(PARITY_ENTRIES, [74, 134]);
        expect(kept.map((entry) => `${entry.entityType}:${entry.entityId}`)).toEqual([
            'item:3da45a02-e83f-49c9-bf16-727d58bd6c44',
            'itemBrief:3da45a02-e83f-49c9-bf16-727d58bd6c44',
            'workContext:😀',
        ]);
    });
});
