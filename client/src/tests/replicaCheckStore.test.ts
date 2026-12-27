import dayjs from 'dayjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    dropReplacedRows,
    dropReplicaCheckDataOfOtherUsers,
    expireReplacedRows,
    keepReplacedRows,
    mayHoldReplicaCheckData,
    REPLACED_ROW_KEEP_DAYS,
    REPLICA_CHECK_DB_OPEN_TIMEOUT_MS,
    type ReplacedRow,
    readReplacedRows,
    readReplicaCheckState,
    wipeReplicaCheckData,
    writeReplicaCheckState,
} from '../db/replicaCheckStore';

const NOW = '2026-12-26T10:00:00.000Z';

function replaced(overrides: Partial<ReplacedRow> = {}): ReplacedRow {
    return {
        userId: 'user-1',
        entityType: 'item',
        entityId: 'item-1',
        replacedAt: NOW,
        reason: 'stale',
        row: { _id: 'item-1', userId: 'user-1', title: 'The copy this device held', updatedTs: '2026-11-10T08:30:47.000Z' },
        serverVersion: '2026-11-10T12:37:04.000Z',
        ...overrides,
    };
}

const withoutKeys = (rows: ReplacedRow[]) => rows.map(({ id: _id, ...row }) => row);

beforeEach(async () => {
    await wipeReplicaCheckData();
});

describe('replaced rows', () => {
    it('keeps the copy a repair is about to replace, whole', async () => {
        await keepReplacedRows([replaced(), replaced({ entityId: 'item-2', reason: 'extra' })]);

        expect(withoutKeys(await readReplacedRows('user-1'))).toEqual([replaced(), replaced({ entityId: 'item-2', reason: 'extra' })]);
    });

    it('keeps every replacement of one row, not only the last', async () => {
        await keepReplacedRows([replaced()]);
        await keepReplacedRows([replaced({ replacedAt: '2026-12-26T11:00:00.000Z' })]);

        expect(await readReplacedRows('user-1')).toHaveLength(2);
    });

    it('answers one account its own copies only', async () => {
        await keepReplacedRows([replaced(), replaced({ userId: 'user-2' })]);

        expect((await readReplacedRows('user-2')).map((row) => row.userId)).toEqual(['user-2']);
    });

    it(`drops a copy once it is ${REPLACED_ROW_KEEP_DAYS} days old, and no sooner`, async () => {
        const justInside = dayjs(NOW).subtract(REPLACED_ROW_KEEP_DAYS, 'day').add(1, 'minute').toISOString();
        const justOutside = dayjs(NOW).subtract(REPLACED_ROW_KEEP_DAYS, 'day').subtract(1, 'minute').toISOString();
        await keepReplacedRows([replaced({ entityId: 'kept', replacedAt: justInside }), replaced({ entityId: 'expired', replacedAt: justOutside })]);

        await expireReplacedRows(NOW);

        expect((await readReplacedRows('user-1')).map((row) => row.entityId)).toEqual(['kept']);
    });
});

describe('check state', () => {
    it('is absent for an account never checked', async () => {
        expect(await readReplicaCheckState('user-1')).toBeUndefined();
    });

    it('is stored per account', async () => {
        await writeReplicaCheckState({ userId: 'user-1', lastCheckedAt: NOW, lastOutcome: 'verified', lastMatchedAt: NOW, rowsRepaired: 0, repairs: [] });
        await writeReplicaCheckState({ userId: 'user-2', lastCheckedAt: NOW, lastOutcome: 'unresolved', rowsRepaired: 3, repairs: [] });

        expect((await readReplicaCheckState('user-1'))?.lastOutcome).toBe('verified');
        expect((await readReplicaCheckState('user-2'))?.rowsRepaired).toBe(3);
    });
});

describe('leaving the device', () => {
    async function seedTwoAccounts() {
        await keepReplacedRows([replaced(), replaced({ userId: 'user-2' })]);
        await writeReplicaCheckState({ userId: 'user-1', lastCheckedAt: NOW, lastOutcome: 'verified', rowsRepaired: 0, repairs: [] });
        await writeReplicaCheckState({ userId: 'user-2', lastCheckedAt: NOW, lastOutcome: 'verified', rowsRepaired: 0, repairs: [] });
    }

    it('a signed-out account takes its kept copies and its check state with it; another account keeps its own', async () => {
        await seedTwoAccounts();

        await wipeReplicaCheckData('user-1');

        expect(await readReplacedRows('user-1')).toEqual([]);
        expect(await readReplicaCheckState('user-1')).toBeUndefined();
        expect(await readReplacedRows('user-2')).toHaveLength(1);
        expect(await readReplicaCheckState('user-2')).toBeDefined();
    });

    it('everything goes when every account does', async () => {
        await seedTwoAccounts();

        await wipeReplicaCheckData();

        expect(await readReplacedRows('user-1')).toEqual([]);
        expect(await readReplacedRows('user-2')).toEqual([]);
        expect(await readReplicaCheckState('user-2')).toBeUndefined();
    });

    // A build from before the check does not know this database: an account signed out under it
    // (after a client rollback) leaves its copies behind, and the next current build removes them.
    it('copies of accounts no longer on the device are swept', async () => {
        await seedTwoAccounts();

        await dropReplicaCheckDataOfOtherUsers(['user-2']);

        expect(await readReplacedRows('user-1')).toEqual([]);
        expect(await readReplicaCheckState('user-1')).toBeUndefined();
        expect(await readReplacedRows('user-2')).toHaveLength(1);
        expect(await readReplicaCheckState('user-2')).toBeDefined();
    });
});

describe('copies of rows a repair then left alone', () => {
    it('are removed by the keys keeping them returned, and only those', async () => {
        const [first, second] = await keepReplacedRows([replaced(), replaced({ entityId: 'item-2' })]);
        if (first === undefined || second === undefined) throw new Error('expected two keys');

        await dropReplacedRows([first]);

        expect((await readReplacedRows('user-1')).map((row) => row.entityId)).toEqual(['item-2']);
    });
});

describe('a database that does not open', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    // Another context is upgrading it and never finishes: the open request simply never answers.
    it('fails the operation after a bounded wait instead of holding its caller for ever', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        vi.spyOn(indexedDB, 'open').mockImplementation(() => new IDBOpenDBRequest());

        const keeping = keepReplacedRows([replaced()]);
        const outcome = keeping.then(
            () => 'kept',
            (err: Error) => err.message,
        );
        await vi.advanceTimersByTimeAsync(REPLICA_CHECK_DB_OPEN_TIMEOUT_MS);

        expect(await outcome).toBe('the replica check database did not open in time');
    });
});

describe('a device no check ever wrote to', () => {
    it('is known to hold nothing, so housekeeping need not create the database', async () => {
        await new Promise<void>((resolve, reject) => {
            const deleting = indexedDB.deleteDatabase('gtd-replica-check');
            deleting.onsuccess = () => resolve();
            deleting.onerror = () => reject(deleting.error);
        });

        expect(await mayHoldReplicaCheckData()).toBe(false);

        await keepReplacedRows([replaced()]);
        expect(await mayHoldReplicaCheckData()).toBe(true);
    });
});
