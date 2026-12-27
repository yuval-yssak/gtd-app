/** The commit door against a real replica set: what one commit stores, what it refuses to store,
 * and what several writers at once cannot do to each other. The decisions themselves (which row,
 * which stamp, which revision) are pinned without a database in `commitPlan.test.ts`. */
import { randomUUID } from 'node:crypto';
import dayjs from 'dayjs';
import { MongoOperationTimeoutError, MongoServerError } from 'mongodb';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import itemsDAO from '../dataAccess/itemsDAO.js';
import { AccountDeletedError, closeAccountToCommits, commitEntityChanges, EntityKeyConflictError, MAX_CHANGES_PER_COMMIT } from '../lib/commitEntityChanges.js';
import type { EntityChange } from '../lib/commitPlan.js';
import { __setBestEffortStepTimeoutForTests, deleteUserCompletely } from '../lib/deleteUserCompletely.js';
import { writeStamped } from '../lib/monotonicStamp.js';
import { TransactionOutcomeUnknownError, TransactionRetriesExhaustedError } from '../lib/transactionRetry.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { entityTombstoneId, type ItemInterface, type PersonInterface } from '../types/entities.js';
import {
    ascending,
    CREATED,
    commandsSentBy,
    commandsSentOver,
    createItem,
    deleteItem,
    failingAfterOpInsert,
    firstRevs,
    headOf,
    itemChange,
    itemOf,
    liveStore,
    markDeleted,
    newCommitter,
    newUserId,
    opsOf,
    retitleItem,
    SERVER,
    storedItem,
    storedItems,
    tombstonesOf,
    withCommit,
    withSlowRead,
    withWriteAfterRead,
} from './commitTestKit.js';
import { handClock } from './handClock.js';

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    await closeDataAccess();
});

const items = () => db.collection<ItemInterface>('items');

/** An item the account already holds, written the way a writer that has not moved to the door writes it: no revision. */
async function seededItem(userId: string, overrides: Partial<ItemInterface> = {}) {
    const item = itemOf(userId, overrides);
    await items().insertOne(item);
    return item;
}

const idOf = (item: ItemInterface) => item._id ?? '';

/** What untyped code can hand over: an optional field present and undefined. */
// Cast: `exactOptionalPropertyTypes` rejects the literal; the door must cope with it all the same.
const withUndefinedNotes = (item: ItemInterface) => ({ ...item, notes: undefined }) as unknown as ItemInterface;

/** The numeric counter the concurrency tests raise: an item field no schema cares about here. */
type Counted = ItemInterface & { count?: number; outside?: number };

const countUp = (entityId: string) =>
    itemChange(entityId, (current) => (current ? ({ ...current, count: ((current as Counted).count ?? 0) + 1 } as Counted) : 'unchanged'));

const revsOf = (results: Awaited<ReturnType<typeof commitEntityChanges>>[]) =>
    results.flatMap(({ changes }) => changes.flatMap((change) => ('rev' in change ? [change.rev] : [])));

describe('one commit', () => {
    it('stores a new row with the first revision, raises the head and records the op', async () => {
        const userId = newUserId();
        const item = itemOf(userId);
        const result = await commitEntityChanges(userId, { deviceId: 'api:token-1' }, [createItem(item)]);

        const stored = await storedItem(idOf(item));
        expect(stored).toMatchObject({ _id: item._id, user: userId, title: 'Call the bank', rev: 1 });
        expect(await headOf(userId)).toBe(1);
        expect(result).toMatchObject({ head: 1, attempts: 1, changes: [{ outcome: 'created', rev: 1, row: stored }] });
        const ops = await opsOf(userId);
        expect(ops).toMatchObject([{ deviceId: 'api:token-1', entityType: 'item', entityId: item._id, opType: 'create', snapshot: stored }]);
        expect(result.ops).toEqual(ops);
    });

    it('replaces a row with what the change makes of it, at the next revision and a later stamp', async () => {
        const userId = newUserId();
        const item = await seededItem(userId);
        const result = await commitEntityChanges(userId, SERVER, [retitleItem(idOf(item), 'Call the bank today')]);

        const stored = await storedItem(idOf(item));
        expect(stored).toMatchObject({ title: 'Call the bank today', rev: 1 });
        expect((stored?.updatedTs ?? '') > CREATED).toBe(true);
        expect(result.changes).toMatchObject([{ outcome: 'updated', rev: 1, row: stored, op: { opType: 'update', snapshot: stored } }]);
    });

    it('removes a row, leaves its tombstone at the revision of the delete, and logs the row that went', async () => {
        const userId = newUserId();
        const item = await seededItem(userId);
        const result = await commitEntityChanges(userId, SERVER, [deleteItem(idOf(item))]);

        expect(await storedItem(idOf(item))).toBeNull();
        expect(await tombstonesOf(userId)).toMatchObject([
            { _id: entityTombstoneId(userId, 'item', idOf(item)), entityType: 'item', entityId: item._id, rev: 1 },
        ]);
        expect(await headOf(userId)).toBe(1);
        expect(result.changes).toMatchObject([{ outcome: 'deleted', rev: 1, op: { opType: 'delete', snapshot: { title: 'Call the bank' } } }]);
    });

    it('commits nothing at all when every change leaves its row as it is', async () => {
        const userId = newUserId();
        const item = await seededItem(userId);
        const result = await commitEntityChanges(userId, SERVER, [
            retitleItem(idOf(item), item.title),
            deleteItem('never-existed'),
            itemChange(idOf(item), () => 'unchanged'),
        ]);

        expect(result).toMatchObject({ head: null, ops: [], changes: [{ outcome: 'unchanged' }, { outcome: 'unchanged' }, { outcome: 'unchanged' }] });
        expect(await storedItem(idOf(item))).toEqual(item);
        expect(await headOf(userId)).toBeNull();
        expect(await opsOf(userId)).toEqual([]);
    });

    it('stores rows of several collections in one commit, numbered in the order given', async () => {
        const userId = newUserId();
        const item = itemOf(userId);
        const person: PersonInterface = { _id: randomUUID(), user: userId, name: 'Ada', createdTs: CREATED, updatedTs: CREATED };
        const personChange: EntityChange = { entityType: 'person', entityId: person._id, change: (current) => current ?? person };
        const result = await commitEntityChanges(userId, SERVER, [personChange, createItem(item)]);

        expect(result.changes.map((change) => ('rev' in change ? [change.entityType, change.rev] : []))).toEqual([
            ['person', 1],
            ['item', 2],
        ]);
        expect(await db.collection<PersonInterface>('people').findOne({ _id: person._id })).toMatchObject({ name: 'Ada', rev: 1 });
        expect(await storedItem(idOf(item))).toMatchObject({ rev: 2 });
    });

    it('stores no null for a field the change left undefined', async () => {
        const userId = newUserId();
        const item = await seededItem(userId, { notes: 'old' });
        await commitEntityChanges(userId, SERVER, [
            itemChange(idOf(item), (current) => (current ? withUndefinedNotes({ ...current, title: 'New' }) : 'unchanged')),
        ]);
        expect(Object.keys((await storedItem(idOf(item))) ?? {})).not.toContain('notes');
    });

    it('takes the stamp from the writer’s clock when it names one', async () => {
        const userId = newUserId();
        const item = await seededItem(userId);
        const clock = '2026-06-01T08:00:00.000Z';
        await commitEntityChanges(userId, { deviceId: 'server', clock }, [retitleItem(idOf(item), 'New')]);
        expect(await storedItem(idOf(item))).toMatchObject({ updatedTs: clock });
    });

    it('refuses more changes than one transaction should hold, before reading anything', async () => {
        const userId = newUserId();
        const tooMany = Array.from({ length: MAX_CHANGES_PER_COMMIT + 1 }, () => createItem(itemOf(userId)));
        await expect(commitEntityChanges(userId, SERVER, tooMany)).rejects.toThrow(/at most/);
        expect(await headOf(userId)).toBeNull();
    });
});

describe('a commit that fails', () => {
    it('keeps nothing when a change throws: no row, no head, no tombstone, no op — and does not try again', async () => {
        const userId = newUserId();
        const [kept, removed] = [await seededItem(userId), await seededItem(userId)];
        const calls = { count: 0 };
        const failing = itemChange('whatever', () => {
            calls.count += 1;
            throw new Error('the change threw');
        });
        const commit = commitEntityChanges(userId, SERVER, [retitleItem(idOf(kept), 'New'), deleteItem(idOf(removed)), createItem(itemOf(userId)), failing]);

        await expect(commit).rejects.toThrow('the change threw');
        expect(calls.count).toBe(1);
        expect(await storedItems(userId)).toEqual(expect.arrayContaining([kept, removed]));
        expect(await storedItems(userId)).toHaveLength(2);
        expect([await headOf(userId), await tombstonesOf(userId), await opsOf(userId)]).toEqual([null, [], []]);
    });

    it('keeps nothing when a write is refused after others went through', async () => {
        const [userId, otherUserId] = [newUserId(), newUserId()];
        const taken = await seededItem(otherUserId);
        const mine = await seededItem(userId);
        // The second change creates a row under an id another account holds: the insert is refused inside the transaction.
        const commit = commitEntityChanges(userId, SERVER, [retitleItem(idOf(mine), 'New'), createItem(itemOf(userId, { _id: idOf(taken) }))]);

        await expect(commit).rejects.toBeInstanceOf(EntityKeyConflictError);
        await expect(commit).rejects.toMatchObject({ entityType: 'item' });
        expect(await storedItem(idOf(mine))).toEqual(mine);
        expect(await storedItem(idOf(taken))).toEqual(taken);
        expect([await headOf(userId), await opsOf(userId)]).toEqual([null, []]);
    });

    it('keeps nothing when it fails after its last write: no op without its row, no row without its op', async () => {
        const userId = newUserId();
        const [kept, removed] = [await seededItem(userId), await seededItem(userId)];
        const committer = newCommitter({}, failingAfterOpInsert(liveStore(), new Error('crashed before the commit')));
        const commit = committer.commitEntityChanges(userId, SERVER, [retitleItem(idOf(kept), 'New'), deleteItem(idOf(removed)), createItem(itemOf(userId))]);

        await expect(commit).rejects.toThrow('crashed before the commit');
        expect(await storedItems(userId)).toHaveLength(2);
        expect(await storedItems(userId)).toEqual(expect.arrayContaining([kept, removed]));
        expect([await headOf(userId), await tombstonesOf(userId), await opsOf(userId)]).toEqual([null, [], []]);
    });

    it('gives up after its allowed attempts when another writer keeps getting in first, and stores none of its change', async () => {
        const userId = newUserId();
        const item = await seededItem(userId);
        const bump = () => items().updateOne({ _id: idOf(item) }, { $inc: { outside: 1 } });
        const store = withWriteAfterRead(liveStore(), 'item', Number.POSITIVE_INFINITY, bump);
        const committer = newCommitter({ maxAttempts: 3, sleep: async () => undefined }, store);

        const commit = committer.commitEntityChanges(userId, SERVER, [retitleItem(idOf(item), 'New')]);
        await expect(commit).rejects.toBeInstanceOf(TransactionRetriesExhaustedError);
        expect(await storedItem(idOf(item))).toMatchObject({ title: 'Call the bank', outside: 3 });
        expect(await headOf(userId)).toBeNull();
    });
});

describe('a writer that has not moved to the door yet', () => {
    it('is not overwritten when it lands between the door’s read and its write: the change runs again on the newer row', async () => {
        const userId = newUserId();
        const item = await seededItem(userId, { notes: 'old notes' });
        const outside = () => items().updateOne({ _id: idOf(item) }, { $set: { notes: 'written outside the door' } });
        const committer = newCommitter({}, withWriteAfterRead(liveStore(), 'item', 1, outside));

        const result = await committer.commitEntityChanges(userId, SERVER, [retitleItem(idOf(item), 'New title')]);

        expect(result.attempts).toBe(2);
        expect(await storedItem(idOf(item))).toMatchObject({ title: 'New title', notes: 'written outside the door', rev: 1 });
        expect(result.changes).toMatchObject([{ outcome: 'updated', row: { notes: 'written outside the door' } }]);
        expect(await opsOf(userId)).toHaveLength(1);
    });

    it('loses no update, and neither does the door, when both write one row at once', async () => {
        const userId = newUserId();
        const item = await seededItem(userId);
        const rounds = 30;
        const committer = newCommitter({ maxAttempts: 40 });
        const throughTheDoor = Array.from({ length: rounds }, () => committer.commitEntityChanges(userId, SERVER, [countUp(idOf(item))]));
        const outside = Array.from({ length: rounds }, () => items().updateOne({ _id: idOf(item) }, { $inc: { outside: 1 } }));
        await Promise.all([...throughTheDoor, ...outside]);

        expect(await storedItem(idOf(item))).toMatchObject({ count: rounds, outside: rounds, rev: rounds });
    });

    it('leaves the revision where it was: until every writer has moved, a row’s revision is not its version', async () => {
        const userId = newUserId();
        const item = itemOf(userId);
        await commitEntityChanges(userId, SERVER, [createItem(item)]);
        await writeStamped(itemsDAO, { filter: { _id: idOf(item) }, set: { title: 'Stamped outside the door' }, clock: '2026-06-01T00:00:00.000Z' });
        expect(await storedItem(idOf(item))).toMatchObject({ title: 'Stamped outside the door', rev: 1 });

        await commitEntityChanges(userId, SERVER, [retitleItem(idOf(item), 'Through the door again')]);
        expect(await storedItem(idOf(item))).toMatchObject({ rev: 2 });
    });
});

describe('several commits at once', () => {
    it('queues the commits of one account inside one server instance: none of them has to be retried', async () => {
        const userId = newUserId();
        const item = await seededItem(userId);
        const committer = newCommitter();
        const results = await Promise.all(Array.from({ length: 20 }, () => committer.commitEntityChanges(userId, SERVER, [countUp(idOf(item))])));

        expect(results.map(({ attempts }) => attempts)).toEqual(Array.from({ length: 20 }, () => 1));
        expect(ascending(revsOf(results))).toEqual(firstRevs(20));
        expect(await storedItem(idOf(item))).toMatchObject({ count: 20, rev: 20 });
    });

    it('loses no change to one row when two server instances commit to it at once, and hands out each revision once', async () => {
        const userId = newUserId();
        const item = await seededItem(userId);
        const instances = [newCommitter({ maxAttempts: 40 }), newCommitter({ maxAttempts: 40 })];
        const perInstance = 15;
        const commits = instances.flatMap((instance) =>
            Array.from({ length: perInstance }, () => instance.commitEntityChanges(userId, SERVER, [countUp(idOf(item))])),
        );
        const results = await Promise.all(commits);

        const total = perInstance * instances.length;
        expect(await storedItem(idOf(item))).toMatchObject({ count: total, rev: total });
        expect(ascending(revsOf(results))).toEqual(firstRevs(total));
        expect(await headOf(userId)).toBe(total);
        expect(await opsOf(userId)).toHaveLength(total);
    });

    it('numbers the rows of one account without a gap or a repeat when three instances commit different rows at once', async () => {
        const userId = newUserId();
        const instances = [1, 2, 3].map(() => newCommitter({ maxAttempts: 40 }));
        const [commitsPerInstance, rowsPerCommit] = [8, 5];
        const newRows = () => Array.from({ length: rowsPerCommit }, () => createItem(itemOf(userId)));
        const commits = instances.flatMap((instance) =>
            Array.from({ length: commitsPerInstance }, () => instance.commitEntityChanges(userId, SERVER, newRows())),
        );
        const results = await Promise.all(commits);

        const total = instances.length * commitsPerInstance * rowsPerCommit;
        expect(ascending(revsOf(results))).toEqual(firstRevs(total));
        expect(ascending((await storedItems(userId)).map(({ rev }) => rev ?? 0))).toEqual(firstRevs(total));
        expect(await headOf(userId)).toBe(total);
        // Each commit's rows take consecutive revisions: no other commit's rows in between.
        const revsPerCommit = results.map((result) => revsOf([result]));
        expect(revsPerCommit.every((revs) => revs.at(-1) === (revs[0] ?? 0) + rowsPerCommit - 1)).toBe(true);
    });

    it('creates the counter once when the first commits of an account race', async () => {
        const userId = newUserId();
        const instances = Array.from({ length: 6 }, () => newCommitter({ maxAttempts: 40 }));
        const results = await Promise.all(instances.map((instance) => instance.commitEntityChanges(userId, SERVER, [createItem(itemOf(userId))])));
        expect(ascending(revsOf(results))).toEqual(firstRevs(6));
        expect(await headOf(userId)).toBe(6);
    });

    it('runs again, rather than failing, when another instance creates the account’s counter between its read and its write', async () => {
        const userId = newUserId();
        const other = newCommitter();
        const firstCommitElsewhere = () => other.commitEntityChanges(userId, SERVER, [createItem(itemOf(userId))]);
        const committer = newCommitter({}, withWriteAfterRead(liveStore(), 'item', 1, firstCommitElsewhere));
        const result = await committer.commitEntityChanges(userId, SERVER, [createItem(itemOf(userId))]);
        expect(result).toMatchObject({ attempts: 2, head: 2 });
        expect(await storedItems(userId)).toHaveLength(2);
    });

    it('numbers two accounts independently when they commit in parallel', async () => {
        const [alice, bob] = [newUserId(), newUserId()];
        const committer = newCommitter();
        const commitsOf = (userId: string, count: number) =>
            Array.from({ length: count }, () => committer.commitEntityChanges(userId, SERVER, [createItem(itemOf(userId))]));
        const [aliceResults, bobResults] = await Promise.all([Promise.all(commitsOf(alice, 12)), Promise.all(commitsOf(bob, 7))]);

        expect(ascending(revsOf(aliceResults))).toEqual(firstRevs(12));
        expect(ascending(revsOf(bobResults))).toEqual(firstRevs(7));
        expect([await headOf(alice), await headOf(bob)]).toEqual([12, 7]);
    });
});

describe('a reader beside the writers', () => {
    /** Head first, rows after — the order a pull by revision reads in. */
    async function revisionsVisibleUpToHead(userId: string) {
        const head = (await headOf(userId)) ?? 0;
        const visible = new Set((await storedItems(userId)).map(({ rev }) => rev));
        return { head, missing: firstRevs(head).filter((rev) => !visible.has(rev)) };
    }

    it('never sees a head whose rows are not all there yet', async () => {
        const userId = newUserId();
        const committer = newCommitter();
        const [commits, rowsPerCommit] = [25, 3];
        const state = { isWriting: true };
        // Creates only: a row that is never rewritten keeps its revision, so every number up to the head must be on some row.
        const write = async () => {
            const batches = Array.from({ length: commits }, () => Array.from({ length: rowsPerCommit }, () => createItem(itemOf(userId))));
            await batches.reduce<Promise<unknown>>((done, batch) => done.then(() => committer.commitEntityChanges(userId, SERVER, batch)), Promise.resolve());
            state.isWriting = false;
        };
        type Look = Awaited<ReturnType<typeof revisionsVisibleUpToHead>>;
        const read = async (seen: Look[] = []): Promise<Look[]> => (state.isWriting ? read([...seen, await revisionsVisibleUpToHead(userId)]) : seen);

        const [, looks] = await Promise.all([write(), read()]);
        expect(looks.filter(({ missing }) => missing.length > 0)).toEqual([]);
        expect(new Set(looks.map(({ head }) => head)).size).toBeGreaterThan(3);
        expect(await revisionsVisibleUpToHead(userId)).toEqual({ head: commits * rowsPerCommit, missing: [] });
    });
});

describe('a row deleted and created again', () => {
    it('comes back at a higher revision and takes its tombstone away', async () => {
        const userId = newUserId();
        const item = itemOf(userId);
        await commitEntityChanges(userId, SERVER, [createItem(item)]);
        await commitEntityChanges(userId, SERVER, [deleteItem(idOf(item))]);
        expect(await tombstonesOf(userId)).toMatchObject([{ entityId: item._id, rev: 2, lastUpdatedTs: (await opsOf(userId))[0]?.snapshot?.updatedTs }]);

        const recreated = await commitEntityChanges(userId, SERVER, [createItem({ ...item, title: 'Back again' })]);
        expect(recreated.changes).toMatchObject([{ outcome: 'created', rev: 3 }]);
        expect(await storedItem(idOf(item))).toMatchObject({ title: 'Back again', rev: 3 });
        expect(await tombstonesOf(userId)).toEqual([]);
        expect((await opsOf(userId)).map(({ opType }) => opType)).toEqual(['create', 'delete', 'create']);
    });

    it('comes back with a stamp past the one it had, also when that one is ahead of the clock', async () => {
        const userId = newUserId();
        const AHEAD = '2099-01-01T00:00:00.000Z';
        const item = await seededItem(userId, { updatedTs: AHEAD });
        await commitEntityChanges(userId, SERVER, [deleteItem(idOf(item))]);
        await commitEntityChanges(userId, SERVER, [createItem({ ...item, title: 'Back again', updatedTs: CREATED })]);
        expect(await storedItem(idOf(item))).toMatchObject({ title: 'Back again', updatedTs: '2099-01-01T00:00:00.001Z' });
    });

    it('is replaced in place when both happen in one commit', async () => {
        const userId = newUserId();
        const item = await seededItem(userId);
        const recreate = itemChange(idOf(item), (current) => current ?? { ...item, title: 'Back again' });
        const result = await commitEntityChanges(userId, SERVER, [deleteItem(idOf(item)), recreate]);

        expect(result.changes).toMatchObject([
            { outcome: 'deleted', rev: 1 },
            { outcome: 'created', rev: 2 },
        ]);
        expect(await storedItem(idOf(item))).toMatchObject({ title: 'Back again', rev: 2 });
        expect(await tombstonesOf(userId)).toEqual([]);
        expect(await headOf(userId)).toBe(2);
    });
});

describe('the stamp', () => {
    const CLOCK = '2026-04-01T12:00:00.000Z';
    const AHEAD = '2026-04-01T13:00:00.000Z';
    const BEHIND = '2026-04-01T11:00:00.000Z';

    /** The stamp and the anchors that follow it. */
    const stampOf = ({ updatedTs, lastSyncedFromGCalTs, lastPushedToGCalTs, notesEditedTs }: ItemInterface) => ({
        updatedTs,
        lastSyncedFromGCalTs,
        lastPushedToGCalTs,
        notesEditedTs,
    });

    it.each<[string, Partial<ItemInterface>]>([
        ['a row older than the clock', { updatedTs: BEHIND }],
        ['a row level with the clock', { updatedTs: CLOCK }],
        ['a row ahead of the clock', { updatedTs: AHEAD }],
        ['a row ahead of the clock whose inbound anchor is level with it', { updatedTs: AHEAD, lastSyncedFromGCalTs: AHEAD }],
        ['a row level with the clock whose anchors are both level with it', { updatedTs: CLOCK, lastSyncedFromGCalTs: CLOCK, lastPushedToGCalTs: CLOCK }],
        ['a row older than the clock whose anchor is level with it', { updatedTs: BEHIND, lastSyncedFromGCalTs: BEHIND }],
        ['a row that already has a notes anchor', { updatedTs: AHEAD, notesEditedTs: BEHIND }],
    ])('is the one a stamped write gives: %s', async (_name, storedFields) => {
        const userId = newUserId();
        const [viaStampedWrite, viaDoor] = [await seededItem(userId, storedFields), await seededItem(userId, storedFields)];

        const stamped = await writeStamped(itemsDAO, { filter: { _id: idOf(viaStampedWrite) }, set: { title: 'New' }, clock: CLOCK });
        await commitEntityChanges(userId, { deviceId: 'server', clock: CLOCK }, [retitleItem(idOf(viaDoor), 'New')]);

        const committed = await storedItem(idOf(viaDoor));
        if (!stamped || !committed) throw new Error('expected both rows to be stored');
        expect(stampOf(committed)).toEqual(stampOf(stamped));
    });
});

describe('the round trips of a commit', () => {
    const commandsOfCommit = async (userId: string, changes: EntityChange[]) =>
        (await commandsSentBy({}, (committer) => committer.commitEntityChanges(userId, SERVER, changes))).map(({ name }) => name);

    /** Rows of an account that has committed before: its counter exists, as it does for all but an account's first commit. */
    async function seededItems(userId: string, count: number) {
        const rows = Array.from({ length: count }, () => itemOf(userId));
        await items().insertMany(rows);
        await commitEntityChanges(userId, SERVER, [createItem(itemOf(userId))]);
        return rows;
    }

    it('are five for one row: read, counter, write, op, commit', async () => {
        const userId = newUserId();
        const [item] = await seededItems(userId, 1);
        if (!item) throw new Error('expected a seeded item');
        expect(await commandsOfCommit(userId, [retitleItem(idOf(item), 'New')])).toEqual(['find', 'findAndModify', 'update', 'insert', 'commitTransaction']);
    });

    it('are six for a row the account does not hold: one more read, for its tombstone and for the account’s deletion', async () => {
        const userId = newUserId();
        const commands = await commandsOfCommit(userId, [createItem(itemOf(userId)), createItem(itemOf(userId))]);
        expect(commands).toEqual(['find', 'aggregate', 'findAndModify', 'insert', 'insert', 'commitTransaction']);
    });

    it('are six for the first commit of an account, also when it only changes a row: creating the counter asks whether the account is deleted', async () => {
        const userId = newUserId();
        const item = await seededItem(userId);
        const commands = await commandsOfCommit(userId, [retitleItem(idOf(item), 'New')]);
        expect(commands).toEqual(['find', 'findAndModify', 'aggregate', 'update', 'insert', 'commitTransaction']);
    });

    it('are the same five for two hundred rows of one collection', async () => {
        const userId = newUserId();
        const rows = await seededItems(userId, 200);
        const commands = await commandsOfCommit(
            userId,
            rows.map((row) => retitleItem(idOf(row), 'New')),
        );
        expect(commands).toEqual(['find', 'findAndModify', 'update', 'insert', 'commitTransaction']);
        expect((await storedItems(userId)).filter(({ title, rev }) => title === 'New' && rev !== undefined)).toHaveLength(200);
    });

    it('do not grow with the rows when a batch creates, changes and deletes', async () => {
        const mixedBatch = async (size: number) => {
            const userId = newUserId();
            const rows = await seededItems(userId, size * 2);
            const changes = rows.map((row, index) => (index % 2 === 0 ? retitleItem(idOf(row), 'New') : deleteItem(idOf(row))));
            return commandsOfCommit(userId, [...changes, ...Array.from({ length: size }, () => createItem(itemOf(userId)))]);
        };
        const [small, large] = [await mixedBatch(2), await mixedBatch(60)];
        expect(large).toEqual(small);
        // Read, the read for the rows that are new, counter, three kinds of row write, the tombstones of the deleted rows, ops, commit.
        expect(small).toEqual(['find', 'aggregate', 'findAndModify', 'delete', 'update', 'insert', 'update', 'insert', 'commitTransaction']);
    });

    it('are two when nothing changes: the read and the end of the transaction', async () => {
        const userId = newUserId();
        const [item] = await seededItems(userId, 1);
        if (!item) throw new Error('expected a seeded item');
        expect(await commandsOfCommit(userId, [itemChange(idOf(item), () => 'unchanged')])).toHaveLength(2);
    });
});

describe('the time a run has left', () => {
    it('goes with every operation of the commit, so that the driver cuts off one that stalls', async () => {
        const userId = newUserId();
        const [changed, removed] = [await seededItem(userId), await seededItem(userId)];
        const changes = [retitleItem(idOf(changed), 'New'), deleteItem(idOf(removed)), createItem(itemOf(userId))];
        const sent = await commandsSentBy({ attemptBudgetMs: 1500 }, (committer) => committer.commitEntityChanges(userId, SERVER, changes));

        const inTheRun = sent.filter(({ name }) => name !== 'commitTransaction');
        expect(inTheRun.map(({ name }) => name)).toEqual(['find', 'aggregate', 'findAndModify', 'delete', 'update', 'insert', 'update', 'insert']);
        const limits = inTheRun.map(({ maxTimeMS }) => maxTimeMS ?? Number.POSITIVE_INFINITY);
        expect(Math.max(...limits)).toBeLessThanOrEqual(1500);
        expect(Math.min(...limits)).toBeGreaterThan(0);
    });
});

describe('a commit that stalls', { timeout: 30_000 }, () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    const reported = (spy: { mock: { calls: unknown[][] } }, message: RegExp) =>
        spy.mock.calls.filter(([text]) => typeof text === 'string' && message.test(text));

    it('is not committed late: the attempt is dropped and run again, and the op carries the time of the run that committed', async () => {
        const userId = newUserId();
        // A second of budget: the run that is not slowed must fit in it also on a machine busy with the rest of the suite.
        const committer = newCommitter({ attemptBudgetMs: 1000 }, withSlowRead(liveStore(), 'item', [1300]));
        const beforeCommit = dayjs();
        const result = await committer.commitEntityChanges(userId, SERVER, [createItem(itemOf(userId))]);

        expect(result.attempts).toBe(2);
        const ops = await opsOf(userId);
        expect(ops).toHaveLength(1);
        expect(dayjs(ops[0]?.ts).diff(beforeCommit)).toBeGreaterThanOrEqual(1290);
        expect(await headOf(userId)).toBe(1);
    });

    it('gives up when every attempt stalls, keeps nothing, and leaves the account’s queue free for the next commit', async () => {
        const userId = newUserId();
        const committer = newCommitter({ attemptBudgetMs: 1000, maxAttempts: 2 }, withSlowRead(liveStore(), 'item', [1300, 1300]));
        await expect(committer.commitEntityChanges(userId, SERVER, [createItem(itemOf(userId))])).rejects.toBeInstanceOf(TransactionRetriesExhaustedError);
        expect(await opsOf(userId)).toEqual([]);

        await expect(committer.commitEntityChanges(userId, SERVER, [createItem(itemOf(userId))])).resolves.toMatchObject({ attempts: 1, head: 1 });
    });

    it('names the ops of a commit that came back later than the pull holds its cursor back', async () => {
        const userId = newUserId();
        const clock = handClock();
        const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const slowCommit = withCommit(liveStore(), async (commit) => {
            await commit();
            clock.advance(5001);
        });
        const result = await newCommitter({ nowMs: clock.nowMs }, slowCommit).commitEntityChanges(userId, SERVER, [createItem(itemOf(userId))]);

        const [[, details] = []] = reported(errors, /later than the pull/);
        expect(details).toEqual({ userIds: [userId], opIds: result.ops.map(({ _id }) => _id), elapsedMs: 5001 });
    });

    it('says nothing about a commit that came back in time', async () => {
        const userId = newUserId();
        const clock = handClock();
        const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const commitInTime = withCommit(liveStore(), async (commit) => {
            await commit();
            clock.advance(5000);
        });
        await newCommitter({ nowMs: clock.nowMs }, commitInTime).commitEntityChanges(userId, SERVER, [createItem(itemOf(userId))]);
        expect(errors).not.toHaveBeenCalled();
    });

    it('names the ops of a commit whose result stayed unknown, so they can be looked for', async () => {
        const userId = newUserId();
        const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const lostAnswer = () => Promise.reject(new MongoServerError({ message: 'not primary', code: 10107, errorLabels: ['UnknownTransactionCommitResult'] }));
        const committer = newCommitter({ sleep: async () => undefined }, withCommit(liveStore(), lostAnswer));
        await expect(committer.commitEntityChanges(userId, SERVER, [createItem(itemOf(userId))])).rejects.toBeInstanceOf(TransactionOutcomeUnknownError);

        const [[, details] = []] = reported(errors, /result .* unknown/);
        expect(details).toMatchObject({ userIds: [userId], opIds: [expect.any(String)] });
    });
});

describe('an account that is being deleted', () => {
    it('gets no new row once its deletion is recorded: the commit is refused and nothing is stored', async () => {
        const userId = newUserId();
        await markDeleted(userId);
        const refused = commitEntityChanges(userId, SERVER, [createItem(itemOf(userId))]);
        await expect(refused).rejects.toBeInstanceOf(AccountDeletedError);
        await expect(refused).rejects.toMatchObject({ userId });
        expect([await storedItems(userId), await opsOf(userId), await headOf(userId)]).toEqual([[], [], null]);
    });

    /** What `deleteUserCompletely` does to the account between its first pass and its sweep. */
    const recordDeletion = async (userId: string) => {
        await markDeleted(userId);
        await closeAccountToCommits(userId);
    };

    it('gets no new row from a commit that had already read when the deletion was recorded', async () => {
        const userId = newUserId();
        const committer = newCommitter(
            {},
            withWriteAfterRead(liveStore(), 'item', 1, () => recordDeletion(userId)),
        );
        await expect(committer.commitEntityChanges(userId, SERVER, [createItem(itemOf(userId))])).rejects.toBeInstanceOf(AccountDeletedError);
        expect([await storedItems(userId), await opsOf(userId)]).toEqual([[], []]);
    });

    it('does not get a row back that the deletion removed under a commit changing it', async () => {
        const userId = newUserId();
        const item = await seededItem(userId);
        const deletion = async () => {
            await recordDeletion(userId);
            await items().deleteMany({ user: userId });
        };
        const committer = newCommitter({}, withWriteAfterRead(liveStore(), 'item', 1, deletion));
        const upsert = itemChange(idOf(item), (current) => ({ ...(current ?? item), title: 'Edited' }));
        await expect(committer.commitEntityChanges(userId, SERVER, [upsert])).rejects.toBeInstanceOf(AccountDeletedError);
        expect([await storedItems(userId), await opsOf(userId)]).toEqual([[], []]);
    });

    it('gets no change to a row it still holds once it is closed: the commit would bring its counter back', async () => {
        const userId = newUserId();
        const item = await seededItem(userId);
        await commitEntityChanges(userId, SERVER, [retitleItem(idOf(item), 'Before the deletion')]);
        await recordDeletion(userId);

        const refused = commitEntityChanges(userId, SERVER, [retitleItem(idOf(item), 'After the deletion')]);
        await expect(refused).rejects.toBeInstanceOf(AccountDeletedError);
        expect(await storedItem(idOf(item))).toMatchObject({ title: 'Before the deletion' });
        expect([await headOf(userId), (await opsOf(userId)).length]).toEqual([null, 1]);
    });

    it('asks about the deletion once, on the first commit of an account, when that commit only changes rows', async () => {
        const userId = newUserId();
        const item = await seededItem(userId);
        const first = await commitEntityChanges(userId, SERVER, [retitleItem(idOf(item), 'First')]);
        const second = await commitEntityChanges(userId, SERVER, [retitleItem(idOf(item), 'Second')]);
        expect([first.head, second.head]).toEqual([1, 2]);
    });

    it('keeps nothing of a commit that the whole deletion overtook', async () => {
        // An account that never committed: nothing of it exists that the deletion's own passes could trip the commit over.
        const userId = newUserId();
        const committer = newCommitter(
            {},
            withWriteAfterRead(liveStore(), 'item', 1, () => deleteUserCompletely(userId)),
        );
        await expect(committer.commitEntityChanges(userId, SERVER, [createItem(itemOf(userId))])).rejects.toBeInstanceOf(AccountDeletedError);
        expect([await storedItems(userId), await opsOf(userId), await headOf(userId), await tombstonesOf(userId)]).toEqual([[], [], null, []]);
    });
});

describe('a deletion whose closing of the account stalls', () => {
    afterEach(() => {
        __setBestEffortStepTimeoutForTests();
        vi.restoreAllMocks();
    });

    /** A transaction that has written the account's counter and neither commits nor aborts: what a commit on a stalled connection looks like to the deletion. */
    async function holdingTheCounter(userId: string) {
        const session = db.client.startSession();
        session.startTransaction();
        await liveStore().heads.updateOne({ _id: userId }, { $inc: { head: 1 }, $setOnInsert: { user: userId } }, { session, upsert: true });
        const ended = { promise: undefined as Promise<void> | undefined };
        const release = () => {
            ended.promise ??= session.abortTransaction().finally(() => session.endSession());
            return ended.promise;
        };
        return { release };
    }

    it('gives up waiting, says so with the account’s id, and still sweeps the rows and finishes', async () => {
        const userId = newUserId();
        await seededItem(userId);
        __setBestEffortStepTimeoutForTests(300);
        const held = await holdingTheCounter(userId);
        // The stalled commit ends just after the deletion stopped waiting for it: the sweep, too, waits for a counter held in a transaction.
        const errors = vi.spyOn(console, 'error').mockImplementation(() => void held.release());
        try {
            const report = await deleteUserCompletely(userId);

            expect(report).toMatchObject({ tombstoneWritten: true, deleted: { items: 1 } });
            expect(await storedItems(userId)).toEqual([]);
            const failures = errors.mock.calls.filter(([text]) => typeof text === 'string' && text.includes('could not close the account to commits'));
            expect(failures).toEqual([[expect.any(String), { userId, err: expect.any(MongoOperationTimeoutError) }]]);
            // The line names the remedy: the same deletion again, which is idempotent.
            expect(failures[0]?.[0]).toMatch(/run the deleteUser CLI again for this user id/);
        } finally {
            await held.release();
        }
    }, 30_000);

    it('gives the server a time limit on each of its two writes — the delete as well, which waits for the same commit when the counter exists already', async () => {
        const userId = newUserId();
        const sent = await commandsSentOver((store) => closeAccountToCommits(userId, { timeoutMS: 5000, store }));

        expect(sent.map(({ name }) => name)).toEqual(['update', 'delete']);
        sent.forEach(({ maxTimeMS }) => {
            expect(maxTimeMS).toBeGreaterThan(0);
            expect(maxTimeMS).toBeLessThanOrEqual(5000);
        });
        expect((await commandsSentOver((store) => closeAccountToCommits(userId, { store }))).map(({ maxTimeMS }) => maxTimeMS)).toEqual([undefined, undefined]);
    });

    it('bounds both of its writes when asked to', async () => {
        const userId = newUserId();
        const held = await holdingTheCounter(userId);
        try {
            const started = performance.now();
            await expect(closeAccountToCommits(userId, { timeoutMS: 300 })).rejects.toBeInstanceOf(MongoOperationTimeoutError);
            expect(performance.now() - started).toBeLessThan(10_000);
        } finally {
            await held.release();
        }
    }, 30_000);
});

describe('the collections of the door', () => {
    it('exist once the loader has run, so that no commit has to create one inside its transaction', async () => {
        const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name);
        expect(names).toEqual(expect.arrayContaining(['userSyncState', 'entityTombstones', 'deletedUsers', 'operations', 'items']));
    });
});
