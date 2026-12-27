import dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    clearAllAccounts,
    getActiveAccount,
    getAllAccounts,
    getIntendedActiveAccount,
    getLoggedInAccounts,
    getLoggedInUserIds,
    pivotActiveAccount,
    recoverInterruptedPivot,
    removeAccount,
    removeAccountAndData,
    removeAllAccountsAndData,
    setActiveAccount,
    upsertAccount,
    wipeUserData,
    writeIfAccountOnDevice,
} from '../db/accountHelpers';
import { resetAccountChoicesForTests, whilePivoting } from '../db/activeAccountChoice';
import { SYNC_APPLY_LOCK } from '../db/crossContextLock';
import { keepReplacedRows, readReplacedRows, readReplicaCheckState, wipeReplicaCheckData, writeReplicaCheckState } from '../db/replicaCheckStore';
import { briefLengthCacheKey, getCachedBriefLength, setCachedBriefLength } from '../lib/briefDisplayLength';
import type { MyDB, StoredAccount, StoredItem, StoredPerson, StoredRoutine, StoredWorkContext, SyncOperation } from '../types/MyDB';
import { installBrowserGlobals, store } from './browserStorageStubs';
import { deferred } from './deferred';
import { installQueueingLocks, uninstallLocks } from './fakeWebLocks';
import { openTestDB } from './openTestDB';

function makeAccount(id: string, addedAt: number, overrides: Partial<StoredAccount> = {}): StoredAccount {
    return {
        id,
        email: `${id}@example.com`,
        name: `User ${id}`,
        image: null,
        provider: 'google',
        addedAt,
        ...overrides,
    };
}

let db: IDBPDatabase<MyDB>;

beforeEach(async () => {
    db = await openTestDB();
});

afterEach(() => {
    db.close();
    resetAccountChoicesForTests();
});

// ── upsertAccount ─────────────────────────────────────────────────────────────

describe('upsertAccount', () => {
    it('inserts a new account', async () => {
        const account = makeAccount('u1', 1000);
        await upsertAccount(account, db);

        const stored = await db.get('accounts', 'u1');
        expect(stored).toEqual(account);
    });

    it('overwrites an existing account with the same id', async () => {
        await upsertAccount(makeAccount('u1', 1000), db);
        const updated = makeAccount('u1', 1000, { name: 'Updated Name' });
        await upsertAccount(updated, db);

        const stored = await db.get('accounts', 'u1');
        expect(stored?.name).toBe('Updated Name');

        const all = await db.getAll('accounts');
        expect(all).toHaveLength(1);
    });

    it('reconciles a same-email row under a new id instead of throwing ConstraintError', async () => {
        // Re-login where the email now maps to a different userId. The store is keyed by `id` but
        // `email` is uniquely indexed — a plain put would throw ConstraintError. upsertAccount must
        // replace the stale-id row so the same email never collides across two primary keys.
        await upsertAccount(makeAccount('old-id', 1000, { email: 'same@example.com' }), db);
        await upsertAccount(makeAccount('new-id', 2000, { email: 'same@example.com' }), db);

        expect(await db.get('accounts', 'old-id')).toBeUndefined();
        expect((await db.get('accounts', 'new-id'))?.email).toBe('same@example.com');

        const all = await db.getAll('accounts');
        expect(all).toHaveLength(1);
    });

    it('leaves a different-email account untouched when upserting a new account', async () => {
        await upsertAccount(makeAccount('u1', 1000, { email: 'a@example.com' }), db);
        await upsertAccount(makeAccount('u2', 2000, { email: 'b@example.com' }), db);

        const all = await getAllAccounts(db);
        expect(all.map((a) => a.id)).toEqual(['u1', 'u2']);
    });

    it('does not repoint activeAccount when reconciling a same-email row (caller owns that)', async () => {
        // Documents the deliberate single-responsibility boundary: reconciling the stale-id row leaves
        // the activeAccount pointer dangling at the old id; the re-login caller's setActiveAccount is
        // what re-points it. getActiveAccount returns undefined in the interim (pointer → deleted row).
        await upsertAccount(makeAccount('old-id', 1000, { email: 'same@example.com' }), db);
        await setActiveAccount('old-id', db);

        await upsertAccount(makeAccount('new-id', 2000, { email: 'same@example.com' }), db);

        expect(await db.get('activeAccount', 'active')).toEqual({ userId: 'old-id' });
        expect(await getActiveAccount(db)).toBeUndefined();
    });
});

// ── setActiveAccount / getActiveAccount ───────────────────────────────────────

describe('setActiveAccount / getActiveAccount', () => {
    it('returns undefined when no active account is set', async () => {
        expect(await getActiveAccount(db)).toBeUndefined();
    });

    it('returns the account matching the active userId', async () => {
        const account = makeAccount('u1', 1000);
        await upsertAccount(account, db);
        await setActiveAccount('u1', db);

        const active = await getActiveAccount(db);
        expect(active).toEqual(account);
    });

    it('returns undefined when active points to a non-existent account', async () => {
        await setActiveAccount('ghost', db);
        expect(await getActiveAccount(db)).toBeUndefined();
    });
});

describe('a sync pass pivoting the active account', () => {
    const recordedBeforePivot = async () => (await db.get('activeAccount', 'beforePivot'))?.userId;

    beforeEach(async () => {
        await upsertAccount(makeAccount('alice', 1000), db);
        await upsertAccount(makeAccount('bob', 2000), db);
        await setActiveAccount('alice', db);
    });

    it('points the device at the account being synced and records the one the user is on', async () => {
        await pivotActiveAccount(db, { toUserId: 'bob', fromUserId: 'alice' });

        expect((await getActiveAccount(db))?.id).toBe('bob');
        expect(await recordedBeforePivot()).toBe('alice');
    });

    it('records nothing when the pass syncs the account the user is on', async () => {
        await pivotActiveAccount(db, { toUserId: 'alice', fromUserId: 'alice' });

        expect(await recordedBeforePivot()).toBeUndefined();
    });

    it('keeps the record of an older pass still in flight: that one names the user’s account', async () => {
        await pivotActiveAccount(db, { toUserId: 'bob', fromUserId: 'alice' });
        await pivotActiveAccount(db, { toUserId: 'alice', fromUserId: 'bob' });

        expect(await recordedBeforePivot()).toBe('alice');
    });

    it('each pivot of a pass moves the record’s target along, so it stays believed while the pass moves on', async () => {
        await upsertAccount(makeAccount('carol', 3000), db);
        await pivotActiveAccount(db, { toUserId: 'bob', fromUserId: 'alice' });
        await pivotActiveAccount(db, { toUserId: 'carol', fromUserId: 'bob' });

        expect(await db.get('activeAccount', 'beforePivot')).toEqual({ userId: 'alice', toUserId: 'carol' });
    });

    // The pointer was moved by something that knows nothing of the record (an older build): the
    // record describes a pivot that is over.
    it('a record whose target the pointer has left does not outrank the pass that pivots now', async () => {
        await setActiveAccount('bob', db);
        await db.put('activeAccount', { userId: 'alice', toUserId: 'carol' }, 'beforePivot');

        await pivotActiveAccount(db, { toUserId: 'alice', fromUserId: 'bob' });

        expect(await db.get('activeAccount', 'beforePivot')).toEqual({ userId: 'bob', toUserId: 'alice' });
    });

    it('a pass that ends, or a pick by the user, ends the record', async () => {
        await pivotActiveAccount(db, { toUserId: 'bob', fromUserId: 'alice' });
        await setActiveAccount('alice', db);

        expect(await recordedBeforePivot()).toBeUndefined();
    });

    describe('the page died mid-pass', () => {
        it('the next start puts the user’s account back and drops the record', async () => {
            await pivotActiveAccount(db, { toUserId: 'bob', fromUserId: 'alice' });

            expect(await recoverInterruptedPivot(db)).toBe(true);

            expect((await getActiveAccount(db))?.id).toBe('alice');
            expect(await recordedBeforePivot()).toBeUndefined();
        });

        it('a start with no record changes nothing', async () => {
            await setActiveAccount('bob', db);

            expect(await recoverInterruptedPivot(db)).toBe(false);

            expect((await getActiveAccount(db))?.id).toBe('bob');
        });

        it('an account that left the device meanwhile is not brought back', async () => {
            await pivotActiveAccount(db, { toUserId: 'bob', fromUserId: 'alice' });
            await db.delete('accounts', 'alice');

            expect(await recoverInterruptedPivot(db)).toBe(false);

            expect((await getActiveAccount(db))?.id).toBe('bob');
            expect(await recordedBeforePivot()).toBeUndefined();
        });

        // A phone app killed mid-pass is reopened hours or days later: age says nothing.
        it('however long ago the page died', async () => {
            await pivotActiveAccount(db, { toUserId: 'bob', fromUserId: 'alice' });
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(dayjs().add(30, 'day').toDate());

            expect(await recoverInterruptedPivot(db)).toBe(true);

            vi.useRealTimers();
            expect((await getActiveAccount(db))?.id).toBe('alice');
        });

        // A build rolled back and forward again: the older build knows nothing of the record and
        // leaves it lying while it moves the pointer — back at the end of its own passes, or on at
        // a switch by the user.
        it('a record whose target the pointer has left is dropped without moving the device', async () => {
            await upsertAccount(makeAccount('carol', 3000), db);
            await db.put('activeAccount', { userId: 'carol' }, 'active');
            await db.put('activeAccount', { userId: 'alice', toUserId: 'bob' }, 'beforePivot');

            expect(await recoverInterruptedPivot(db)).toBe(false);

            expect((await getActiveAccount(db))?.id).toBe('carol');
            expect(await recordedBeforePivot()).toBeUndefined();
        });

        it('a record that names no target is not believed', async () => {
            await db.put('activeAccount', { userId: 'bob' }, 'active');
            await db.put('activeAccount', { userId: 'alice' }, 'beforePivot');

            expect(await recoverInterruptedPivot(db)).toBe(false);

            expect((await getActiveAccount(db))?.id).toBe('bob');
        });

        it('removing the recorded account removes the record with it', async () => {
            await pivotActiveAccount(db, { toUserId: 'bob', fromUserId: 'alice' });
            await removeAccount('alice', db);

            expect(await recordedBeforePivot()).toBeUndefined();
            expect((await getActiveAccount(db))?.id).toBe('bob');
        });

        it('clearing every account clears the record', async () => {
            await pivotActiveAccount(db, { toUserId: 'bob', fromUserId: 'alice' });
            await clearAllAccounts(db);

            expect(await recordedBeforePivot()).toBeUndefined();
        });
    });
});

// ── getAllAccounts ─────────────────────────────────────────────────────────────

describe('getAllAccounts', () => {
    it('returns empty array when no accounts exist', async () => {
        expect(await getAllAccounts(db)).toEqual([]);
    });

    it('returns accounts sorted by addedAt ascending', async () => {
        await upsertAccount(makeAccount('u2', 2000), db);
        await upsertAccount(makeAccount('u1', 1000), db);
        await upsertAccount(makeAccount('u3', 3000), db);

        const all = await getAllAccounts(db);
        expect(all.map((a) => a.id)).toEqual(['u1', 'u2', 'u3']);
    });
});

// ── removeAccount ─────────────────────────────────────────────────────────────

describe('removeAccount', () => {
    it('deletes the account from the store', async () => {
        await upsertAccount(makeAccount('u1', 1000), db);
        await removeAccount('u1', db);

        expect(await db.get('accounts', 'u1')).toBeUndefined();
    });

    it('clears active account when the removed account was active', async () => {
        await upsertAccount(makeAccount('u1', 1000), db);
        await setActiveAccount('u1', db);
        await removeAccount('u1', db);

        expect(await getActiveAccount(db)).toBeUndefined();
    });

    it('preserves active account when a different account is removed', async () => {
        await upsertAccount(makeAccount('u1', 1000), db);
        await upsertAccount(makeAccount('u2', 2000), db);
        await setActiveAccount('u1', db);
        await removeAccount('u2', db);

        const active = await getActiveAccount(db);
        expect(active?.id).toBe('u1');
    });
});

// ── clearAllAccounts ──────────────────────────────────────────────────────────

describe('clearAllAccounts', () => {
    it('removes all accounts and clears active account', async () => {
        await upsertAccount(makeAccount('u1', 1000), db);
        await upsertAccount(makeAccount('u2', 2000), db);
        await setActiveAccount('u1', db);

        await clearAllAccounts(db);

        expect(await getAllAccounts(db)).toEqual([]);
        expect(await getActiveAccount(db)).toBeUndefined();
    });
});

// ── getLoggedInAccounts / getLoggedInUserIds ─────────────────────────────────

describe('getLoggedInAccounts', () => {
    it('returns every account in oldest-added order', async () => {
        await upsertAccount(makeAccount('u2', 2000), db);
        await upsertAccount(makeAccount('u1', 1000), db);

        const accounts = await getLoggedInAccounts(db);
        expect(accounts.map((a) => a.id)).toEqual(['u1', 'u2']);
    });

    it('returns an empty array when no accounts exist', async () => {
        expect(await getLoggedInAccounts(db)).toEqual([]);
    });
});

describe('getLoggedInUserIds', () => {
    it('returns every user id in oldest-added order', async () => {
        await upsertAccount(makeAccount('u2', 2000), db);
        await upsertAccount(makeAccount('u1', 1000), db);

        expect(await getLoggedInUserIds(db)).toEqual(['u1', 'u2']);
    });

    it('returns an empty array when no accounts exist', async () => {
        expect(await getLoggedInUserIds(db)).toEqual([]);
    });
});

// ── wipeUserData ──────────────────────────────────────────────────────────────

function makeItem(id: string, userId: string): StoredItem {
    return {
        _id: id,
        userId,
        status: 'inbox',
        title: `item-${id}`,
        createdTs: '2026-01-01T00:00:00.000Z',
        updatedTs: '2026-01-01T00:00:00.000Z',
    };
}

function makeRoutine(id: string, userId: string): StoredRoutine {
    return {
        _id: id,
        userId,
        title: `routine-${id}`,
        routineType: 'nextAction',
        rrule: 'FREQ=DAILY',
        template: {},
        active: true,
        createdTs: '2026-01-01T00:00:00.000Z',
        updatedTs: '2026-01-01T00:00:00.000Z',
    };
}

function makePerson(id: string, userId: string): StoredPerson {
    return {
        _id: id,
        userId,
        name: `person-${id}`,
        createdTs: '2026-01-01T00:00:00.000Z',
        updatedTs: '2026-01-01T00:00:00.000Z',
    };
}

function makeWorkContext(id: string, userId: string): StoredWorkContext {
    return {
        _id: id,
        userId,
        name: `ctx-${id}`,
        createdTs: '2026-01-01T00:00:00.000Z',
        updatedTs: '2026-01-01T00:00:00.000Z',
    };
}

function makeSyncOp(userId: string, entityId: string): Omit<SyncOperation, 'id'> {
    return {
        userId,
        entityType: 'item',
        entityId,
        opType: 'create',
        queuedAt: '2026-01-01T00:00:00.000Z',
        snapshot: makeItem(entityId, userId),
    };
}

async function seedTwoUsersData() {
    // user A
    await db.put('items', makeItem('itemA1', 'userA'));
    await db.put('items', makeItem('itemA2', 'userA'));
    await db.put('routines', makeRoutine('rA1', 'userA'));
    await db.put('people', makePerson('pA1', 'userA'));
    await db.put('workContexts', makeWorkContext('cA1', 'userA'));
    await db.put('syncCursors', { userId: 'userA', lastSyncedTs: '2026-01-01T00:00:00.000Z', lastSyncedId: '' });
    await db.add('syncOperations', makeSyncOp('userA', 'itemA1') as SyncOperation);
    await db.add('syncOperations', makeSyncOp('userA', 'itemA2') as SyncOperation);
    // user B (must survive the wipe of A)
    await db.put('items', makeItem('itemB1', 'userB'));
    await db.put('routines', makeRoutine('rB1', 'userB'));
    await db.put('people', makePerson('pB1', 'userB'));
    await db.put('workContexts', makeWorkContext('cB1', 'userB'));
    await db.put('syncCursors', { userId: 'userB', lastSyncedTs: '2026-01-02T00:00:00.000Z', lastSyncedId: '' });
    await db.add('syncOperations', makeSyncOp('userB', 'itemB1') as SyncOperation);
    // device meta — must never be touched
    await db.put('deviceMeta', { _id: 'local', deviceId: 'device-1', flushingTs: null });
}

describe('wipeUserData', () => {
    it('removes the target user rows from items/routines/people/workContexts', async () => {
        await seedTwoUsersData();
        await wipeUserData('userA', db);

        expect(await db.getAllFromIndex('items', 'userId', 'userA')).toEqual([]);
        expect(await db.getAllFromIndex('routines', 'userId', 'userA')).toEqual([]);
        expect(await db.getAllFromIndex('people', 'userId', 'userA')).toEqual([]);
        expect(await db.getAllFromIndex('workContexts', 'userId', 'userA')).toEqual([]);
    });

    it('preserves the other user rows untouched', async () => {
        await seedTwoUsersData();
        await wipeUserData('userA', db);

        expect((await db.getAllFromIndex('items', 'userId', 'userB')).map((i) => i._id)).toEqual(['itemB1']);
        expect((await db.getAllFromIndex('routines', 'userId', 'userB')).map((r) => r._id)).toEqual(['rB1']);
        expect((await db.getAllFromIndex('people', 'userId', 'userB')).map((p) => p._id)).toEqual(['pB1']);
        expect((await db.getAllFromIndex('workContexts', 'userId', 'userB')).map((c) => c._id)).toEqual(['cB1']);
    });

    it('forgets the user’s cached default brief length and keeps the other account’s', async () => {
        installBrowserGlobals();
        try {
            setCachedBriefLength('userA', 'short');
            setCachedBriefLength('userB', 'detailed');
            await wipeUserData('userA', db);
            expect(store.has(briefLengthCacheKey('userA'))).toBe(false);
            expect(getCachedBriefLength('userB')).toBe('detailed');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('deletes only the target user row from syncCursors', async () => {
        await seedTwoUsersData();
        await wipeUserData('userA', db);

        expect(await db.get('syncCursors', 'userA')).toBeUndefined();
        expect(await db.get('syncCursors', 'userB')).toEqual({ userId: 'userB', lastSyncedTs: '2026-01-02T00:00:00.000Z', lastSyncedId: '' });
    });

    it('drops only the target user rows from syncOperations', async () => {
        await seedTwoUsersData();
        await wipeUserData('userA', db);

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(1);
        expect(ops[0]?.userId).toBe('userB');
        expect(ops[0]?.entityId).toBe('itemB1');
    });

    it("drops only the target user's stored calendar list", async () => {
        await db.put('calendarOptions', { userId: 'userA', accountEmail: 'a@example.com', options: [], fetchedTs: '2026-01-01T00:00:00.000Z' });
        await db.put('calendarOptions', { userId: 'userB', accountEmail: 'b@example.com', options: [], fetchedTs: '2026-01-01T00:00:00.000Z' });

        await wipeUserData('userA', db);

        expect(await db.get('calendarOptions', 'userA')).toBeUndefined();
        expect(await db.get('calendarOptions', 'userB')).toBeDefined();
    });

    it('preserves deviceMeta', async () => {
        await seedTwoUsersData();
        await wipeUserData('userA', db);

        expect(await db.get('deviceMeta', 'local')).toEqual({ _id: 'local', deviceId: 'device-1', flushingTs: null });
    });

    it('preserves the accounts directory', async () => {
        // wipeUserData is the entity-data wipe; account directory teardown is the caller's job.
        await upsertAccount(makeAccount('userA', 1000), db);
        await upsertAccount(makeAccount('userB', 2000), db);
        await seedTwoUsersData();

        await wipeUserData('userA', db);

        const accounts = await getAllAccounts(db);
        expect(accounts.map((a) => a.id)).toEqual(['userA', 'userB']);
    });

    it('is a no-op for an unknown userId', async () => {
        await seedTwoUsersData();
        await wipeUserData('ghost', db);

        // Every previously-seeded row is still there.
        expect(await db.getAllFromIndex('items', 'userId', 'userA')).toHaveLength(2);
        expect(await db.getAllFromIndex('items', 'userId', 'userB')).toHaveLength(1);
        expect(await db.get('syncCursors', 'userA')).toBeDefined();
        expect(await db.get('syncCursors', 'userB')).toBeDefined();
        expect(await db.getAll('syncOperations')).toHaveLength(3);
    });
});

// A wipe must not interleave with a pull applying in another tab or the Service Worker: under the
// same cross-context lock the pull lands wholly before the wipe, or after it and finds no account.
describe('removeAccountAndData / removeAllAccountsAndData', () => {
    afterEach(() => {
        uninstallLocks();
    });

    async function seedTwoAccounts() {
        await upsertAccount(makeAccount('userA', 1), db);
        await upsertAccount(makeAccount('userB', 2), db);
        await setActiveAccount('userA', db);
        await db.put('items', makeItem('a1', 'userA'));
        await db.put('items', makeItem('b1', 'userB'));
        await db.put('syncCursors', { userId: 'userA', lastSyncedTs: '2026-01-01T00:00:00.000Z', lastSyncedId: '' });
    }

    it('removes one account and its rows under the sync apply lock, leaving the other account alone', async () => {
        const lockNames = installQueueingLocks();
        await seedTwoAccounts();

        await removeAccountAndData('userA', db);

        expect(lockNames).toContain(SYNC_APPLY_LOCK);
        expect(await db.get('accounts', 'userA')).toBeUndefined();
        expect(await db.get('items', 'a1')).toBeUndefined();
        expect(await db.get('syncCursors', 'userA')).toBeUndefined();
        expect(await getActiveAccount(db)).toBeUndefined();
        expect(await db.get('items', 'b1')).toBeDefined();
    });

    it('removes every account and its rows under the sync apply lock', async () => {
        const lockNames = installQueueingLocks();
        await seedTwoAccounts();

        await removeAllAccountsAndData(db);

        expect(lockNames).toContain(SYNC_APPLY_LOCK);
        expect(await db.getAll('accounts')).toEqual([]);
        expect(await db.getAll('items')).toEqual([]);
        expect(await getActiveAccount(db)).toBeUndefined();
    });
});

// Background writers (the routine materialize pass) run late in a sync pass, after a sign-out in the
// same or another tab may already have wiped the account.
describe('writeIfAccountOnDevice', () => {
    afterEach(() => {
        uninstallLocks();
    });

    it('runs the write under the sync apply lock while the account is on the device', async () => {
        const lockNames = installQueueingLocks();
        await upsertAccount(makeAccount('userA', 1), db);
        const write = vi.fn(async () => {});

        await writeIfAccountOnDevice(db, 'userA', write);

        expect(write).toHaveBeenCalledOnce();
        expect(lockNames).toContain(SYNC_APPLY_LOCK);
    });

    it('skips the write for an account no longer on the device', async () => {
        const write = vi.fn(async () => {});

        await writeIfAccountOnDevice(db, 'userA', write);

        expect(write).not.toHaveBeenCalled();
    });

    it('holds a removal requested mid-write until the write finishes, so the wipe also takes its rows', async () => {
        const lockNames = installQueueingLocks();
        await upsertAccount(makeAccount('userA', 1), db);
        const { promise: writeMayFinish, resolve: finishWrite } = deferred();
        const writing = writeIfAccountOnDevice(db, 'userA', async () => {
            await writeMayFinish;
            await db.put('items', makeItem('late', 'userA'));
        });

        const removing = removeAccountAndData('userA', db);
        // The removal is queued behind the write's hold on the apply lock before the write is let go.
        await vi.waitFor(() => expect(lockNames.filter((name) => name === SYNC_APPLY_LOCK)).toHaveLength(2));
        finishWrite();
        await Promise.all([writing, removing]);

        expect(await db.get('items', 'late')).toBeUndefined();
        expect(await db.get('accounts', 'userA')).toBeUndefined();
    });
});

// ── getIntendedActiveAccount ──────────────────────────────────────────────────

describe('getIntendedActiveAccount', () => {
    async function seedTwoAccountsStoredOn(storedUserId: string) {
        await upsertAccount(makeAccount('user-a', 1000), db);
        await upsertAccount(makeAccount('user-b', 2000), db);
        await setActiveAccount(storedUserId, db);
    }

    /** Reads the intended account while a pass that started on `startingUserId` is in flight. */
    function readDuringPassStartedOn(startingUserId: string, beforeRead: () => Promise<void> = async () => undefined) {
        return whilePivoting(startingUserId, async () => {
            await beforeRead();
            return getIntendedActiveAccount(db);
        });
    }

    it('is the stored account when no pass is pivoting', async () => {
        await seedTwoAccountsStoredOn('user-b');

        expect((await getIntendedActiveAccount(db))?.id).toBe('user-b');
    });

    it('is the account the pass started on while it has IDB pivoted to another', async () => {
        await seedTwoAccountsStoredOn('user-b');

        expect((await readDuringPassStartedOn('user-a'))?.id).toBe('user-a');
    });

    // The pointer is shared by every tab, the list of pivots in flight is not: a pass in another
    // tab leaves this page with a pointer on the account being synced and no pivot of its own.
    describe('while a pass in ANOTHER tab has the pointer on another account', () => {
        const pivotedElsewhereTo = (toUserId: string) => db.put('activeAccount', { userId: 'user-a', toUserId }, 'beforePivot');

        it('is the account that pass left: the one the user is on', async () => {
            await seedTwoAccountsStoredOn('user-b');
            await pivotedElsewhereTo('user-b');

            expect((await getIntendedActiveAccount(db))?.id).toBe('user-a');
        });

        it('this page’s own pass counts first: it knows where it started', async () => {
            await seedTwoAccountsStoredOn('user-b');
            await pivotedElsewhereTo('user-b');

            expect((await readDuringPassStartedOn('user-b'))?.id).toBe('user-b');
        });

        it('a record whose target the pointer has left is not believed: the pointer stands', async () => {
            await seedTwoAccountsStoredOn('user-b');
            await pivotedElsewhereTo('user-c');

            expect((await getIntendedActiveAccount(db))?.id).toBe('user-b');
        });

        it('a record naming an account that left the device is not followed', async () => {
            await seedTwoAccountsStoredOn('user-b');
            await pivotedElsewhereTo('user-b');
            await db.delete('accounts', 'user-a');

            expect((await getIntendedActiveAccount(db))?.id).toBe('user-b');
        });
    });

    it('falls back to the stored account when the intended one was removed mid-pass', async () => {
        await seedTwoAccountsStoredOn('user-b');

        const intended = await readDuringPassStartedOn('user-a', () => db.delete('accounts', 'user-a'));

        expect(intended?.id).toBe('user-b');
    });
});

// The replica check keeps the copies it replaced in a database of its own (replicaCheckStore.ts).
// They hold the account's content, so they leave the device with it — on sign-out and on evaporation.
describe('wipeUserData — what the replica check kept', () => {
    const kept = (userId: string) => ({
        userId,
        entityType: 'item',
        entityId: `item-of-${userId}`,
        replacedAt: '2026-12-26T10:00:00.000Z',
        reason: 'stale' as const,
        row: { title: 'kept copy' },
    });
    const state = (userId: string) => ({ userId, lastCheckedAt: '2026-12-26T10:00:00.000Z', lastOutcome: 'verified' as const, rowsRepaired: 0, repairs: [] });

    beforeEach(async () => {
        await wipeReplicaCheckData();
        await keepReplacedRows([kept('userA'), kept('userB')]);
        await writeReplicaCheckState(state('userA'));
        await writeReplicaCheckState(state('userB'));
    });

    it('removes the account’s kept copies and check state, and leaves another account’s', async () => {
        await wipeUserData('userA', db);

        expect(await readReplacedRows('userA')).toEqual([]);
        expect(await readReplicaCheckState('userA')).toBeUndefined();
        expect(await readReplacedRows('userB')).toHaveLength(1);
        expect(await readReplicaCheckState('userB')).toBeDefined();
    });

    it('removeAllAccountsAndData removes every account’s', async () => {
        await upsertAccount({ id: 'userA', email: 'a@example.com', name: 'A', image: null, provider: 'google', addedAt: 1 }, db);
        await upsertAccount({ id: 'userB', email: 'b@example.com', name: 'B', image: null, provider: 'google', addedAt: 2 }, db);

        await removeAllAccountsAndData(db);

        expect(await readReplacedRows('userA')).toEqual([]);
        expect(await readReplacedRows('userB')).toEqual([]);
    });
});
