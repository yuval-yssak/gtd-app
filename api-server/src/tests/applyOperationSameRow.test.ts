// The apply pipeline against a row that changes under it: several ops for one row in one pushed
// batch, and another writer landing between the pipeline's read of a row and its write.
import dayjs from 'dayjs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import itemsDAO from '../dataAccess/itemsDAO.js';
import operationsDAO from '../dataAccess/operationsDAO.js';
import { applyAndPublishOperations, applyAndPublishOperationWithOutcome, type RawOperation } from '../lib/applyOperation.js';
import { writeStamped } from '../lib/monotonicStamp.js';
import { restampedRows } from '../lib/restampedRows.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import type { ItemInterface } from '../types/entities.js';
import { beforeFirstWrite, beforeWrites } from './faultInjection.js';

const USER = 'user-same-row';
const ITEM_ID = 'item-1';
const DEVICE = { deviceId: 'device-1', suppressGCalPushback: true };
const T0 = '2026-05-08T10:00:00.000Z';
const T1 = '2026-05-08T10:01:00.000Z';
const T2 = '2026-05-08T10:02:00.000Z';
const T3 = '2026-05-08T10:03:00.000Z';
/** Enough repeats to catch an ordering that only holds by luck (the parallel apply lost about half of them). */
const REPEATS = 15;

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([db.collection('items').deleteMany({}), db.collection('operations').deleteMany({})]);
});

function makeItem(overrides: Partial<ItemInterface> = {}): ItemInterface {
    return { _id: ITEM_ID, user: USER, status: 'inbox', title: 'Original', createdTs: T0, updatedTs: T0, ...overrides };
}

const createOp = (snapshot: ItemInterface): RawOperation => ({ entityType: 'item', entityId: snapshot._id ?? ITEM_ID, opType: 'create', snapshot });
const updateOp = (snapshot: ItemInterface): RawOperation => ({ entityType: 'item', entityId: snapshot._id ?? ITEM_ID, opType: 'update', snapshot });
const deleteOp = (entityId = ITEM_ID): RawOperation => ({ entityType: 'item', entityId, opType: 'delete', snapshot: null });

const storedItem = (itemId = ITEM_ID) => itemsDAO.findByOwnerAndId(itemId, USER);

/** The op log as a device pulls it: `(ts, _id)` order. */
const opLog = () => operationsDAO.findArray({ user: USER }, { sort: { ts: 1, _id: 1 } });

async function resetRows(): Promise<void> {
    await Promise.all([db.collection('items').deleteMany({}), db.collection('operations').deleteMany({})]);
}

/** The Google link as pushback stamps it after a create: server-written, monotonic, with its own clock. */
async function stampCalendarLink(clock: string): Promise<void> {
    await writeStamped(itemsDAO, {
        filter: { _id: ITEM_ID, user: USER },
        set: { calendarEventId: 'evt-1', calendarIntegrationId: 'int-1', calendarSyncConfigId: 'cfg-1' },
        clock,
    });
}

describe('one batch, several ops for the same row — applied in batch order', () => {
    it('two updates: the later one in the batch is what the server stores, every time', async () => {
        for (const _run of Array.from({ length: REPEATS })) {
            await resetRows();
            await itemsDAO.insertOne(makeItem());

            const { outcomes } = await applyAndPublishOperations(
                USER,
                [updateOp(makeItem({ title: 'First edit', updatedTs: T1 })), updateOp(makeItem({ title: 'Second edit', updatedTs: T2 }))],
                DEVICE,
            );

            expect(outcomes).toEqual(['applied', 'applied']);
            expect(await storedItem()).toMatchObject({ title: 'Second edit', updatedTs: T2 });
            expect((await opLog()).map((op) => (op.snapshot as ItemInterface).title)).toEqual(['First edit', 'Second edit']);
        }
    });

    it('two updates, the newer one first: the older one loses last-write-wins instead of overwriting it', async () => {
        for (const _run of Array.from({ length: REPEATS })) {
            await resetRows();
            await itemsDAO.insertOne(makeItem());

            const { outcomes } = await applyAndPublishOperations(
                USER,
                [updateOp(makeItem({ title: 'Newer', updatedTs: T2 })), updateOp(makeItem({ title: 'Older', updatedTs: T1 }))],
                DEVICE,
            );

            expect(outcomes).toEqual(['applied', 'skipped_stale']);
            expect(await storedItem()).toMatchObject({ title: 'Newer', updatedTs: T2 });
        }
    });

    it('create then delete: the row is gone, and the delete op carries the row it removed', async () => {
        for (const _run of Array.from({ length: REPEATS })) {
            await resetRows();

            const { outcomes } = await applyAndPublishOperations(USER, [createOp(makeItem({ title: 'Short-lived' })), deleteOp()], DEVICE);

            expect(outcomes).toEqual(['applied', 'applied']);
            expect(await storedItem()).toBeNull();
            const log = await opLog();
            expect(log.map((op) => op.opType)).toEqual(['create', 'delete']);
            expect(log[1]?.snapshot).toMatchObject({ _id: ITEM_ID, title: 'Short-lived' });
        }
    });

    it('create then update: the update lands on the row the create made instead of being quarantined', async () => {
        for (const _run of Array.from({ length: REPEATS })) {
            await resetRows();

            const { ops, outcomes } = await applyAndPublishOperations(
                USER,
                [createOp(makeItem({ title: 'Created' })), updateOp(makeItem({ title: 'Edited right after', updatedTs: T1 }))],
                DEVICE,
            );

            expect(outcomes).toEqual(['applied', 'applied']);
            expect(ops.some((op) => op.notApplied)).toBe(false);
            expect(await storedItem()).toMatchObject({ title: 'Edited right after', updatedTs: T1 });
            expect((await opLog()).map((op) => op.opType)).toEqual(['create', 'update']);
        }
    });

    it('two future-stamped updates: both are clamped, the second is stored, and both are reported as restamped', async () => {
        await itemsDAO.insertOne(makeItem());
        const firstFutureTs = dayjs().add(3, 'minute').toISOString();
        const secondFutureTs = dayjs().add(4, 'minute').toISOString();
        const pushed = [
            updateOp(makeItem({ title: 'First edit', updatedTs: firstFutureTs })),
            updateOp(makeItem({ title: 'Second edit', updatedTs: secondFutureTs })),
        ];

        const applied = await applyAndPublishOperations(USER, pushed, DEVICE);

        const stored = await storedItem();
        expect(stored?.title).toBe('Second edit');
        expect(stored && stored.updatedTs <= dayjs().toISOString()).toBe(true);
        expect((await opLog()).map((op) => (op.snapshot as ItemInterface).title)).toEqual(['First edit', 'Second edit']);
        expect(restampedRows(pushed, applied)).toEqual([
            { entityType: 'item', entityId: ITEM_ID, pushedUpdatedTs: firstFutureTs, updatedTs: stored?.updatedTs },
            { entityType: 'item', entityId: ITEM_ID, pushedUpdatedTs: secondFutureTs, updatedTs: stored?.updatedTs },
        ]);
    });

    it('a later op sees the server-owned fields an earlier op of the batch carried forward', async () => {
        await itemsDAO.insertOne(
            makeItem({ status: 'calendar', timeStart: '2026-06-01T09:00:00Z', timeEnd: '2026-06-01T10:00:00Z', calendarEventId: 'evt-1', rank: 'm' }),
        );
        const withoutServerFields = (title: string, updatedTs: string) =>
            updateOp(makeItem({ status: 'calendar', timeStart: '2026-06-01T09:00:00Z', timeEnd: '2026-06-01T10:00:00Z', title, updatedTs }));

        await applyAndPublishOperations(USER, [withoutServerFields('First edit', T1), withoutServerFields('Second edit', T2)], DEVICE);

        expect(await storedItem()).toMatchObject({ title: 'Second edit', calendarEventId: 'evt-1', rank: 'm' });
    });

    it('ops for different rows still all land, in batch order in the log', async () => {
        const rows = ['a', 'b', 'c', 'd'].map((id) => makeItem({ _id: `item-${id}`, title: id }));

        const { outcomes } = await applyAndPublishOperations(
            USER,
            [...rows.map(createOp), updateOp(makeItem({ _id: 'item-a', title: 'a2', updatedTs: T1 }))],
            DEVICE,
        );

        expect(outcomes).toEqual(['applied', 'applied', 'applied', 'applied', 'applied']);
        expect((await storedItem('item-a'))?.title).toBe('a2');
        expect((await opLog()).map((op) => (op.snapshot as ItemInterface).title)).toEqual(['a', 'b', 'c', 'd', 'a2']);
    });

    it('an op that fails keeps the ops applied before it in the log, so devices still learn of rows that did change', async () => {
        vi.spyOn(itemsDAO, 'deleteByOwner').mockRejectedValue(new Error('mongo went away'));

        await expect(
            applyAndPublishOperations(USER, [createOp(makeItem({ _id: 'item-kept', title: 'Kept' })), createOp(makeItem()), deleteOp()], DEVICE),
        ).rejects.toThrow('mongo went away');

        expect((await storedItem('item-kept'))?.title).toBe('Kept');
        expect((await opLog()).map((op) => `${op.opType}:${op.entityId}`).sort()).toEqual(['create:item-1', 'create:item-kept']);
    });
});

describe('another writer lands between the read of the row and its write', () => {
    it.each([
        ['single op', (raw: RawOperation) => applyAndPublishOperationWithOutcome(USER, raw, DEVICE).then(({ outcome }) => outcome)],
        ['batch', (raw: RawOperation) => applyAndPublishOperations(USER, [raw], DEVICE).then(({ outcomes }) => outcomes[0])],
    ])('%s: a Google link stamped in the gap survives an edit that is newer than the stamp', async (_path, push) => {
        await itemsDAO.insertOne(makeItem({ status: 'calendar', timeStart: '2026-06-01T09:00:00Z', timeEnd: '2026-06-01T10:00:00Z' }));
        beforeFirstWrite(itemsDAO, () => stampCalendarLink(T1));

        const outcome = await push(
            updateOp(makeItem({ status: 'calendar', timeStart: '2026-06-01T09:00:00Z', timeEnd: '2026-06-01T10:00:00Z', title: 'Edited', updatedTs: T2 })),
        );

        expect(outcome).toBe('applied');
        expect(await storedItem()).toMatchObject({ title: 'Edited', updatedTs: T2, calendarEventId: 'evt-1', calendarIntegrationId: 'int-1' });
        expect((await opLog()).at(-1)?.snapshot).toMatchObject({ title: 'Edited', calendarEventId: 'evt-1' });
    });

    it.each([
        ['single op', (raw: RawOperation) => applyAndPublishOperationWithOutcome(USER, raw, DEVICE).then(({ outcome }) => outcome)],
        ['batch', (raw: RawOperation) => applyAndPublishOperations(USER, [raw], DEVICE).then(({ outcomes }) => outcomes[0])],
    ])('%s: an edit older than the stamp loses to it — the link stays and updatedTs does not go backwards', async (_path, push) => {
        await itemsDAO.insertOne(makeItem({ status: 'calendar', timeStart: '2026-06-01T09:00:00Z', timeEnd: '2026-06-01T10:00:00Z' }));
        beforeFirstWrite(itemsDAO, () => stampCalendarLink(T3));

        const outcome = await push(
            updateOp(makeItem({ status: 'calendar', timeStart: '2026-06-01T09:00:00Z', timeEnd: '2026-06-01T10:00:00Z', title: 'Edited', updatedTs: T2 })),
        );

        expect(outcome).toBe('skipped_stale');
        expect(await storedItem()).toMatchObject({ title: 'Original', updatedTs: T3, calendarEventId: 'evt-1' });
    });

    it('a sync anchor written in the gap without touching updatedTs is carried, not erased', async () => {
        await itemsDAO.insertOne(
            makeItem({ status: 'calendar', timeStart: '2026-06-01T09:00:00Z', timeEnd: '2026-06-01T10:00:00Z', calendarEventId: 'evt-1' }),
        );
        beforeFirstWrite(itemsDAO, async () => {
            await itemsDAO.updateOne({ _id: ITEM_ID, user: USER }, { $set: { lastPushedToGCalTs: T1 } });
        });

        await applyAndPublishOperationWithOutcome(
            USER,
            updateOp(makeItem({ status: 'calendar', timeStart: '2026-06-01T09:00:00Z', timeEnd: '2026-06-01T10:00:00Z', title: 'Edited', updatedTs: T2 })),
            DEVICE,
        );

        expect(await storedItem()).toMatchObject({ title: 'Edited', calendarEventId: 'evt-1', lastPushedToGCalTs: T1 });
    });

    it('a row deleted in the gap is not resurrected by the update', async () => {
        await itemsDAO.insertOne(makeItem());
        beforeFirstWrite(itemsDAO, () => itemsDAO.deleteByOwner(ITEM_ID, USER));

        const { op, outcome } = await applyAndPublishOperationWithOutcome(USER, updateOp(makeItem({ title: 'Edited', updatedTs: T1 })), DEVICE);

        expect(outcome).toBe('skipped_missing');
        expect(op.notApplied).toBe(true);
        expect(await storedItem()).toBeNull();
    });

    it('a concurrent create of the same row is resolved by last-write-wins, not surfaced as a duplicate-key failure', async () => {
        beforeFirstWrite(itemsDAO, async () => {
            await db.collection<ItemInterface>('items').insertOne(makeItem({ title: 'Created concurrently, newer', updatedTs: T2 }));
        });

        const { op, outcome } = await applyAndPublishOperationWithOutcome(USER, createOp(makeItem({ title: 'Created here, older', updatedTs: T1 })), DEVICE);

        expect(outcome).toBe('skipped_stale');
        expect(op.notApplied).toBeUndefined();
        expect(await storedItem()).toMatchObject({ title: 'Created concurrently, newer', updatedTs: T2 });
    });

    it('a concurrent create that is older is replaced by this one', async () => {
        beforeFirstWrite(itemsDAO, async () => {
            await db.collection<ItemInterface>('items').insertOne(makeItem({ title: 'Created concurrently, older', updatedTs: T1 }));
        });

        const { outcome } = await applyAndPublishOperationWithOutcome(USER, createOp(makeItem({ title: 'Created here, newer', updatedTs: T2 })), DEVICE);

        expect(outcome).toBe('applied');
        expect(await storedItem()).toMatchObject({ title: 'Created here, newer', updatedTs: T2 });
    });

    it('a create whose id another account owns is refused, and that account’s row is untouched', async () => {
        await db.collection<ItemInterface>('items').insertOne(makeItem({ user: 'someone-else', title: 'Theirs' }));

        const { op, outcome } = await applyAndPublishOperationWithOutcome(USER, createOp(makeItem({ title: 'Mine', updatedTs: T2 })), DEVICE);

        expect(outcome).toBe('skipped_duplicate_key');
        expect(op.notApplied).toBe(true);
        expect(await db.collection<ItemInterface>('items').findOne({ _id: ITEM_ID })).toMatchObject({ user: 'someone-else', title: 'Theirs' });
    });

    it('gives up with an error, changing nothing more, when the row changes under every attempt', async () => {
        await itemsDAO.insertOne(makeItem());
        const clock = { minute: 10 };
        beforeWrites(itemsDAO, { writes: 50 }, async () => {
            clock.minute += 1;
            await stampCalendarLink(`2026-05-08T10:${clock.minute}:00.000Z`);
        });

        await expect(
            applyAndPublishOperationWithOutcome(USER, updateOp(makeItem({ title: 'Never lands', updatedTs: '2026-05-08T11:30:00.000Z' })), DEVICE),
        ).rejects.toThrow(/kept changing/);

        expect((await storedItem())?.title).toBe('Original');
        expect(await opLog()).toEqual([]);
    });
});
