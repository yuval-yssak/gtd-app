import dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));

import { partitionPastItemsByDoneness } from '../db/routineItemHelpers';
import { createRoutine, pauseRoutine, pauseRoutineById, removeRoutine, reorderRoutine, updateRoutine } from '../db/routineMutations';
import { waitForPendingFlush } from '../db/syncHelpers';
import { compareRank } from '../lib/itemRank';
import type { MyDB, StoredItem, StoredRoutine, SyncOperation } from '../types/MyDB';
import { openTestDB } from './openTestDB';

const USER_ID = 'user-1';
const OTHER_USER_ID = 'user-2';

function routineFields(): Omit<StoredRoutine, '_id' | 'createdTs' | 'updatedTs'> {
    return {
        userId: USER_ID,
        title: 'Weekly review',
        routineType: 'nextAction',
        rrule: 'FREQ=WEEKLY;BYDAY=MO',
        template: {},
        active: true,
    };
}

function calendarOccurrence(routineId: string, _id: string, timeStart: string): StoredItem {
    const now = dayjs().toISOString();
    return { _id, userId: USER_ID, status: 'calendar', title: 'Recording', routineId, timeStart, timeEnd: timeStart, createdTs: now, updatedTs: now };
}

function nextActionOccurrence(routineId: string, _id: string, expectedBy: string): StoredItem {
    const now = dayjs().toISOString();
    return { _id, userId: USER_ID, status: 'nextAction', title: 'Review', routineId, expectedBy, createdTs: now, updatedTs: now };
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

describe('createRoutine', () => {
    it('writes a routine to IDB and queues a create op', async () => {
        const routine = await createRoutine(db, routineFields());

        expect(routine.title).toBe('Weekly review');
        expect(routine.userId).toBe(USER_ID);
        expect(routine._id).toBeTruthy();
        expect(routine.createdTs).toBeTruthy();

        const stored = await db.get('routines', routine._id);
        expect(stored).toEqual(routine);

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(1);
        expect(ops[0]?.opType).toBe('create');
        expect(ops[0]?.entityType).toBe('routine');
        expect(ops[0]?.snapshot).toEqual(routine);
    });
});

describe('updateRoutine', () => {
    it('updates the routine and queues an update op', async () => {
        const routine = await createRoutine(db, routineFields());
        // Simulate the entity already being on the server
        await db.clear('syncOperations');

        const withPastTs = { ...routine, updatedTs: '2020-01-01T00:00:00.000Z' };
        const updated = await updateRoutine(db, { ...withPastTs, title: 'Daily standup' });

        expect(updated.title).toBe('Daily standup');
        expect(updated.updatedTs).not.toBe('2020-01-01T00:00:00.000Z');

        const stored = await db.get('routines', routine._id);
        expect(stored?.title).toBe('Daily standup');

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(1);
        expect(ops[0]?.opType).toBe('update');
        expect(ops[0]?.entityType).toBe('routine');
        expect(ops[0]?.snapshot).toEqual(updated);
    });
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

describe('removeRoutine', () => {
    it('trashes no item when the routine itself cannot be removed: both go in one write', async () => {
        const routine = await createRoutine(db, routineFields());
        await db.clear('syncOperations');
        const openItem = nextActionOccurrence(routine._id, 'open-1', '2099-01-01');
        await db.put('items', openItem);
        refuseQueueing((op) => op.entityType === 'routine' && op.opType === 'delete');

        await expect(removeRoutine(db, routine._id)).rejects.toThrow(/quota/i);

        expect(await db.get('items', 'open-1')).toEqual(openItem);
        expect(await db.get('routines', routine._id)).toBeDefined();
        expect(await db.getAll('syncOperations')).toEqual([]);
    });

    it('deletes the routine from IDB and queues a delete op', async () => {
        const routine = await createRoutine(db, routineFields());
        // Simulate the entity already being on the server
        await db.clear('syncOperations');

        await removeRoutine(db, routine._id);

        expect(await db.get('routines', routine._id)).toBeUndefined();

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(1);
        expect(ops[0]?.opType).toBe('delete');
        expect(ops[0]?.entityType).toBe('routine');
        expect(ops[0]?.snapshot).toBeNull();
    });

    it('trashes open items regardless of due date — unlike pause, delete has no forward-looking filter', async () => {
        const routine = await createRoutine(db, routineFields());
        await db.clear('syncOperations');

        const today = dayjs().format('YYYY-MM-DD');
        const yesterday = dayjs().subtract(1, 'day').format('YYYY-MM-DD');
        const openItem: StoredItem = {
            _id: 'open-1',
            userId: USER_ID,
            status: 'nextAction',
            title: 'open',
            routineId: routine._id,
            expectedBy: today,
            createdTs: today,
            updatedTs: today,
        };
        const pastDueItem: StoredItem = {
            _id: 'past-1',
            userId: USER_ID,
            status: 'nextAction',
            title: 'past-due',
            routineId: routine._id,
            expectedBy: yesterday,
            createdTs: yesterday,
            updatedTs: yesterday,
        };
        const doneItem: StoredItem = {
            _id: 'done-1',
            userId: USER_ID,
            status: 'done',
            title: 'done',
            routineId: routine._id,
            expectedBy: today,
            createdTs: today,
            updatedTs: today,
        };
        await db.put('items', openItem);
        await db.put('items', pastDueItem);
        await db.put('items', doneItem);

        await removeRoutine(db, routine._id);

        expect((await db.get('items', 'open-1'))?.status).toBe('trash');
        expect((await db.get('items', 'past-1'))?.status).toBe('trash');
        expect((await db.get('items', 'done-1'))?.status).toBe('done');

        const itemOps = (await db.getAll('syncOperations')).filter((o) => o.entityType === 'item');
        expect(itemOps.map((o) => o.entityId).sort()).toEqual(['open-1', 'past-1']);
    });

    it('is a clean no-op cascade when the routine has no open items', async () => {
        const routine = await createRoutine(db, routineFields());
        await db.clear('syncOperations');

        await removeRoutine(db, routine._id);

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(1);
        expect(ops[0]?.entityType).toBe('routine');
    });
});

describe('createRoutine — startDate', () => {
    it('round-trips startDate through IDB and the sync queue', async () => {
        const routine = await createRoutine(db, { ...routineFields(), startDate: '2026-06-15' });
        expect(routine.startDate).toBe('2026-06-15');
        const stored = await db.get('routines', routine._id);
        expect(stored?.startDate).toBe('2026-06-15');
        const ops = await db.getAll('syncOperations');
        expect((ops[0]?.snapshot as StoredRoutine | null)?.startDate).toBe('2026-06-15');
    });
});

describe('pauseRoutine', () => {
    it('flips active=false, trashes future open items, queues update ops', async () => {
        const routine = await createRoutine(db, routineFields());
        await db.clear('syncOperations');

        const now = new Date();
        const today = now.toISOString().slice(0, 10);
        const yesterday = new Date(now.getTime() - 24 * 3600 * 1000).toISOString().slice(0, 10);
        const tomorrow = new Date(now.getTime() + 24 * 3600 * 1000).toISOString().slice(0, 10);

        // Future open nextAction → should be trashed.
        const futureItem: StoredItem = {
            _id: 'future-1',
            userId: USER_ID,
            status: 'nextAction',
            title: 'future',
            routineId: routine._id,
            expectedBy: tomorrow,
            createdTs: today,
            updatedTs: today,
        };
        // Past-due open → invariant: left alone.
        const pastDueItem: StoredItem = {
            _id: 'past-1',
            userId: USER_ID,
            status: 'nextAction',
            title: 'past',
            routineId: routine._id,
            expectedBy: yesterday,
            createdTs: yesterday,
            updatedTs: yesterday,
        };
        // Done item → left alone (not an open item).
        const doneItem: StoredItem = {
            _id: 'done-1',
            userId: USER_ID,
            status: 'done',
            title: 'done',
            routineId: routine._id,
            expectedBy: tomorrow,
            createdTs: today,
            updatedTs: today,
        };
        await db.put('items', futureItem);
        await db.put('items', pastDueItem);
        await db.put('items', doneItem);

        await pauseRoutine(db, routine);

        expect((await db.get('routines', routine._id))?.active).toBe(false);
        expect((await db.get('items', 'future-1'))?.status).toBe('trash');
        expect((await db.get('items', 'past-1'))?.status).toBe('nextAction');
        expect((await db.get('items', 'done-1'))?.status).toBe('done');

        const ops = await db.getAll('syncOperations');
        // 1 item update + 1 routine update.
        const routineOps = ops.filter((o) => o.entityType === 'routine');
        const itemOps = ops.filter((o) => o.entityType === 'item');
        expect(routineOps).toHaveLength(1);
        expect(routineOps[0]?.opType).toBe('update');
        expect((routineOps[0]?.snapshot as StoredRoutine | null)?.active).toBe(false);
        expect(itemOps).toHaveLength(1);
        expect(itemOps[0]?.entityId).toBe('future-1');
    });

    it('drops exceptions from today on — the capped series no longer has them — and keeps earlier ones', async () => {
        const today = dayjs().format('YYYY-MM-DD');
        const yesterday = dayjs().subtract(1, 'day').format('YYYY-MM-DD');
        const nextMonth = dayjs().add(1, 'month').format('YYYY-MM-DD');
        const routine = await createRoutine(db, {
            ...routineFields(),
            routineType: 'calendar',
            routineExceptions: [
                { date: yesterday, type: 'modified' },
                { date: today, type: 'skipped' },
                { date: nextMonth, type: 'modified' },
            ],
        });
        await db.clear('syncOperations');

        await pauseRoutine(db, routine);

        const stored = await db.get('routines', routine._id);
        expect(stored?.routineExceptions?.map((e) => e.date)).toEqual([yesterday]);
        const [routineOp] = (await db.getAll('syncOperations')).filter((o) => o.entityType === 'routine');
        if (!routineOp) throw new Error('expected a routine update op');
        expect((routineOp.snapshot as StoredRoutine).routineExceptions?.map((e) => e.date)).toEqual([yesterday]);
    });

    // A paused calendar routine's future occurrences leave Google through the series cap alone: one
    // cancellation per occurrence would be dozens of writes, and Google rate-limits that burst.
    it('trashes a calendar routine’s future occurrences without cancelling each one in Google', async () => {
        const routine = await createRoutine(db, { ...routineFields(), routineType: 'calendar' });
        await db.clear('syncOperations');
        const occurrenceDates = [1, 8, 15].map((days) => dayjs().add(days, 'day').format('YYYY-MM-DDT21:15:00'));
        await Promise.all(occurrenceDates.map((timeStart, index) => db.put('items', calendarOccurrence(routine._id, `occ-${index}`, timeStart))));

        await pauseRoutine(db, routine);

        const itemOps = (await db.getAll('syncOperations')).filter((o) => o.entityType === 'item');
        expect(itemOps).toHaveLength(3);
        expect(itemOps.map((op) => op.gcalMeta)).toEqual(Array(3).fill({ sendUpdates: 'none', keepGoogleEvent: true, seriesCapped: true }));
    });

    // A resume regenerates these occurrences, and the server's unique index on the instance id
    // would skip every date a trashed row still holds — Google runs again, Done does not.
    it('frees each trashed occurrence’s Google instance id, on the row and on the op', async () => {
        const routine = await createRoutine(db, { ...routineFields(), routineType: 'calendar' });
        await db.clear('syncOperations');
        const timeStart = dayjs().add(1, 'day').format('YYYY-MM-DDT21:15:00');
        await db.put('items', { ...calendarOccurrence(routine._id, 'linked-occ', timeStart), calendarInstanceEventId: 'gcal-master_20990101T211500Z' });

        await pauseRoutine(db, routine);

        const trashed = await db.get('items', 'linked-occ');
        if (!trashed) throw new Error('expected the occurrence row');
        expect(trashed.status).toBe('trash');
        expect(trashed).not.toHaveProperty('calendarInstanceEventId');
        const itemOps = (await db.getAll('syncOperations')).filter((o) => o.entityType === 'item');
        expect(itemOps).toHaveLength(1);
        const [itemOp] = itemOps;
        if (!itemOp) throw new Error('expected one item op');
        expect(itemOp.snapshot).not.toHaveProperty('calendarInstanceEventId');
    });

    it('leaves a nextAction routine’s trashed items without a Google instruction', async () => {
        const routine = await createRoutine(db, routineFields());
        await db.clear('syncOperations');
        await db.put('items', nextActionOccurrence(routine._id, 'na-1', dayjs().add(1, 'day').format('YYYY-MM-DD')));

        await pauseRoutine(db, routine);

        const itemOps = (await db.getAll('syncOperations')).filter((o) => o.entityType === 'item');
        expect(itemOps).toHaveLength(1);
        const [itemOp] = itemOps;
        if (!itemOp) throw new Error('expected one item op');
        expect(itemOp).not.toHaveProperty('gcalMeta');
    });

    // The routines page and the review walk span every account on the device; the pause must work on
    // the owner's items, not the signed-in account's.
    it('trashes the owning account’s occurrences when the routine belongs to another account', async () => {
        await db.put('activeAccount', { userId: USER_ID }, 'active');
        const routine = await createRoutine(db, { ...routineFields(), userId: OTHER_USER_ID, routineType: 'calendar' });
        await db.clear('syncOperations');
        const occurrence = { ...calendarOccurrence(routine._id, 'other-occ', dayjs().add(1, 'day').format('YYYY-MM-DDT21:15:00')), userId: OTHER_USER_ID };
        await db.put('items', occurrence);

        await pauseRoutine(db, routine);

        expect((await db.get('items', 'other-occ'))?.status).toBe('trash');
        const itemOps = (await db.getAll('syncOperations')).filter((o) => o.entityType === 'item');
        expect(itemOps).toHaveLength(1);
        expect(itemOps[0]).toMatchObject({ userId: OTHER_USER_ID, gcalMeta: { sendUpdates: 'none', keepGoogleEvent: true, seriesCapped: true } });
    });

    it('omits routineExceptions entirely when every exception is from today on', async () => {
        const today = dayjs().format('YYYY-MM-DD');
        const routine = await createRoutine(db, { ...routineFields(), routineType: 'calendar', routineExceptions: [{ date: today, type: 'skipped' }] });
        await db.clear('syncOperations');

        await pauseRoutine(db, routine);

        expect(await db.get('routines', routine._id)).not.toHaveProperty('routineExceptions');
        const [routineOp] = (await db.getAll('syncOperations')).filter((o) => o.entityType === 'routine');
        if (!routineOp) throw new Error('expected a routine update op');
        expect(routineOp.snapshot).not.toHaveProperty('routineExceptions');
    });
});

// The routine editor's Pause works from the row in IDB, never from the editor's render snapshot:
// another device may have deleted or edited the routine while the confirm dialog was open.
describe('pauseRoutineById', () => {
    it('pauses the row as stored now, keeping a newer edit the caller never saw', async () => {
        const routine = await createRoutine(db, routineFields());
        await db.put('routines', { ...routine, title: 'Renamed elsewhere' });
        await db.clear('syncOperations');

        const paused = await pauseRoutineById(db, routine._id);

        expect(paused).toMatchObject({ active: false, title: 'Renamed elsewhere' });
        expect(await db.get('routines', routine._id)).toMatchObject({ active: false, title: 'Renamed elsewhere' });
    });

    it('does nothing for a routine that no longer exists — no write, no op, no resurrection', async () => {
        const routine = await createRoutine(db, routineFields());
        await db.delete('routines', routine._id);
        await db.clear('syncOperations');

        expect(await pauseRoutineById(db, routine._id)).toBeNull();

        expect(await db.get('routines', routine._id)).toBeUndefined();
        expect(await db.getAll('syncOperations')).toEqual([]);
    });
});

describe('reorderRoutine', () => {
    it('writes the planned ranks onto the stored rows and queues one update op per changed routine', async () => {
        const first = await createRoutine(db, { ...routineFields(), title: 'First' });
        const second = await createRoutine(db, { ...routineFields(), title: 'Second' });
        await db.clear('syncOperations');

        const moved = await reorderRoutine(db, [first, second], { routineId: second._id, aboveId: undefined, belowId: first._id });

        expect(moved).toBe(true);
        const firstRank = (await db.get('routines', first._id))?.rank;
        const secondRank = (await db.get('routines', second._id))?.rank;
        if (!firstRank || !secondRank) {
            throw new Error('expected both routines ranked');
        }
        expect(compareRank(secondRank, firstRank)).toBeLessThan(0);
        const ops = await db.getAll('syncOperations');
        expect(ops.map((op) => [op.entityType, op.opType])).toEqual([
            ['routine', 'update'],
            ['routine', 'update'],
        ]);
    });

    it('writes onto the row as stored now, and never resurrects a group member deleted meanwhile', async () => {
        const first = await createRoutine(db, { ...routineFields(), title: 'First' });
        const second = await createRoutine(db, { ...routineFields(), title: 'Second' });
        const deleted = await createRoutine(db, { ...routineFields(), title: 'Deleted elsewhere' });
        await db.put('routines', { ...first, title: 'Renamed elsewhere' });
        await db.delete('routines', deleted._id);
        await db.clear('syncOperations');

        await reorderRoutine(db, [first, second, deleted], { routineId: second._id, aboveId: undefined, belowId: first._id });

        expect(await db.get('routines', first._id)).toMatchObject({ title: 'Renamed elsewhere' });
        expect(await db.get('routines', deleted._id)).toBeUndefined();
        expect((await db.getAll('syncOperations')).map((op) => op.entityId).sort()).toEqual([first._id, second._id].sort());
    });

    it('does nothing when the moved routine itself was deleted meanwhile', async () => {
        const first = await createRoutine(db, { ...routineFields(), title: 'First' });
        const gone = await createRoutine(db, { ...routineFields(), title: 'Gone' });
        await db.delete('routines', gone._id);
        await db.clear('syncOperations');

        expect(await reorderRoutine(db, [first, gone], { routineId: gone._id, aboveId: undefined, belowId: first._id })).toBe(false);
        expect(await db.get('routines', gone._id)).toBeUndefined();
        expect(await db.getAll('syncOperations')).toEqual([]);
    });

    // A second key press can commit before the first move re-rendered: the caller's group is then
    // a stale snapshot. The plan must follow the stored order, or the second move is lost.
    it("plans from the stored order, not the caller's possibly stale group snapshot", async () => {
        const a = await createRoutine(db, { ...routineFields(), title: 'A', rank: 'a0' });
        const b = await createRoutine(db, { ...routineFields(), title: 'B', rank: 'a1' });
        const c = await createRoutine(db, { ...routineFields(), title: 'C', rank: 'a2' });
        const staleGroup = [a, b, c];
        // The first move (C between A and B) already landed in storage: A, C, B.
        await db.put('routines', { ...c, rank: 'a0V' });

        // The second move puts C back below B — against the stale snapshot it looks like a no-op.
        const moved = await reorderRoutine(db, staleGroup, { routineId: c._id, aboveId: b._id, belowId: undefined });

        expect(moved).toBe(true);
        const stored = await Promise.all([a, b, c].map((routine) => db.get('routines', routine._id)));
        const order = stored.flatMap((routine) => (routine ? [routine] : [])).sort((x, y) => compareRank(x.rank ?? '', y.rank ?? ''));
        expect(order.map((routine) => routine.title)).toEqual(['A', 'B', 'C']);
    });

    it('is a no-op (false, no ops) for a move onto its own slot', async () => {
        const first = await createRoutine(db, routineFields());
        await db.clear('syncOperations');

        expect(await reorderRoutine(db, [first], { routineId: first._id, aboveId: undefined, belowId: undefined })).toBe(false);
        expect(await db.getAll('syncOperations')).toEqual([]);
    });
});

// ─── partitionPastItemsByDoneness ───────────────────────────────────────────

describe('partitionPastItemsByDoneness', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    // Freeze the clock to a specific LOCAL wall-clock so datetime-level comparisons are stable
    // regardless of the test runner's TZ. We pass hour/minute explicitly and build the Date via
    // the local-time constructor — the ISO form would anchor to UTC and drift across machines.
    function freezeLocalClockAt(year: number, monthZeroIdx: number, day: number, hour: number, minute: number): void {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        vi.setSystemTime(new Date(year, monthZeroIdx, day, hour, minute, 0, 0));
    }

    it('classifies today-but-wall-clock-past done items as past (datetime-level compare)', async () => {
        // K2 regression: the old string compare treated "2026-04-24T09:00:00" < "2026-04-24" as
        // false, so a done 9am item on today's date was wrongly left out of `donePast` and the
        // startDate-edit split path fell into the in-place branch instead of splitting.
        freezeLocalClockAt(2026, 3, 24, 22, 0); // Local 22:00 on Apr 24
        const todayStr = dayjs().format('YYYY-MM-DD');

        const routine = await createRoutine(db, { ...routineFields(), routineType: 'calendar' });
        const doneToday: StoredItem = {
            _id: 'done-today-morning',
            userId: USER_ID,
            status: 'done',
            title: '9am standup',
            routineId: routine._id,
            timeStart: `${todayStr}T09:00:00`,
            timeEnd: `${todayStr}T09:30:00`,
            createdTs: todayStr,
            updatedTs: todayStr,
        };
        await db.put('items', doneToday);

        const { donePast, nonDonePast } = await partitionPastItemsByDoneness(db, USER_ID, routine._id);

        expect(donePast.map((i) => i._id)).toEqual(['done-today-morning']);
        expect(nonDonePast).toEqual([]);
    });

    it('leaves today-but-wall-clock-future items out of the past partition', async () => {
        // Complement to the K2 regression: an item later today (e.g. a 9am item at 07:00 local)
        // must NOT be classified as past, otherwise the startDate-edit path would spuriously split.
        freezeLocalClockAt(2026, 3, 24, 7, 0); // Local 07:00 on Apr 24 — before the 9am item
        const todayStr = dayjs().format('YYYY-MM-DD');

        const routine = await createRoutine(db, { ...routineFields(), routineType: 'calendar' });
        await db.put('items', {
            _id: 'today-future',
            userId: USER_ID,
            status: 'calendar',
            title: '9am standup',
            routineId: routine._id,
            timeStart: `${todayStr}T09:00:00`,
            createdTs: todayStr,
            updatedTs: todayStr,
        });

        const { donePast, nonDonePast } = await partitionPastItemsByDoneness(db, USER_ID, routine._id);

        expect(donePast).toEqual([]);
        expect(nonDonePast).toEqual([]);
    });

    it('classifies yesterday done and open items into the right buckets', async () => {
        freezeLocalClockAt(2026, 3, 24, 10, 0);
        const yesterdayStr = dayjs().subtract(1, 'day').format('YYYY-MM-DD');

        const routine = await createRoutine(db, { ...routineFields(), routineType: 'calendar' });
        await db.put('items', {
            _id: 'yesterday-done',
            userId: USER_ID,
            status: 'done',
            title: 'yesterday done',
            routineId: routine._id,
            timeStart: `${yesterdayStr}T09:00:00`,
            createdTs: yesterdayStr,
            updatedTs: yesterdayStr,
        });
        await db.put('items', {
            _id: 'yesterday-open',
            userId: USER_ID,
            status: 'calendar',
            title: 'yesterday open',
            routineId: routine._id,
            timeStart: `${yesterdayStr}T09:00:00`,
            createdTs: yesterdayStr,
            updatedTs: yesterdayStr,
        });

        const { donePast, nonDonePast } = await partitionPastItemsByDoneness(db, USER_ID, routine._id);

        expect(donePast.map((i) => i._id)).toEqual(['yesterday-done']);
        expect(nonDonePast.map((i) => i._id)).toEqual(['yesterday-open']);
    });

    it('excludes future items and items from other routines', async () => {
        freezeLocalClockAt(2026, 3, 24, 10, 0);
        const tomorrowStr = dayjs().add(1, 'day').format('YYYY-MM-DD');
        const yesterdayStr = dayjs().subtract(1, 'day').format('YYYY-MM-DD');

        const routine = await createRoutine(db, { ...routineFields(), routineType: 'calendar' });
        const otherRoutine = await createRoutine(db, { ...routineFields(), routineType: 'calendar' });
        await db.put('items', {
            _id: 'future',
            userId: USER_ID,
            status: 'calendar',
            title: 'future',
            routineId: routine._id,
            timeStart: `${tomorrowStr}T09:00:00`,
            createdTs: yesterdayStr,
            updatedTs: yesterdayStr,
        });
        await db.put('items', {
            _id: 'other-routine-past',
            userId: USER_ID,
            status: 'done',
            title: 'other',
            routineId: otherRoutine._id,
            timeStart: `${yesterdayStr}T09:00:00`,
            createdTs: yesterdayStr,
            updatedTs: yesterdayStr,
        });

        const { donePast, nonDonePast } = await partitionPastItemsByDoneness(db, USER_ID, routine._id);

        expect(donePast).toEqual([]);
        expect(nonDonePast).toEqual([]);
    });
});
