import dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));
vi.mock('../lib/calendarHorizon', () => ({
    getCalendarHorizonMonths: () => 2,
}));

import { deleteFutureItemsFromDate } from '../db/routineItemHelpers';
import { splitRoutine } from '../db/routineSplit';
import { waitForPendingFlush } from '../db/syncHelpers';
import type { MyDB, StoredItem, StoredRoutine, SyncOperation } from '../types/MyDB';
import { openTestDB } from './openTestDB';

const USER_ID = 'user-1';

function buildRoutine(overrides: Partial<StoredRoutine> = {}): StoredRoutine {
    return {
        _id: 'routine-1',
        userId: USER_ID,
        title: 'Daily standup',
        routineType: 'calendar',
        rrule: 'FREQ=DAILY;INTERVAL=1',
        template: {},
        active: true,
        createdTs: '2025-01-01T00:00:00.000Z',
        updatedTs: '2025-01-01T00:00:00.000Z',
        calendarItemTemplate: { timeOfDay: '09:00', duration: 30 },
        ...overrides,
    };
}

function buildItem(overrides: Partial<StoredItem> = {}): StoredItem {
    return {
        _id: `item-${Math.random().toString(36).slice(2, 8)}`,
        userId: USER_ID,
        status: 'calendar',
        title: 'Daily standup',
        createdTs: '2025-01-01T00:00:00.000Z',
        updatedTs: '2025-01-01T00:00:00.000Z',
        routineId: 'routine-1',
        ...overrides,
    };
}

let db: IDBPDatabase<MyDB>;

beforeEach(async () => {
    db = await openTestDB();
});

afterEach(async () => {
    await waitForPendingFlush().catch(() => {});
    db.close();
    vi.clearAllMocks();
});

/** Makes the queue refuse ops of one kind, as a tab dying before that step would leave them unwritten. */
function refuseQueueing(isRefused: (op: SyncOperation) => boolean) {
    const add = IDBObjectStore.prototype.add;
    const refusing = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value: SyncOperation, key?: IDBValidKey) {
        if (isRefused(value)) {
            throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        return add.call(this, value, key);
    });
    onTestFinished(() => refusing.mockRestore());
}

// ── deleteFutureItemsFromDate ────────────────────────────────────────────────

describe('deleteFutureItemsFromDate', () => {
    it('deletes items with timeStart on or after fromDate', async () => {
        await db.put('items', buildItem({ _id: 'past', timeStart: '2025-03-01T09:00:00Z' }));
        await db.put('items', buildItem({ _id: 'on-date', timeStart: '2025-03-10T09:00:00Z' }));
        await db.put('items', buildItem({ _id: 'future', timeStart: '2025-03-20T09:00:00Z' }));

        await deleteFutureItemsFromDate(db, USER_ID, 'routine-1', '2025-03-10');

        const remaining = await db.getAllFromIndex('items', 'userId', USER_ID);
        expect(remaining.map((i) => i._id).sort()).toEqual(['past']);
    });

    it('queues delete sync ops for each deleted item', async () => {
        await db.put('items', buildItem({ _id: 'future-1', timeStart: '2025-04-01T09:00:00Z' }));
        await db.put('items', buildItem({ _id: 'future-2', timeStart: '2025-04-02T09:00:00Z' }));

        await deleteFutureItemsFromDate(db, USER_ID, 'routine-1', '2025-04-01');

        const ops = await db.getAll('syncOperations');
        const deleteOps = ops.filter((op) => op.opType === 'delete');
        expect(deleteOps).toHaveLength(2);
    });

    it('leaves items from other routines untouched', async () => {
        await db.put('items', buildItem({ _id: 'other-routine', routineId: 'routine-2', timeStart: '2025-04-01T09:00:00Z' }));
        await db.put('items', buildItem({ _id: 'mine', routineId: 'routine-1', timeStart: '2025-04-01T09:00:00Z' }));

        await deleteFutureItemsFromDate(db, USER_ID, 'routine-1', '2025-04-01');

        const remaining = await db.getAllFromIndex('items', 'userId', USER_ID);
        expect(remaining.map((i) => i._id)).toEqual(['other-routine']);
    });

    it('leaves non-calendar items untouched', async () => {
        await db.put('items', buildItem({ _id: 'done-item', status: 'done', timeStart: '2025-04-01T09:00:00Z' }));

        await deleteFutureItemsFromDate(db, USER_ID, 'routine-1', '2025-04-01');

        const remaining = await db.getAllFromIndex('items', 'userId', USER_ID);
        expect(remaining).toHaveLength(1);
    });
});

// ── splitRoutine ─────────────────────────────────────────────────────────────

describe('splitRoutine', () => {
    // An ordinary schedule edit on a routine with history splits it: the tail takes the routine's
    // place in the /routines manual order (the capped head goes to Paused).
    it("gives the tail the original routine's manual-order rank while it stays in the same group", async () => {
        const original = buildRoutine({ rank: 'a5' });
        await db.put('routines', original);

        const tail = await splitRoutine(
            db,
            USER_ID,
            original,
            {
                routineType: 'calendar',
                title: 'Daily standup',
                rrule: 'FREQ=DAILY;INTERVAL=1',
                template: {},
                calendarItemTemplate: { timeOfDay: '10:00', duration: 30 },
            },
            '2025-06-01',
        );

        expect(tail.rank).toBe('a5');
    });

    it('leaves the tail unranked when the split moves it to another frequency group', async () => {
        const original = buildRoutine({ rank: 'a5' });
        await db.put('routines', original);

        const tail = await splitRoutine(
            db,
            USER_ID,
            original,
            {
                routineType: 'calendar',
                title: 'Weekly standup',
                rrule: 'FREQ=WEEKLY;BYDAY=MO',
                template: {},
                calendarItemTemplate: { timeOfDay: '10:00', duration: 30 },
            },
            '2025-06-01',
        );

        expect(tail).not.toHaveProperty('rank');
    });

    it('caps the original routine with UNTIL and creates a new tail routine', async () => {
        const original = buildRoutine();
        await db.put('routines', original);

        const tail = await splitRoutine(
            db,
            USER_ID,
            original,
            {
                routineType: 'calendar',
                title: 'Updated standup',
                rrule: 'FREQ=DAILY;INTERVAL=1',
                template: {},
                calendarItemTemplate: { timeOfDay: '10:00', duration: 30 },
            },
            '2025-06-01',
        );

        // Original routine should have UNTIL appended
        const updatedOriginal = await db.get('routines', 'routine-1');
        expect(updatedOriginal?.rrule).toContain('UNTIL=');
        expect(updatedOriginal?.rrule).toContain('20250531T235959Z');

        // Tail routine should exist with the new properties
        expect(tail._id).not.toBe('routine-1');
        expect(tail.title).toBe('Updated standup');
        expect(tail.splitFromRoutineId).toBe('routine-1');
        expect(tail.calendarItemTemplate?.timeOfDay).toBe('10:00');
        expect(tail.active).toBe(true);

        // Tail should be in IDB
        const stored = await db.get('routines', tail._id);
        expect(stored?.title).toBe('Updated standup');
    });

    it('marks the original routine inactive after split', async () => {
        const original = buildRoutine();
        await db.put('routines', original);

        await splitRoutine(
            db,
            USER_ID,
            original,
            {
                routineType: 'calendar',
                title: 'Updated standup',
                rrule: 'FREQ=DAILY;INTERVAL=1',
                template: {},
                calendarItemTemplate: { timeOfDay: '10:00', duration: 30 },
            },
            '2025-06-01',
        );

        const updatedOriginal = await db.get('routines', 'routine-1');
        expect(updatedOriginal?.active).toBe(false);
    });

    it('does not carry calendarEventId from the original to the tail', async () => {
        const original = buildRoutine({ calendarEventId: 'gcal-event-123' });
        await db.put('routines', original);

        const tail = await splitRoutine(
            db,
            USER_ID,
            original,
            {
                routineType: 'calendar',
                title: 'Updated standup',
                rrule: 'FREQ=DAILY;INTERVAL=1',
                template: {},
                calendarItemTemplate: { timeOfDay: '09:00', duration: 30 },
            },
            '2025-06-01',
        );

        expect(tail.calendarEventId).toBeUndefined();
    });

    it('deletes future items from the original and generates items for the tail', async () => {
        const original = buildRoutine();
        await db.put('routines', original);

        // Seed a future item that should be deleted
        await db.put('items', buildItem({ _id: 'future-item', timeStart: '2025-07-01T09:00:00Z' }));
        // Seed a past item that should be kept
        await db.put('items', buildItem({ _id: 'past-item', timeStart: '2025-03-01T09:00:00Z' }));

        await splitRoutine(
            db,
            USER_ID,
            original,
            {
                routineType: 'calendar',
                title: 'Updated standup',
                rrule: 'FREQ=DAILY;INTERVAL=1',
                template: {},
                calendarItemTemplate: { timeOfDay: '09:00', duration: 30 },
            },
            '2025-06-01',
        );

        const allItems = await db.getAllFromIndex('items', 'userId', USER_ID);
        // Past item should remain; future-item should be deleted; tail items should be generated
        const pastItem = allItems.find((i) => i._id === 'past-item');
        expect(pastItem).toBeDefined();

        const futureItem = allItems.find((i) => i._id === 'future-item');
        expect(futureItem).toBeUndefined();

        // Tail items should have been generated (at least one)
        const tailItems = allItems.filter((i) => i.routineId !== 'routine-1');
        expect(tailItems.length).toBeGreaterThan(0);
    });

    it('sets createdTs on the tail routine to the split date', async () => {
        const original = buildRoutine();
        await db.put('routines', original);

        const tail = await splitRoutine(
            db,
            USER_ID,
            original,
            {
                routineType: 'calendar',
                title: 'Updated standup',
                rrule: 'FREQ=DAILY;INTERVAL=1',
                template: {},
                calendarItemTemplate: { timeOfDay: '09:00', duration: 30 },
            },
            '2025-06-01',
        );

        expect(dayjs(tail.createdTs).format('YYYY-MM-DD')).toBe('2025-06-01');
    });

    it('prunes routineExceptions past the split date on the capped original', async () => {
        const original = buildRoutine({
            routineExceptions: [
                { date: '2025-05-10', type: 'modified', newTimeStart: '2025-05-10T11:00:00Z', newTimeEnd: '2025-05-10T12:00:00Z' },
                { date: '2025-06-15', type: 'modified', newTimeStart: '2025-06-15T11:00:00Z', newTimeEnd: '2025-06-15T12:00:00Z' },
                { date: '2025-07-01', type: 'skipped' },
            ],
        });
        await db.put('routines', original);

        await splitRoutine(
            db,
            USER_ID,
            original,
            {
                routineType: 'calendar',
                title: 'Updated standup',
                rrule: 'FREQ=DAILY;INTERVAL=1',
                template: {},
                calendarItemTemplate: { timeOfDay: '09:00', duration: 30 },
            },
            '2025-06-01',
        );

        const capped = await db.get('routines', 'routine-1');
        // Only the May 10 exception falls before the June 1 split date; the others are orphaned.
        expect(capped?.routineExceptions?.map((e) => e.date)).toEqual(['2025-05-10']);
    });

    it('drops the routineExceptions field entirely when all exceptions were past UNTIL', async () => {
        const original = buildRoutine({
            routineExceptions: [{ date: '2025-07-15', type: 'skipped' }],
        });
        await db.put('routines', original);

        await splitRoutine(
            db,
            USER_ID,
            original,
            {
                routineType: 'calendar',
                title: 'Updated standup',
                rrule: 'FREQ=DAILY;INTERVAL=1',
                template: {},
                calendarItemTemplate: { timeOfDay: '09:00', duration: 30 },
            },
            '2025-06-01',
        );

        const capped = await db.get('routines', 'routine-1');
        expect(capped?.routineExceptions).toBeUndefined();
    });

    it('queues sync ops for the capped original, deleted items, new tail, and generated items', async () => {
        const original = buildRoutine();
        await db.put('routines', original);
        await db.put('items', buildItem({ _id: 'to-delete', timeStart: '2025-07-01T09:00:00Z' }));

        await splitRoutine(
            db,
            USER_ID,
            original,
            {
                routineType: 'calendar',
                title: 'Updated standup',
                rrule: 'FREQ=DAILY;INTERVAL=1',
                template: {},
                calendarItemTemplate: { timeOfDay: '09:00', duration: 30 },
            },
            '2025-06-01',
        );

        const ops = await db.getAll('syncOperations');
        const routineOps = ops.filter((op) => op.entityType === 'routine');
        const itemOps = ops.filter((op) => op.entityType === 'item');

        // 1 update for the capped original + 1 create for the tail
        const routineUpdateOps = routineOps.filter((op) => op.opType === 'update');
        const routineCreateOps = routineOps.filter((op) => op.opType === 'create');
        expect(routineUpdateOps).toHaveLength(1);
        expect(routineCreateOps).toHaveLength(1);

        // Capped original's update snapshot carries active: false
        const cappedSnapshot = routineUpdateOps[0]?.snapshot as StoredRoutine | null;
        expect(cappedSnapshot?.active).toBe(false);
        expect(cappedSnapshot?.rrule).toContain('UNTIL=');

        // Tail create snapshot stays active: true
        const tailSnapshot = routineCreateOps[0]?.snapshot as StoredRoutine | null;
        expect(tailSnapshot?.active).toBe(true);

        // At least 1 delete op (for the deleted future item)
        expect(itemOps.filter((op) => op.opType === 'delete').length).toBeGreaterThanOrEqual(1);
        // Generated items create ops
        expect(itemOps.filter((op) => op.opType === 'create').length).toBeGreaterThan(0);
    });
});

describe('splitRoutine — startDate + nextAction', () => {
    it('propagates startDate from editedFields onto the tail routine', async () => {
        const original = buildRoutine({ _id: 'orig-sd', createdTs: '2025-01-01T00:00:00.000Z' });
        await db.put('routines', original);
        await db.put('items', buildItem({ _id: 'past-item', routineId: 'orig-sd', timeStart: '2025-02-01T09:00:00' }));

        const newStart = '2026-06-15';
        const tail = await splitRoutine(
            db,
            USER_ID,
            original,
            {
                title: original.title,
                routineType: original.routineType,
                rrule: original.rrule,
                template: original.template,
                ...(original.calendarItemTemplate ? { calendarItemTemplate: original.calendarItemTemplate } : {}),
                startDate: newStart,
            },
            '2026-04-23',
        );

        expect(tail.startDate).toBe(newStart);
        const stored = await db.get('routines', tail._id);
        expect(stored?.startDate).toBe(newStart);
    });

    it('nextAction split: does not throw (no calendarItemTemplate) and seeds first item immediately', async () => {
        const { calendarItemTemplate: _omit, ...base } = buildRoutine({ _id: 'orig-nx', routineType: 'nextAction', rrule: 'FREQ=DAILY' });
        const original: StoredRoutine = base;
        await db.put('routines', original);

        const tail = await splitRoutine(
            db,
            USER_ID,
            original,
            {
                title: original.title,
                routineType: 'nextAction',
                rrule: 'FREQ=DAILY',
                template: original.template,
            },
            '2026-04-23',
        );

        expect(tail.routineType).toBe('nextAction');
        const tailItems = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === tail._id);
        expect(tailItems).toHaveLength(1);
        expect(tailItems[0]?.status).toBe('nextAction');
    });

    it('nextAction split with future startDate: skips seeding (boot-tick materializes later)', async () => {
        const { calendarItemTemplate: _omit2, ...base2 } = buildRoutine({ _id: 'orig-nx-f', routineType: 'nextAction', rrule: 'FREQ=DAILY' });
        const original: StoredRoutine = base2;
        await db.put('routines', original);

        const futureStart = dayjs().add(30, 'day').format('YYYY-MM-DD');
        const tail = await splitRoutine(
            db,
            USER_ID,
            original,
            {
                title: original.title,
                routineType: 'nextAction',
                rrule: 'FREQ=DAILY',
                template: original.template,
                startDate: futureStart,
            },
            '2026-04-23',
        );

        const tailItems = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === tail._id);
        expect(tailItems).toHaveLength(0);
    });
});

describe('splitRoutine — nextAction head cleanup', () => {
    it('trashes the head open native nextAction item (any date) so the tail seed cannot duplicate it', async () => {
        const { calendarItemTemplate: _omit, ...base } = buildRoutine({ _id: 'orig-nx-open', routineType: 'nextAction', rrule: 'FREQ=DAILY' });
        const original: StoredRoutine = base;
        await db.put('routines', original);
        // Past-due open item — deleteFutureItemsFromDate never matches it (calendar-only), so
        // this locks in the dedicated nextAction head cleanup.
        await db.put('items', buildItem({ _id: 'open-na', routineId: 'orig-nx-open', status: 'nextAction', expectedBy: '2025-02-01' }));

        const tail = await splitRoutine(
            db,
            USER_ID,
            original,
            { title: original.title, routineType: 'nextAction', rrule: 'FREQ=DAILY', template: original.template },
            dayjs().add(1, 'day').format('YYYY-MM-DD'),
        );

        const headItem = await db.get('items', 'open-na');
        expect(headItem?.status).toBe('trash');
        const tailItems = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === tail._id && i.status === 'nextAction');
        expect(tailItems).toHaveLength(1);
    });

    it('type-switch split (nextAction head → calendar tail): head open item trashed, tail fills the horizon', async () => {
        const { calendarItemTemplate: _omit, ...base } = buildRoutine({ _id: 'orig-nx-sw', routineType: 'nextAction', rrule: 'FREQ=DAILY' });
        const original: StoredRoutine = base;
        await db.put('routines', original);
        await db.put('items', buildItem({ _id: 'open-na-sw', routineId: 'orig-nx-sw', status: 'nextAction', expectedBy: dayjs().format('YYYY-MM-DD') }));

        const tail = await splitRoutine(
            db,
            USER_ID,
            original,
            {
                title: original.title,
                routineType: 'calendar',
                rrule: 'FREQ=DAILY',
                template: original.template,
                calendarItemTemplate: { timeOfDay: '09:00', duration: 30 },
            },
            dayjs().add(1, 'day').format('YYYY-MM-DD'),
        );

        const headItem = await db.get('items', 'open-na-sw');
        expect(headItem?.status).toBe('trash');
        const tailItems = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === tail._id);
        expect(tailItems.length).toBeGreaterThan(0);
        expect(tailItems.every((i) => i.status === 'calendar')).toBe(true);
    });

    it('leaves transformed (waitingFor) items of a nextAction head untouched', async () => {
        const { calendarItemTemplate: _omit, ...base } = buildRoutine({ _id: 'orig-nx-tf', routineType: 'nextAction', rrule: 'FREQ=DAILY' });
        const original: StoredRoutine = base;
        await db.put('routines', original);
        await db.put('items', buildItem({ _id: 'transformed-wf', routineId: 'orig-nx-tf', status: 'waitingFor' }));

        await splitRoutine(
            db,
            USER_ID,
            original,
            { title: original.title, routineType: 'nextAction', rrule: 'FREQ=DAILY', template: original.template },
            dayjs().add(1, 'day').format('YYYY-MM-DD'),
        );

        const transformed = await db.get('items', 'transformed-wf');
        expect(transformed?.status).toBe('waitingFor');
    });
});

describe('splitRoutine — one local write', () => {
    it('writes neither the cap nor the deletions when the tail cannot be created', async () => {
        const original = buildRoutine();
        await db.put('routines', original);
        await db.put('items', buildItem({ _id: 'future', timeStart: '2099-03-20T09:00:00Z' }));
        refuseQueueing((op) => op.entityType === 'routine' && op.opType === 'create');

        await expect(splitRoutine(db, USER_ID, original, { ...original, title: 'Edited' }, '2099-03-10')).rejects.toThrow(/quota/i);

        expect(await db.get('routines', 'routine-1')).toEqual(original);
        expect(await db.get('items', 'future')).toBeDefined();
        expect(await db.getAll('syncOperations')).toEqual([]);
    });

    it("writes nothing at all when one of the calendar tail's horizon items cannot be queued", async () => {
        const original = buildRoutine();
        await db.put('routines', original);
        refuseQueueing((op) => op.entityType === 'item' && op.opType === 'create');

        await expect(splitRoutine(db, USER_ID, original, { ...original, title: 'Edited' }, dayjs().format('YYYY-MM-DD'))).rejects.toThrow(/quota/i);

        expect(await db.getAll('routines')).toEqual([original]);
        expect(await db.getAll('syncOperations')).toEqual([]);
    });

    it('a calendar tail is created together with its horizon items, already knowing the last date generated', async () => {
        const original = buildRoutine();
        await db.put('routines', original);

        const tail = await splitRoutine(db, USER_ID, original, { ...original, title: 'Edited' }, dayjs().format('YYYY-MM-DD'));

        const queued = await db.getAll('syncOperations');
        const tailItems = (await db.getAll('items')).filter((item) => item.routineId === tail._id);
        expect(tailItems.length).toBeGreaterThan(0);
        expect(new Set(queued.map((op) => op.writeIds?.join())).size).toBe(1);
        expect(queued.filter((op) => op.entityType === 'routine').map((op) => op.opType)).toEqual(['update', 'create']);
        expect((await db.get('routines', tail._id))?.lastGeneratedDate).toBe(
            tailItems
                .map((item) => item.timeStart?.slice(0, 10))
                .sort()
                .at(-1),
        );
    });

    it('queues the cap, the deletions and the tail in that order', async () => {
        const original = buildRoutine({ active: false });
        await db.put('routines', original);
        await db.put('items', buildItem({ _id: 'future', timeStart: '2099-03-20T09:00:00Z' }));

        const tail = await splitRoutine(db, USER_ID, original, { ...original, title: 'Edited' }, '2099-03-10');

        const queued = (await db.getAll('syncOperations')).filter((op) => op.entityId !== tail._id || op.opType === 'create');
        expect(queued.slice(0, 3).map((op) => `${op.opType}:${op.entityType}:${op.entityId}`)).toEqual([
            'update:routine:routine-1',
            'delete:item:future',
            `create:routine:${tail._id}`,
        ]);
        expect(new Set(queued.slice(0, 3).map((op) => op.queuedAt)).size).toBe(1);
    });
});
