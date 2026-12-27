import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));

import dayjs from 'dayjs';
import { fetchSyncOps, pushSyncOps } from '#api/syncClient';
import { flushQueueForSessionUser } from '../db/backgroundSync';
import { __queueOpWithoutRowForTests as queueSyncOp } from '../db/localWrite';
import { flushSyncQueue, pullFromServer } from '../db/syncHelpers';
import { ENTITY_STORE_BY_TYPE } from '../lib/entityStores';
import type { EntityType, MyDB, StoredItem, StoredRoutine } from '../types/MyDB';
import { openTestDB } from './openTestDB';

// A device whose clock runs fast stamps its edits in the future. The server stores them under its
// own time, but the local row kept the future stamp — and then rejected every later edit from
// elsewhere under last-write-wins until its clock was passed. The push answer now names such rows
// with the stored value (`restamped`), and the flush adopts it.

const USER_ID = 'user-1';
// Within the 5 minutes the poisoned-watermark escape tolerates: ordinary skew, which nothing else heals.
const SERVER_NOW = dayjs();
const STORED_TS = SERVER_NOW.toISOString();
const FAST_CLOCK_TS = SERVER_NOW.add(3, 'minute').toISOString();
const LATER_FAST_CLOCK_TS = SERVER_NOW.add(4, 'minute').toISOString();
const LATER_STORED_TS = SERVER_NOW.add(5, 'second').toISOString();

let db: IDBPDatabase<MyDB>;

function makeItem(id: string, updatedTs: string, overrides: Partial<StoredItem> = {}): StoredItem {
    return { _id: id, userId: USER_ID, status: 'inbox', title: 'Written on a fast clock', createdTs: '2025-01-01T00:00:00.000Z', updatedTs, ...overrides };
}

/** A local edit the way the app makes one: the row and its queued op carry the same snapshot. */
async function editItemLocally(item: StoredItem): Promise<void> {
    await db.put('items', item);
    await db.add('syncOperations', {
        userId: item.userId,
        opType: 'update',
        entityType: 'item',
        entityId: item._id,
        queuedAt: dayjs().toISOString(),
        snapshot: item,
    });
}

const restampedItem = (entityId: string, pushedUpdatedTs = FAST_CLOCK_TS) => ({ entityType: 'item' as const, entityId, pushedUpdatedTs, updatedTs: STORED_TS });

beforeEach(async () => {
    db = await openTestDB();
    await db.put('deviceMeta', { _id: 'local', deviceId: 'device-test', flushingTs: null });
    await db.put('syncCursors', { userId: USER_ID, lastSyncedTs: '1970-01-01T00:00:00.000Z', lastSyncedId: '' });
    await db.put('accounts', { id: USER_ID, email: 'u@example.com', name: 'U', image: null, provider: 'google', addedAt: 1 });
    await db.put('activeAccount', { userId: USER_ID }, 'active');
});

afterEach(() => {
    vi.clearAllMocks();
    vi.mocked(pushSyncOps).mockResolvedValue([]);
    db.close();
});

describe('flush — adopting the updatedTs the server stored', () => {
    it('gives the local row the stored updatedTs when the server clamped the pushed one', async () => {
        await editItemLocally(makeItem('fast', FAST_CLOCK_TS));
        vi.mocked(pushSyncOps).mockResolvedValueOnce([restampedItem('fast')]);

        await flushSyncQueue(db);

        expect(await db.get('items', 'fast')).toEqual(makeItem('fast', STORED_TS));
        expect(await db.getAll('syncOperations')).toEqual([]);
    });

    it('then accepts a later edit from another device that the future stamp would have rejected', async () => {
        await editItemLocally(makeItem('fast', FAST_CLOCK_TS));
        vi.mocked(pushSyncOps).mockResolvedValueOnce([restampedItem('fast')]);
        await flushSyncQueue(db);
        const editedElsewhereTs = SERVER_NOW.add(1, 'minute').toISOString();
        vi.mocked(fetchSyncOps).mockResolvedValueOnce({
            ops: [
                {
                    entityType: 'item',
                    entityId: 'fast',
                    opType: 'update',
                    snapshot: {
                        _id: 'fast',
                        user: USER_ID,
                        status: 'inbox',
                        title: 'Edited elsewhere',
                        createdTs: '2025-01-01T00:00:00.000Z',
                        updatedTs: editedElsewhereTs,
                    },
                },
            ],
            serverTs: editedElsewhereTs,
            serverId: 'op-elsewhere',
        });

        await pullFromServer(db, USER_ID);

        expect((await db.get('items', 'fast'))?.title).toBe('Edited elsewhere');
    });

    it('leaves a row edited again since the push: it no longer carries the pushed timestamp', async () => {
        await editItemLocally(makeItem('fast', FAST_CLOCK_TS));
        const editedAgain = makeItem('fast', LATER_FAST_CLOCK_TS, { title: 'Edited again while the push was in flight' });
        vi.mocked(pushSyncOps).mockImplementationOnce(async () => {
            await editItemLocally(editedAgain);
            return [restampedItem('fast')];
        });
        vi.mocked(pushSyncOps).mockResolvedValueOnce([]);

        await flushSyncQueue(db);

        expect(await db.get('items', 'fast')).toEqual(editedAgain);
    });

    it('adopts the stored updatedTs of the later edit once that edit is pushed and clamped too', async () => {
        await editItemLocally(makeItem('fast', FAST_CLOCK_TS));
        const editedAgain = makeItem('fast', LATER_FAST_CLOCK_TS, { title: 'Edited again' });
        vi.mocked(pushSyncOps).mockImplementationOnce(async () => {
            await editItemLocally(editedAgain);
            return [restampedItem('fast')];
        });
        vi.mocked(pushSyncOps).mockResolvedValueOnce([{ ...restampedItem('fast', LATER_FAST_CLOCK_TS), updatedTs: LATER_STORED_TS }]);

        await flushSyncQueue(db);

        expect(await db.get('items', 'fast')).toEqual({ ...editedAgain, updatedTs: LATER_STORED_TS });
    });

    it('adopts per row when one batch carried several clamped rows of different entity types', async () => {
        await editItemLocally(makeItem('fast-item', FAST_CLOCK_TS));
        const routine = {
            _id: 'fast-routine',
            userId: USER_ID,
            title: 'Weekly',
            triggerMode: 'fixedSchedule',
            template: {},
            active: true,
            createdTs: '2025-01-01T00:00:00.000Z',
            updatedTs: FAST_CLOCK_TS,
        } as unknown as StoredRoutine;
        await db.put('routines', routine);
        await db.add('syncOperations', {
            userId: USER_ID,
            opType: 'update',
            entityType: 'routine',
            entityId: routine._id,
            queuedAt: dayjs().toISOString(),
            snapshot: routine,
        });
        vi.mocked(pushSyncOps).mockResolvedValueOnce([
            restampedItem('fast-item'),
            { entityType: 'routine', entityId: 'fast-routine', pushedUpdatedTs: FAST_CLOCK_TS, updatedTs: STORED_TS },
        ]);

        await flushSyncQueue(db);

        expect((await db.get('items', 'fast-item'))?.updatedTs).toBe(STORED_TS);
        expect((await db.get('routines', 'fast-routine'))?.updatedTs).toBe(STORED_TS);
    });

    it('changes nothing on the adopted row but its timestamp', async () => {
        const fast = makeItem('fast', FAST_CLOCK_TS, { notes: 'kept', status: 'nextAction' });
        await editItemLocally(fast);
        vi.mocked(pushSyncOps).mockResolvedValueOnce([restampedItem('fast')]);

        await flushSyncQueue(db);

        expect(await db.get('items', 'fast')).toEqual({ ...fast, updatedTs: STORED_TS });
    });

    it('leaves a pushed row the answer does not name exactly as it was', async () => {
        const onTime = makeItem('on-time', '2025-06-01T00:00:00.000Z');
        await editItemLocally(makeItem('fast', FAST_CLOCK_TS));
        await editItemLocally(onTime);
        vi.mocked(pushSyncOps).mockResolvedValueOnce([restampedItem('fast')]);

        await flushSyncQueue(db);

        expect(await db.get('items', 'on-time')).toEqual(onTime);
    });

    it('ignores a named row this batch did not push', async () => {
        const notPushed = makeItem('not-pushed', FAST_CLOCK_TS);
        await db.put('items', notPushed);
        await editItemLocally(makeItem('fast', FAST_CLOCK_TS));
        vi.mocked(pushSyncOps).mockResolvedValueOnce([restampedItem('not-pushed'), restampedItem('fast')]);

        await flushSyncQueue(db);

        expect(await db.get('items', 'not-pushed')).toEqual(notPushed);
    });

    it('ignores a named row that belongs to another account, even when an op of this batch names its id', async () => {
        const otherAccounts = makeItem('other-account', FAST_CLOCK_TS, { userId: 'user-2' });
        await db.put('items', otherAccounts);
        await db.add('syncOperations', {
            userId: USER_ID,
            opType: 'update',
            entityType: 'item',
            entityId: 'other-account',
            queuedAt: dayjs().toISOString(),
            snapshot: null,
        });
        vi.mocked(pushSyncOps).mockResolvedValueOnce([restampedItem('other-account')]);

        await flushSyncQueue(db);

        expect(await db.get('items', 'other-account')).toEqual(otherAccounts);
    });

    // The server only ever restamps DOWN (it clamps a future timestamp to its clock). An answer
    // naming a higher one is not something this build understands; taking it would plant the very
    // future stamp the adoption exists to remove.
    it.each([
        ['higher than', dayjs(FAST_CLOCK_TS).add(1, 'minute').toISOString()],
        ['equal to', FAST_CLOCK_TS],
    ])('does not adopt a stored timestamp %s the pushed one', async (_relation, storedTs) => {
        const fast = makeItem('fast', FAST_CLOCK_TS);
        await editItemLocally(fast);
        vi.mocked(pushSyncOps).mockResolvedValueOnce([{ ...restampedItem('fast'), updatedTs: storedTs }]);

        await flushSyncQueue(db);

        expect(await db.get('items', 'fast')).toEqual(fast);
        expect(await db.getAll('syncOperations')).toEqual([]);
    });

    it('two ops for one row in one batch, both restamped: the row takes the stored timestamp of the one it still carries', async () => {
        const firstEdit = makeItem('fast', FAST_CLOCK_TS, { title: 'First edit' });
        const secondEdit = makeItem('fast', LATER_FAST_CLOCK_TS, { title: 'Second edit' });
        await editItemLocally(firstEdit);
        await editItemLocally(secondEdit);
        vi.mocked(pushSyncOps).mockResolvedValueOnce([restampedItem('fast', FAST_CLOCK_TS), restampedItem('fast', LATER_FAST_CLOCK_TS)]);

        await flushSyncQueue(db);

        expect(vi.mocked(pushSyncOps)).toHaveBeenCalledOnce();
        expect(await db.get('items', 'fast')).toEqual({ ...secondEdit, updatedTs: STORED_TS });
        expect(await db.getAll('syncOperations')).toEqual([]);
    });

    it('a create edited while its push is in flight: the merged create is pushed next and its stored timestamp adopted', async () => {
        const created = makeItem('fast', FAST_CLOCK_TS, { title: 'Created' });
        const edited = makeItem('fast', LATER_FAST_CLOCK_TS, { title: 'Edited while the create was in flight' });
        await db.put('items', created);
        await db.add('syncOperations', {
            userId: USER_ID,
            opType: 'create',
            entityType: 'item',
            entityId: 'fast',
            queuedAt: dayjs().toISOString(),
            snapshot: created,
        });
        vi.mocked(pushSyncOps).mockImplementationOnce(async () => {
            // The app's own path: the update folds into the queued create (see mergeUpdateIntoCreate).
            await db.put('items', edited);
            await queueSyncOp(db, { opType: 'update', entityType: 'item', entityId: 'fast', snapshot: edited, userId: USER_ID });
            return [restampedItem('fast', FAST_CLOCK_TS)];
        });
        vi.mocked(pushSyncOps).mockResolvedValue([{ ...restampedItem('fast', LATER_FAST_CLOCK_TS), updatedTs: LATER_STORED_TS }]);

        await flushSyncQueue(db);
        await flushSyncQueue(db);

        const pushedSnapshots = vi.mocked(pushSyncOps).mock.calls.flatMap(([, ops]) => ops.map((op) => `${op.opType}:${op.snapshot?.updatedTs}`));
        expect(pushedSnapshots).toEqual([`create:${FAST_CLOCK_TS}`, `create:${LATER_FAST_CLOCK_TS}`]);
        expect(await db.get('items', 'fast')).toEqual({ ...edited, updatedTs: LATER_STORED_TS });
        expect(await db.getAll('syncOperations')).toEqual([]);
    });

    it('the server’s echo of the push, pulled before the push answer arrives, does not stop the adoption', async () => {
        const fast = makeItem('fast', FAST_CLOCK_TS);
        await editItemLocally(fast);
        vi.mocked(fetchSyncOps).mockResolvedValueOnce({
            ops: [
                {
                    entityType: 'item',
                    entityId: 'fast',
                    opType: 'update',
                    snapshot: { _id: 'fast', user: USER_ID, status: 'inbox', title: fast.title, createdTs: fast.createdTs, updatedTs: STORED_TS },
                },
            ],
            serverTs: STORED_TS,
            serverId: 'op-echo',
        });
        vi.mocked(pushSyncOps).mockImplementationOnce(async () => {
            // Last-write-wins keeps the local row here: its future stamp is later than the echo's.
            await pullFromServer(db, USER_ID);
            return [restampedItem('fast')];
        });

        await flushSyncQueue(db);

        expect(await db.get('items', 'fast')).toEqual({ ...fast, updatedTs: STORED_TS });
    });

    describe('when the adoption cannot be written (storage full)', () => {
        // Spies on IndexedDB's own prototypes outlive a failing test unless restored here.
        const storageFaults: { mockRestore: () => void }[] = [];
        afterEach(() => {
            for (const fault of storageFaults.splice(0)) {
                fault.mockRestore();
            }
        });

        /** Every write to the items store fails, as it does once the origin is out of quota. */
        function failItemWrites() {
            const realPut = IDBObjectStore.prototype.put;
            const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
                this: IDBObjectStore,
                ...args: Parameters<IDBObjectStore['put']>
            ) {
                if (this.name === 'items') {
                    throw new DOMException('The quota has been exceeded', 'QuotaExceededError');
                }
                return realPut.apply(this, args);
            });
            storageFaults.push(fault);
        }

        async function pushClampedEdit() {
            const fast = makeItem('fast', FAST_CLOCK_TS);
            await editItemLocally(fast);
            vi.mocked(pushSyncOps).mockResolvedValueOnce([restampedItem('fast')]);
            return fast;
        }

        // The server has the edit. Keeping the op would push it again on every flush, forever —
        // jamming everything queued behind it and, later, re-sending a by-then stale snapshot.
        it('removes the acknowledged ops anyway, so the queue is not jammed and the edit is not sent again', async () => {
            await pushClampedEdit();
            failItemWrites();
            vi.spyOn(console, 'warn').mockImplementation(() => {});

            await flushSyncQueue(db);
            await flushSyncQueue(db);

            expect(await db.getAll('syncOperations')).toEqual([]);
            expect(vi.mocked(pushSyncOps)).toHaveBeenCalledOnce();
        });

        it('leaves the row exactly as it was', async () => {
            const fast = await pushClampedEdit();
            failItemWrites();
            vi.spyOn(console, 'warn').mockImplementation(() => {});

            await flushSyncQueue(db);

            expect(await db.get('items', 'fast')).toEqual(fast);
        });

        it('warns with counts and the storage error, not with row content', async () => {
            await pushClampedEdit();
            failItemWrites();
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

            await flushSyncQueue(db);

            expect(warn).toHaveBeenCalledExactlyOnceWith('[sync-flush] stored timestamps not adopted; acknowledged ops removed without them', {
                opCount: 1,
                restampedCount: 1,
                err: expect.objectContaining({ name: 'QuotaExceededError' }),
            });
        });

        it('reports the storage error even when the transaction can no longer be aborted', async () => {
            await pushClampedEdit();
            failItemWrites();
            storageFaults.push(
                vi.spyOn(IDBTransaction.prototype, 'abort').mockImplementation(() => {
                    throw new DOMException('The transaction has finished', 'InvalidStateError');
                }),
            );
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

            await flushSyncQueue(db);

            expect(warn.mock.calls).toHaveLength(1);
            const [warning] = warn.mock.calls;
            if (!warning) throw new Error('expected one warning');
            expect(warning[1]).toMatchObject({ err: expect.objectContaining({ name: 'QuotaExceededError' }) });
            expect(await db.getAll('syncOperations')).toEqual([]);
        });

        it('keeps the ops queued when they cannot be removed either', async () => {
            await pushClampedEdit();
            failItemWrites();
            storageFaults.push(
                vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
                    throw new DOMException('The database is closing', 'InvalidStateError');
                }),
            );
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            vi.spyOn(console, 'error').mockImplementation(() => {});

            await flushSyncQueue(db).catch(() => undefined);
            for (const fault of storageFaults.splice(0)) {
                fault.mockRestore();
            }

            expect((await db.getAll('syncOperations')).map((op) => op.entityId)).toEqual(['fast']);
        });
    });

    it('adopts for the account that pushed while another account on the device is pulling', async () => {
        await db.put('accounts', { id: 'user-2', email: 'v@example.com', name: 'V', image: null, provider: 'google', addedAt: 2 });
        await db.put('syncCursors', { userId: 'user-2', lastSyncedTs: '1970-01-01T00:00:00.000Z', lastSyncedId: '' });
        const fast = makeItem('fast', FAST_CLOCK_TS);
        await editItemLocally(fast);
        vi.mocked(fetchSyncOps).mockResolvedValueOnce({
            ops: [
                {
                    entityType: 'item',
                    entityId: 'theirs',
                    opType: 'create',
                    snapshot: { _id: 'theirs', user: 'user-2', status: 'inbox', title: 'Other account', createdTs: STORED_TS, updatedTs: STORED_TS },
                },
            ],
            serverTs: STORED_TS,
            serverId: 'op-theirs',
        });
        vi.mocked(pushSyncOps).mockImplementationOnce(async () => {
            // Pulls name their account and take no gate, so one can run while this push is in flight.
            await pullFromServer(db, 'user-2');
            return [restampedItem('fast')];
        });

        await flushSyncQueue(db, { userIdFilter: USER_ID });

        expect(await db.get('items', 'fast')).toEqual({ ...fast, updatedTs: STORED_TS });
        expect(await db.get('items', 'theirs')).toMatchObject({ userId: 'user-2', title: 'Other account', updatedTs: STORED_TS });
        expect(vi.mocked(fetchSyncOps).mock.calls[0]?.[0]).toMatchObject({ expectUserId: 'user-2' });
    });

    it.each(Object.keys(ENTITY_STORE_BY_TYPE) as EntityType[])('adopts on a %s row', async (entityType) => {
        const storeName = ENTITY_STORE_BY_TYPE[entityType];
        // Cast: one minimal row for every store — the adoption reads only `userId` and `updatedTs`.
        const row = { _id: 'fast-row', userId: USER_ID, createdTs: '2025-01-01T00:00:00.000Z', updatedTs: FAST_CLOCK_TS } as never;
        await db.put(storeName, row);
        await db.add('syncOperations', { userId: USER_ID, opType: 'update', entityType, entityId: 'fast-row', queuedAt: dayjs().toISOString(), snapshot: row });
        vi.mocked(pushSyncOps).mockResolvedValueOnce([{ entityType, entityId: 'fast-row', pushedUpdatedTs: FAST_CLOCK_TS, updatedTs: STORED_TS }]);

        await flushSyncQueue(db);

        expect((await db.get(storeName, 'fast-row'))?.updatedTs).toBe(STORED_TS);
    });

    it('ignores a named row that was deleted locally meanwhile, and still removes the sent ops', async () => {
        await editItemLocally(makeItem('fast', FAST_CLOCK_TS));
        vi.mocked(pushSyncOps).mockImplementationOnce(async () => {
            await db.delete('items', 'fast');
            return [restampedItem('fast')];
        });

        await flushSyncQueue(db);

        expect(await db.get('items', 'fast')).toBeUndefined();
        expect(await db.getAll('syncOperations')).toEqual([]);
    });

    it('works from a server that names nothing', async () => {
        const item = makeItem('fast', FAST_CLOCK_TS);
        await editItemLocally(item);
        vi.mocked(pushSyncOps).mockResolvedValueOnce([]);

        await flushSyncQueue(db);

        expect(await db.get('items', 'fast')).toEqual(item);
        expect(await db.getAll('syncOperations')).toEqual([]);
    });

    it('adopts in the Service Worker’s background flush too', async () => {
        await editItemLocally(makeItem('fast', FAST_CLOCK_TS));
        vi.mocked(pushSyncOps).mockResolvedValueOnce([restampedItem('fast')]);

        await flushQueueForSessionUser(db, async () => USER_ID);

        expect((await db.get('items', 'fast'))?.updatedTs).toBe(STORED_TS);
    });
});
