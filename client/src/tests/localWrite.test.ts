import dayjs from 'dayjs';
import { IDBFactory } from 'fake-indexeddb';
import type { IDBPDatabase, IDBPTransaction } from 'idb';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { resetAccountChoicesForTests, whilePivoting } from '../db/activeAccountChoice';
import { openAppDB } from '../db/indexedDB';
import {
    commitLocalChange,
    commitLocalChanges,
    deletesAlreadyDone,
    hasLandedBefore,
    type OpToQueue,
    opsAlreadyDone,
    planQueueWrites,
    rowCreated,
    rowRemoved,
    rowUpdated,
    rsvpRecorded,
} from '../db/localWrite';
import { markPushAttempted } from '../db/pushAttempts';
import { selfHealingConnection, simulateConnectionLoss } from '../db/selfHealingDB';
import { waitForPendingFlush } from '../db/syncHelpers';
import { __resetUnconfirmedDeletesForTests, entityKey, isAwaitingDeleteEcho } from '../db/unconfirmedDeletes';
import { subscribeToSyncFreshness } from '../lib/syncFreshness';
import type { MyDB, StoredItem, StoredItemBrief, SyncOperation } from '../types/MyDB';
import { openTestDB } from './openTestDB';

vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));

const USER_ID = 'user-1';
const OTHER_USER_ID = 'user-2';
const T0 = '2025-01-01T00:00:00.000Z';

const makeItem = (id: string, title = 'Item', userId = USER_ID): StoredItem => ({ _id: id, userId, status: 'inbox', title, createdTs: T0, updatedTs: T0 });

const makeBrief = (itemId: string): StoredItemBrief => ({
    _id: itemId,
    itemId,
    userId: USER_ID,
    text: 'Brief',
    origin: 'user',
    sourceHash: 'hash',
    generatedTs: T0,
    createdTs: T0,
    updatedTs: T0,
});

/** An item no store accepts: the key path is missing, so the put fails inside the transaction. */
const unstorableItem = () => ({ userId: USER_ID, status: 'inbox', title: 'No id', createdTs: T0, updatedTs: T0 }) as StoredItem;

let db: IDBPDatabase<MyDB>;

const queuedOps = () => db.getAll('syncOperations');
const queuedKinds = async () => (await queuedOps()).map((op) => `${op.opType}:${op.entityType}:${op.entityId}`);

function countQueueAnnouncements() {
    const counter = { announced: 0 };
    const unsubscribe = subscribeToSyncFreshness(() => {
        counter.announced += 1;
    });
    return { counter, unsubscribe };
}

/** Makes every write to the queue fail, as a full disk would, until the test ends. */
function failQueueWrites() {
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(() => {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });
}

beforeEach(async () => {
    db = await openTestDB();
    await db.put('accounts', { id: USER_ID, email: 'a@example.com', name: 'A', image: null, provider: 'google', addedAt: 1 });
    await db.put('activeAccount', { userId: USER_ID }, 'active');
});

afterEach(async () => {
    vi.restoreAllMocks();
    await waitForPendingFlush().catch(() => undefined);
    db.close();
    __resetUnconfirmedDeletesForTests();
});

describe('commitLocalChanges — the row and its op land together', () => {
    it('a created row is stored and its create op queued with the row as snapshot', async () => {
        const item = makeItem('a');

        await commitLocalChange(db, rowCreated('item', item));

        expect(await db.get('items', 'a')).toEqual(item);
        const [op] = await queuedOps();
        expect(op).toMatchObject({ opType: 'create', entityType: 'item', entityId: 'a', userId: USER_ID, snapshot: item });
    });

    it('an update carries its Google instruction on the op', async () => {
        await db.put('items', makeItem('a'));

        await commitLocalChange(db, rowUpdated('item', makeItem('a', 'Edited'), { sendUpdates: 'all' }));

        expect((await db.get('items', 'a'))?.title).toBe('Edited');
        expect(await queuedOps()).toEqual([expect.objectContaining({ opType: 'update', gcalMeta: { sendUpdates: 'all' } })]);
    });

    it('a removal deletes the row, queues the delete under the owner named and holds the entity back', async () => {
        await db.put('items', makeItem('a', 'Item', OTHER_USER_ID));

        await commitLocalChange(db, rowRemoved('item', 'a', OTHER_USER_ID));

        expect(await db.get('items', 'a')).toBeUndefined();
        expect(await queuedOps()).toEqual([expect.objectContaining({ opType: 'delete', entityId: 'a', userId: OTHER_USER_ID, snapshot: null })]);
        expect(isAwaitingDeleteEcho(entityKey('item', 'a'))).toBe(true);
    });

    // A sync pass moves the active pointer to each account it syncs; the user is still on their own.
    it('a removal that names no owner is queued under the account the user is on, not the one a pass is syncing', async () => {
        onTestFinished(resetAccountChoicesForTests);
        await db.put('accounts', { id: OTHER_USER_ID, email: 'b@example.com', name: 'B', image: null, provider: 'google', addedAt: 2 });
        await db.put('activeAccount', { userId: OTHER_USER_ID }, 'active');

        await whilePivoting(USER_ID, () => commitLocalChange(db, rowRemoved('person', 'p1')));

        expect((await queuedOps()).map((op) => op.userId)).toEqual([USER_ID]);
    });

    it('a removal that names no owner is queued under the active account', async () => {
        await commitLocalChange(db, rowRemoved('person', 'p1'));

        expect(await queuedOps()).toEqual([expect.objectContaining({ opType: 'delete', entityType: 'person', userId: USER_ID })]);
    });

    it('a removal that names no owner fails, writing nothing, when no account is active', async () => {
        await db.delete('activeAccount', 'active');
        await db.put('people', { _id: 'p1', userId: USER_ID, name: 'P', createdTs: T0, updatedTs: T0 });

        await expect(commitLocalChange(db, rowRemoved('person', 'p1'))).rejects.toThrow(/no active account/);

        expect(await db.get('people', 'p1')).toBeDefined();
        expect(await queuedOps()).toEqual([]);
    });

    it('an rsvp stores the optimistic row and queues an op that carries the response, not a snapshot', async () => {
        const rsvp = { itemId: 'a', calendarEventId: 'evt', calendarIntegrationId: 'int', responseStatus: 'accepted' } as const;

        await commitLocalChange(db, rsvpRecorded(makeItem('a', 'Meeting'), rsvp));

        expect((await db.get('items', 'a'))?.title).toBe('Meeting');
        expect(await queuedOps()).toEqual([expect.objectContaining({ opType: 'rsvp', entityId: 'a', snapshot: null, rsvp })]);
    });

    it('several rows of several stores go in together, their ops in the order given', async () => {
        await commitLocalChanges(db, [rowCreated('item', makeItem('a')), rowCreated('itemBrief', makeBrief('a')), rowCreated('item', makeItem('b'))]);

        expect(await db.count('items')).toBe(2);
        expect(await db.get('itemBriefs', 'a')).toBeDefined();
        expect(await queuedKinds()).toEqual(['create:item:a', 'create:itemBrief:a', 'create:item:b']);
    });

    it('no changes is no write and no announcement', async () => {
        const { counter, unsubscribe } = countQueueAnnouncements();

        await commitLocalChanges(db, []);
        unsubscribe();

        expect(counter.announced).toBe(0);
    });
});

describe('commitLocalChanges — all or nothing', () => {
    it('a queue write that fails leaves no row behind', async () => {
        failQueueWrites();

        await expect(commitLocalChange(db, rowCreated('item', makeItem('a')))).rejects.toThrow(/quota/i);

        expect(await db.get('items', 'a')).toBeUndefined();
        expect(await queuedOps()).toEqual([]);
    });

    it('a row write that fails leaves no op behind', async () => {
        await expect(commitLocalChange(db, rowCreated('item', unstorableItem()))).rejects.toThrow();

        expect(await queuedOps()).toEqual([]);
    });

    it('one failing row takes the whole batch with it — rows, ops and removals', async () => {
        await db.put('items', makeItem('kept'));

        await expect(
            commitLocalChanges(db, [rowCreated('item', makeItem('a')), rowRemoved('item', 'kept', USER_ID), rowCreated('item', unstorableItem())]),
        ).rejects.toThrow();

        expect(await db.getAllKeys('items')).toEqual(['kept']);
        expect(await queuedOps()).toEqual([]);
    });

    it('a failed removal does not leave the entity held back from pulls', async () => {
        await db.put('items', makeItem('a'));
        failQueueWrites();

        await expect(commitLocalChange(db, rowRemoved('item', 'a', USER_ID))).rejects.toThrow();

        expect(await db.get('items', 'a')).toBeDefined();
        expect(isAwaitingDeleteEcho(entityKey('item', 'a'))).toBe(false);
    });

    it('a failed write announces nothing', async () => {
        const { counter, unsubscribe } = countQueueAnnouncements();
        failQueueWrites();

        await commitLocalChange(db, rowCreated('item', makeItem('a'))).catch(() => undefined);
        unsubscribe();

        expect(counter.announced).toBe(0);
    });

    it('a failure that removed a queued create while folding puts it back', async () => {
        await commitLocalChange(db, rowCreated('item', makeItem('a', 'First')));
        await waitForPendingFlush().catch(() => undefined);
        failQueueWrites();

        await expect(commitLocalChange(db, rowUpdated('item', makeItem('a', 'Second')))).rejects.toThrow();

        expect((await db.get('items', 'a'))?.title).toBe('First');
        expect(await queuedOps()).toEqual([expect.objectContaining({ opType: 'create', snapshot: expect.objectContaining({ title: 'First' }) })]);
    });
});

describe('commitLocalChanges — the queue rules hold inside one batch and across batches', () => {
    it('a create and its update in one batch queue a single create carrying the later row', async () => {
        await commitLocalChanges(db, [rowCreated('item', makeItem('a', 'First')), rowUpdated('item', makeItem('a', 'Second'))]);

        expect(await queuedOps()).toEqual([expect.objectContaining({ opType: 'create', snapshot: expect.objectContaining({ title: 'Second' }) })]);
        expect((await db.get('items', 'a'))?.title).toBe('Second');
    });

    it('removing a row whose create was never sent leaves neither row nor op, and holds nothing back', async () => {
        await commitLocalChange(db, rowCreated('item', makeItem('a')));
        // No account is signed in on this test device, so the dispatched flush pushes nothing.
        await commitLocalChange(db, rowRemoved('item', 'a', USER_ID));

        expect(await db.get('items', 'a')).toBeUndefined();
        expect(await queuedOps()).toEqual([]);
        expect(isAwaitingDeleteEcho(entityKey('item', 'a'))).toBe(false);
    });

    it('removing a row whose create a push has carried keeps the create and queues the delete behind it', async () => {
        await commitLocalChange(db, rowCreated('item', makeItem('a')));
        await markPushAttempted(db, await queuedOps());

        await commitLocalChange(db, rowRemoved('item', 'a', USER_ID));

        expect(await queuedKinds()).toEqual(['create:item:a', 'delete:item:a']);
    });

    it('an update folded into a carried create stays "carried" under its new queue id', async () => {
        await commitLocalChange(db, rowCreated('item', makeItem('a')));
        await markPushAttempted(db, await queuedOps());
        await commitLocalChange(db, rowUpdated('item', makeItem('a', 'Edited')));

        await commitLocalChange(db, rowRemoved('item', 'a', USER_ID));

        expect(await queuedKinds()).toEqual(['create:item:a', 'delete:item:a']);
    });
});

describe('planQueueWrites', () => {
    const QUEUED_AT = '2025-06-01T00:00:00.000Z';
    const STAMP = { queuedAt: QUEUED_AT, writeId: 'write-now' };
    const opFor = (opType: OpToQueue['opType'], entityId: string, title = 'Item'): OpToQueue => ({
        userId: USER_ID,
        opType,
        entityType: 'item',
        entityId,
        snapshot: opType === 'delete' ? null : makeItem(entityId, title),
    });
    /** A row this build queued and no push has carried. */
    const stored = (id: number, op: OpToQueue, queuedAt = T0): SyncOperation => ({ ...op, id, queuedAt, pushAttempted: false });
    /** A row the previous build queued: it kept "sent" in memory, so the row does not say. */
    const storedByPreviousBuild = (id: number, op: OpToQueue): SyncOperation => ({ ...op, id, queuedAt: T0 });

    it('appends an op of an entity with nothing queued', () => {
        const plan = planQueueWrites([], [opFor('update', 'a')], STAMP);

        expect(plan).toEqual({
            deleteIds: [],
            adds: [{ op: { ...opFor('update', 'a'), queuedAt: QUEUED_AT, pushAttempted: false, writeIds: ['write-now'] }, isNewToQueue: true }],
            heldBackDeletes: [],
        });
    });

    it('folds an update into the stored create, keeping its queue time and marking nothing as new', () => {
        const plan = planQueueWrites([stored(7, opFor('create', 'a'))], [opFor('update', 'a', 'Edited')], STAMP);

        expect(plan.deleteIds).toEqual([7]);
        expect(plan.adds).toEqual([
            { op: expect.objectContaining({ opType: 'create', queuedAt: T0, snapshot: expect.objectContaining({ title: 'Edited' }) }), isNewToQueue: false },
        ]);
    });

    it('two updates in one batch fold into the same stored create once', () => {
        const plan = planQueueWrites([stored(7, opFor('create', 'a'))], [opFor('update', 'a', 'One'), opFor('update', 'a', 'Two')], STAMP);

        expect(plan.deleteIds).toEqual([7]);
        expect(plan.adds).toEqual([
            expect.objectContaining({ op: expect.objectContaining({ opType: 'create', snapshot: expect.objectContaining({ title: 'Two' }) }) }),
        ]);
    });

    it('a delete clears the unsent updates of its entity only, and is held back', () => {
        const plan = planQueueWrites(
            [stored(1, opFor('update', 'a')), stored(2, opFor('update', 'b')), stored(3, opFor('update', 'a'))],
            [opFor('delete', 'a')],
            STAMP,
        );

        expect(plan.deleteIds).toEqual([1, 3]);
        expect(plan.adds.map((add) => add.op.opType)).toEqual(['delete']);
        expect(plan.heldBackDeletes).toEqual([entityKey('item', 'a')]);
    });

    it('a delete after an unsent create queues nothing', () => {
        const plan = planQueueWrites([stored(1, opFor('create', 'a'))], [opFor('delete', 'a')], STAMP);

        expect(plan).toEqual({ deleteIds: [1], adds: [], heldBackDeletes: [] });
    });

    it('a create and a delete in one batch cancel out', () => {
        expect(planQueueWrites([], [opFor('create', 'a'), opFor('delete', 'a')], STAMP)).toEqual({ deleteIds: [], adds: [], heldBackDeletes: [] });
    });

    it('an rsvp op neither folds into a create nor is cleared by a delete', () => {
        const rsvp: OpToQueue = { ...opFor('update', 'a'), opType: 'rsvp', snapshot: null };
        const plan = planQueueWrites([stored(1, rsvp), stored(2, opFor('update', 'a'))], [rsvp, opFor('delete', 'a')], STAMP);

        expect(plan.deleteIds).toEqual([2]);
        expect(plan.adds.map((add) => add.op.opType)).toEqual(['rsvp', 'delete']);
    });

    it('a delete keeps a create the previous build queued, which may have been sent, and goes out behind it', () => {
        const plan = planQueueWrites([storedByPreviousBuild(1, opFor('create', 'a'))], [opFor('delete', 'a')], STAMP);

        expect(plan.deleteIds).toEqual([]);
        expect(plan.adds.map((add) => add.op.opType)).toEqual(['delete']);
        expect(plan.heldBackDeletes).toEqual([entityKey('item', 'a')]);
    });

    it('an update folded into a create keeps what the create says about having been sent', () => {
        const carried = { ...stored(1, opFor('create', 'a')), pushAttempted: true };
        const folded = (create: SyncOperation) => planQueueWrites([create], [opFor('update', 'a')], STAMP).adds.map((add) => add.op.pushAttempted);

        expect(folded(carried)).toEqual([true]);
        expect(folded(storedByPreviousBuild(1, opFor('create', 'a')))).toEqual([true]);
        expect(folded(stored(1, opFor('create', 'a')))).toEqual([false]);
    });

    it('a create that absorbs an update carries the ids of both writes, so either can find it again', () => {
        const create = { ...stored(1, opFor('create', 'a')), writeIds: ['write-earlier'] };

        const plan = planQueueWrites([create], [opFor('update', 'a'), opFor('update', 'a')], STAMP);

        expect(plan.adds.map((add) => add.op.writeIds)).toEqual([['write-earlier', 'write-now']]);
    });

    it('an op of another entity type with the same id is left alone', () => {
        const briefDelete: OpToQueue = { userId: USER_ID, opType: 'delete', entityType: 'itemBrief', entityId: 'a', snapshot: null };

        expect(planQueueWrites([stored(1, opFor('create', 'a'))], [briefDelete], STAMP).deleteIds).toEqual([]);
    });
});

describe('a write run a second time — what it finds of its first run', () => {
    const item = (id: string) => ({ entityType: 'item', entityId: id }) as const;
    const queued = (overrides: Partial<SyncOperation>): SyncOperation => ({
        id: 1,
        userId: USER_ID,
        opType: 'create',
        entityType: 'item',
        entityId: 'a',
        snapshot: makeItem('a'),
        queuedAt: T0,
        ...overrides,
    });

    it('landed when a queue row carries its write id, also one that absorbed a later write', () => {
        expect(hasLandedBefore([queued({ writeIds: ['w1', 'w2'] })], 'w1')).toBe(true);
    });

    it('did not land by the evidence of rows of other writes, or of an earlier build that wrote no id', () => {
        expect(hasLandedBefore([queued({ writeIds: ['w2'] }), queued({})], 'w1')).toBe(false);
    });

    it('a delete whose row is gone and whose entity has no create queued is already done', () => {
        const removal = { ...item('a'), opType: 'delete' } as const;

        expect(deletesAlreadyDone([removal], { stored: [], missingRows: [entityKey('item', 'a')] })).toEqual([removal]);
    });

    it.each([
        ['its row is still there', { stored: [], missingRows: [] }],
        ['a create of the entity is queued, which the delete has yet to annihilate', { stored: [queued({})], missingRows: [entityKey('item', 'a')] }],
    ])('a delete is still to be done when %s', (_why, found) => {
        expect(deletesAlreadyDone([{ ...item('a'), opType: 'delete' }], found)).toEqual([]);
    });

    it('the same write’s earlier ops for that entity are done with it: run again, an update would bring the removed row back', () => {
        const [update, removal, other] = [
            { ...item('a'), opType: 'update' },
            { ...item('a'), opType: 'delete' },
            { ...item('b'), opType: 'update' },
        ] as const;

        expect(opsAlreadyDone([update, other, removal], { stored: [], missingRows: [entityKey('item', 'a')] })).toEqual([update, removal]);
    });

    it('an op for the entity AFTER the delete is still to be done', () => {
        const [removal, later] = [
            { ...item('a'), opType: 'delete' },
            { ...item('a'), opType: 'update' },
        ] as const;

        expect(opsAlreadyDone([removal, later], { stored: [], missingRows: [entityKey('item', 'a')] })).toEqual([removal]);
    });

    it('a delete that follows a create of the same write is still to be done: the two cancel out again', () => {
        const ops = [
            { ...item('a'), opType: 'create' },
            { ...item('a'), opType: 'delete' },
        ] as const;

        expect(deletesAlreadyDone(ops, { stored: [], missingRows: [entityKey('item', 'a')] })).toEqual([]);
    });
});

/** The tests below open further connections, so the database must be the one `indexedDB` names. */
function useGlobalDatabase() {
    const original = globalThis.indexedDB;
    beforeEach(async () => {
        db.close();
        globalThis.indexedDB = new IDBFactory();
        db = await openAppDB();
        await db.put('accounts', { id: USER_ID, email: 'a@example.com', name: 'A', image: null, provider: 'google', addedAt: 1 });
        await db.put('activeAccount', { userId: USER_ID }, 'active');
    });
    afterEach(() => {
        globalThis.indexedDB = original;
    });
}

describe('markPushAttempted — the mark every context can see', () => {
    useGlobalDatabase();

    it('a delete in this context keeps a create another context is pushing', async () => {
        await commitLocalChange(db, rowCreated('item', makeItem('a')));
        // The Service Worker's flush: its own connection, its own JavaScript memory.
        const otherContext = await openAppDB();
        await markPushAttempted(otherContext, await otherContext.getAll('syncOperations'));
        otherContext.close();

        await commitLocalChange(db, rowRemoved('item', 'a', USER_ID));

        expect(await queuedKinds()).toEqual(['create:item:a', 'delete:item:a']);
    });

    it('returns the rows as the queue holds them now, without one a local write removed since the batch was read', async () => {
        await commitLocalChanges(db, [rowCreated('item', makeItem('a')), rowCreated('item', makeItem('b')), rowCreated('item', makeItem('c'))]);
        const batch = await queuedOps();
        // Folding replaces the create of `a` by a new queue row; the removal annihilates the create of `b`.
        await commitLocalChange(db, rowUpdated('item', makeItem('a', 'Edited')));
        await commitLocalChange(db, rowRemoved('item', 'b', USER_ID));

        const marked = await markPushAttempted(db, batch);

        expect(marked.map((op) => [op.entityId, op.pushAttempted])).toEqual([['c', true]]);
        expect((await queuedOps()).map((op) => [op.entityId, op.pushAttempted])).toEqual([
            ['c', true],
            ['a', false],
        ]);
    });
});

describe('commitLocalChanges — after Safari dropped the IndexedDB connection', () => {
    useGlobalDatabase();
    const RSVP = { itemId: 'b', calendarEventId: 'evt', calendarIntegrationId: 'int', responseStatus: 'accepted' } as const;
    const openedConnections: IDBPDatabase<MyDB>[] = [];

    async function healingDB(first?: IDBPDatabase<MyDB>) {
        const reopen = async () => {
            const connection = await openAppDB();
            openedConnections.push(connection);
            return connection;
        };
        return selfHealingConnection(first ?? (await reopen()), reopen);
    }

    /** A connection whose first transaction commits for real, and then reports the connection lost: the outcome is hidden. */
    function hidingItsFirstCommit(connection: IDBPDatabase<MyDB>): IDBPDatabase<MyDB> {
        const state = { isFirst: true };
        return new Proxy(connection, {
            get(target, prop) {
                const value = Reflect.get(target, prop, target);
                if (prop !== 'transaction' || !state.isFirst) {
                    return typeof value === 'function' ? value.bind(target) : value;
                }
                return (...args: unknown[]) => {
                    state.isFirst = false;
                    const tx: IDBPTransaction<MyDB, ['syncOperations', 'items'], 'readwrite'> = Reflect.apply(value, target, args);
                    const lost = tx.done.then(() => {
                        throw new DOMException('Connection to Indexed Database server lost.', 'UnknownError');
                    });
                    return new Proxy(tx, {
                        get(txTarget, txProp) {
                            const member = Reflect.get(txTarget, txProp, txTarget);
                            if (txProp === 'done') return lost;
                            return typeof member === 'function' ? member.bind(txTarget) : member;
                        },
                    });
                };
            },
        });
    }

    afterEach(() => {
        openedConnections.splice(0).forEach((connection) => {
            connection.close();
        });
    });

    it('the first write, made with no read before it, is saved with its op', async () => {
        const healing = await healingDB();
        simulateConnectionLoss(healing);

        await commitLocalChange(healing, rowCreated('item', makeItem('a')));

        expect(await db.get('items', 'a')).toEqual(makeItem('a'));
        expect(await queuedKinds()).toEqual(['create:item:a']);
    });

    it('a write whose commit landed before the loss was reported is not queued twice, and is announced once', async () => {
        const healing = await healingDB(hidingItsFirstCommit(await openAppDB()));
        const { counter, unsubscribe } = countQueueAnnouncements();

        await commitLocalChanges(healing, [rowCreated('item', makeItem('a')), rsvpRecorded(makeItem('b'), RSVP)]);
        unsubscribe();

        expect(await queuedKinds()).toEqual(['create:item:a', 'rsvp:item:b']);
        expect(counter.announced).toBe(1);
    });

    it('two edits of one row in the same millisecond are both queued when the second meets the loss', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: dayjs(T0).toDate() });
        onTestFinished(() => void vi.useRealTimers());
        const healing = await healingDB();
        await commitLocalChange(healing, rowUpdated('item', makeItem('a', 'One')));
        simulateConnectionLoss(healing);

        await commitLocalChange(healing, rowUpdated('item', makeItem('a', 'Two')));

        expect((await queuedOps()).map((op) => (op.snapshot as StoredItem).title)).toEqual(['One', 'Two']);
        expect((await db.get('items', 'a'))?.title).toBe('Two');
    });

    it('a write that landed does not put its row back over a newer one another context wrote during the reopen', async () => {
        const reopen = async () => {
            // Another tab edits the row while this one waits for its new connection.
            await commitLocalChange(db, rowUpdated('item', makeItem('a', 'Newer, from another tab')));
            return openAppDB().then((connection) => openedConnections[openedConnections.push(connection) - 1] ?? connection);
        };
        const healing = selfHealingConnection(hidingItsFirstCommit(await openAppDB()), reopen);

        await commitLocalChange(healing, rowUpdated('item', makeItem('a', 'Mine')));

        expect((await db.get('items', 'a'))?.title).toBe('Newer, from another tab');
        expect((await queuedOps()).map((op) => (op.snapshot as StoredItem).title)).toEqual(['Mine', 'Newer, from another tab']);
    });

    it('a removal that landed is not queued twice, and its entity is held back from pulls again', async () => {
        await db.put('items', makeItem('a'));
        const healing = await healingDB(hidingItsFirstCommit(await openAppDB()));

        await commitLocalChange(healing, rowRemoved('item', 'a', USER_ID));

        expect(await queuedKinds()).toEqual(['delete:item:a']);
        expect(isAwaitingDeleteEcho(entityKey('item', 'a'))).toBe(true);
    });

    it('an edit and a removal in one write, landed over an unsent create, do not bring the row back when run again', async () => {
        await commitLocalChange(db, rowCreated('item', makeItem('a')));
        const healing = await healingDB(hidingItsFirstCommit(await openAppDB()));

        await commitLocalChanges(healing, [rowUpdated('item', makeItem('a', 'Edited')), rowRemoved('item', 'a', USER_ID)]);

        expect(await db.get('items', 'a')).toBeUndefined();
        expect(await queuedOps()).toEqual([]);
    });

    it('a removal that landed by annihilating an unsent create queues no delete when it is run again', async () => {
        await commitLocalChange(db, rowCreated('item', makeItem('a')));
        const healing = await healingDB(hidingItsFirstCommit(await openAppDB()));

        await commitLocalChange(healing, rowRemoved('item', 'a', USER_ID));

        expect(await db.get('items', 'a')).toBeUndefined();
        expect(await queuedOps()).toEqual([]);
        expect(isAwaitingDeleteEcho(entityKey('item', 'a'))).toBe(false);
    });

    it('a failure that is not a lost connection is not run again', async () => {
        const healing = await healingDB();
        failQueueWrites();

        await expect(commitLocalChange(healing, rowCreated('item', makeItem('a')))).rejects.toThrow(/quota/i);

        expect(IDBObjectStore.prototype.add).toHaveBeenCalledTimes(1);
    });
});
