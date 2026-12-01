import dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    createNextRoutineItem,
    generateCalendarItemsToHorizon,
    getCalendarCompletionTiming,
    isCalendarRoutineExhausted,
    planScheduleReconcile,
    RruleExhaustedError,
    reconcileFutureItemsWithSchedule,
    regenerateFutureItemContent,
} from '../db/routineItemHelpers';
import { hasAtLeastOne } from '../lib/typeUtils';
import type { MyDB, StoredItem, StoredRoutine } from '../types/MyDB';
import { openTestDB } from './openTestDB';

vi.mock('../lib/calendarHorizon', () => ({
    getCalendarHorizonMonths: () => 2,
}));

const USER_ID = 'user-1';

function buildRoutine(overrides: Partial<StoredRoutine> = {}): StoredRoutine {
    return {
        _id: 'routine-1',
        userId: USER_ID,
        title: 'Test routine',
        routineType: 'nextAction',
        rrule: 'FREQ=DAILY;INTERVAL=1',
        template: {},
        active: true,
        createdTs: '2025-01-01T00:00:00.000Z',
        updatedTs: '2025-01-01T00:00:00.000Z',
        ...overrides,
    };
}

// ── createNextRoutineItem ─────────────────────────────────────────────────────

describe('createNextRoutineItem', () => {
    let db: IDBPDatabase<MyDB>;

    beforeEach(async () => {
        db = await openTestDB();
    });

    afterEach(() => {
        db.close();
    });

    it('sets ignoreBefore equal to expectedBy (tickler until due date)', async () => {
        const routine = buildRoutine();
        await createNextRoutineItem(db, USER_ID, routine, dayjs('2025-06-01T12:00:00').toDate());

        const items = await db.getAllFromIndex('items', 'userId', USER_ID);
        expect(items).toHaveLength(1);
        if (!hasAtLeastOne(items)) {
            throw new Error('No items found');
        }
        const generated = items[0];
        expect(generated.ignoreBefore).toBe(generated.expectedBy);
        expect(generated.routineId).toBe('routine-1');
        expect(generated.status).toBe('nextAction');
    });

    it('computes expectedBy from rrule and completion date', async () => {
        // Every 3 days — completing on June 1 should yield June 4. Local-midday instant: the
        // local and UTC calendar dates agree in every real timezone, so the fixture (unlike the
        // old `new Date('2025-06-01')` UTC-midnight form) asserts the same date everywhere.
        const routine = buildRoutine({ rrule: 'FREQ=DAILY;INTERVAL=3' });
        await createNextRoutineItem(db, USER_ID, routine, dayjs('2025-06-01T12:00:00').toDate());

        const items = await db.getAllFromIndex('items', 'userId', USER_ID);
        if (!hasAtLeastOne(items)) {
            throw new Error('No items found');
        }
        expect(items[0].expectedBy).toBe('2025-06-04');
        expect(items[0].ignoreBefore).toBe('2025-06-04');
    });

    it('anchors on the completion LOCAL calendar day — a late-evening completion never regenerates for today', async () => {
        // 21:00 local wall-clock. In a negative-offset timezone this instant is already the next
        // day in UTC — the old raw-timestamp anchor produced the user's "today" again, re-showing
        // the task they just completed. The local-date anchor advances to the next LOCAL day.
        const routine = buildRoutine({ rrule: 'FREQ=DAILY;INTERVAL=1' });
        await createNextRoutineItem(db, USER_ID, routine, dayjs('2025-06-01T21:00:00').toDate());

        const items = await db.getAllFromIndex('items', 'userId', USER_ID);
        if (!hasAtLeastOne(items)) {
            throw new Error('No items found');
        }
        expect(items[0].expectedBy).toBe('2025-06-02');
        expect(items[0].ignoreBefore).toBe('2025-06-02');
    });

    it('copies template fields onto the generated item', async () => {
        const routine = buildRoutine({
            template: {
                workContextIds: ['ctx-1'],
                energy: 'high',
                time: 30,
                urgent: true,
                notes: 'Test notes',
            },
        });
        await createNextRoutineItem(db, USER_ID, routine, dayjs('2025-06-01T12:00:00').toDate());

        const items = await db.getAllFromIndex('items', 'userId', USER_ID);
        if (!hasAtLeastOne(items)) {
            throw new Error('No items found');
        }
        const generated = items[0];
        expect(generated.workContextIds).toEqual(['ctx-1']);
        expect(generated.energy).toBe('high');
        expect(generated.time).toBe(30);
        // Minted like every creation path: the origin key for a user with no ranked items yet.
        expect(generated.rank).toBe('a0');
        expect(generated.urgent).toBe(true);
        expect(generated.notes).toBe('Test notes');
    });

    it('queues a sync operation for the created item', async () => {
        const routine = buildRoutine();
        await createNextRoutineItem(db, USER_ID, routine, dayjs('2025-06-01T12:00:00').toDate());

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(1);
        if (!hasAtLeastOne(ops)) {
            throw new Error('No sync operations found');
        }
        expect(ops[0].opType).toBe('create');
        expect(ops[0].entityType).toBe('item');
    });
});

// ── getCalendarCompletionTiming ───────────────────────────────────────────────

describe('getCalendarCompletionTiming', () => {
    it('returns onTime when completion is within 24h of timeStart', () => {
        const timeStart = '2024-03-14T18:00:00';
        // Completed 2h after start — well within the 24h window
        const completionDate = new Date('2024-03-14T20:00:00Z');
        expect(getCalendarCompletionTiming(timeStart, completionDate)).toBe('onTime');
    });

    it('returns late when completion is more than 24h after timeStart', () => {
        const timeStart = '2024-03-14T18:00:00';
        // 48h after start — well past the 24h window
        const completionDate = new Date('2024-03-16T18:00:00Z');
        expect(getCalendarCompletionTiming(timeStart, completionDate)).toBe('late');
    });

    it('returns onTime when completed exactly 24h after timeStart (boundary — isAfter is strict)', () => {
        // The implementation uses dayjs.isAfter which is strictly greater than.
        // Both sides use dayjs local time so the comparison is timezone-independent.
        const timeStart = '2024-03-14T12:00:00';
        // Exactly 24h later in local time — NOT after the boundary, so must be 'onTime'
        const completionDate = dayjs('2024-03-14T12:00:00').add(24, 'hour').toDate();
        expect(getCalendarCompletionTiming(timeStart, completionDate)).toBe('onTime');
    });

    it('returns onTime when completed before timeStart (trashed before due)', () => {
        const timeStart = '2024-03-20T10:00:00';
        // Completed a week before the event
        const completionDate = new Date('2024-03-13T10:00:00Z');
        expect(getCalendarCompletionTiming(timeStart, completionDate)).toBe('onTime');
    });
});

// ── generateCalendarItemsToHorizon ──────────────────────────────────────────

function buildCalendarRoutine(overrides: Partial<StoredRoutine> = {}): StoredRoutine {
    return {
        _id: 'cal-routine-1',
        userId: USER_ID,
        title: 'Weekly standup',
        routineType: 'calendar',
        rrule: 'FREQ=WEEKLY;BYDAY=MO',
        template: {},
        active: true,
        createdTs: '2025-01-01T00:00:00.000Z',
        updatedTs: '2025-01-01T00:00:00.000Z',
        calendarItemTemplate: { timeOfDay: '09:00', duration: 30 },
        ...overrides,
    };
}

describe('generateCalendarItemsToHorizon', () => {
    let db: IDBPDatabase<MyDB>;

    beforeEach(async () => {
        db = await openTestDB();
    });

    afterEach(() => {
        db.close();
    });

    it('generates items up to the 2-month horizon', async () => {
        const routine = buildCalendarRoutine();
        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        const items = await db.getAllFromIndex('items', 'userId', USER_ID);
        const calendarItems = items.filter((i) => i.routineId === 'cal-routine-1' && i.status === 'calendar');

        // Weekly for ~2 months: expect roughly 8-9 items
        expect(calendarItems.length).toBeGreaterThanOrEqual(7);
        expect(calendarItems.length).toBeLessThanOrEqual(10);

        // All items should be on Mondays
        for (const item of calendarItems) {
            expect(dayjs(item.timeStart).day()).toBe(1); // Monday
            expect(item.timeStart).toContain('T09:00:00');
        }
    });

    it('skips exception dates', async () => {
        // Find the first Monday from today to use as an exception
        const nextMonday = dayjs().startOf('day').day(8); // next Monday
        const exceptionDate = nextMonday.format('YYYY-MM-DD');

        const routine = buildCalendarRoutine({
            routineExceptions: [{ date: exceptionDate, type: 'skipped' }],
        });
        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        const items = await db.getAllFromIndex('items', 'userId', USER_ID);
        const calendarItems = items.filter((i) => i.routineId === 'cal-routine-1');
        const dates = calendarItems.map((i) => (i.timeStart ?? '').slice(0, 10));
        expect(dates).not.toContain(exceptionDate);
    });

    it('applies title and notes overrides from content-modified exceptions', async () => {
        const nextMonday = dayjs().startOf('day').day(8);
        const overrideDate = nextMonday.format('YYYY-MM-DD');

        const routine = buildCalendarRoutine({
            routineExceptions: [{ date: overrideDate, type: 'modified', title: 'Special standup', notes: 'Retro agenda' }],
        });
        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        const items = await db.getAllFromIndex('items', 'userId', USER_ID);
        const overriddenItem = items.find((i) => (i.timeStart ?? '').startsWith(overrideDate));
        expect(overriddenItem).toBeDefined();
        expect(overriddenItem?.title).toBe('Special standup');
        expect(overriddenItem?.notes).toBe('Retro agenda');

        // Other items should still use the routine's default title
        const otherItems = items.filter((i) => !(i.timeStart ?? '').startsWith(overrideDate) && i.routineId === 'cal-routine-1');
        for (const item of otherItems) {
            expect(item.title).toBe('Weekly standup');
        }
    });

    it('mirrors routine master attendees/organizer onto every generated item', async () => {
        const routine = buildCalendarRoutine({
            organizer: { email: 'org@example.com', displayName: 'Org' },
            attendees: [
                { email: 'alice@example.com', responseStatus: 'accepted' },
                { email: 'bob@example.com', responseStatus: 'accepted' },
            ],
            eventType: 'default',
        });
        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        const items = await db.getAllFromIndex('items', 'userId', USER_ID);
        const generated = items.filter((i) => i.routineId === 'cal-routine-1' && i.status === 'calendar');
        expect(generated.length).toBeGreaterThan(0);
        for (const item of generated) {
            expect(item.organizer?.email).toBe('org@example.com');
            expect(item.attendees).toHaveLength(2);
            expect(item.eventType).toBe('default');
        }
    });

    it('per-instance exception attendees override master attendees on the matching date only', async () => {
        const nextMonday = dayjs().startOf('day').day(8);
        const overrideDate = nextMonday.format('YYYY-MM-DD');
        const routine = buildCalendarRoutine({
            attendees: [{ email: 'alice@example.com', responseStatus: 'accepted' }],
            routineExceptions: [
                {
                    date: overrideDate,
                    type: 'modified',
                    attendees: [
                        { email: 'alice@example.com', responseStatus: 'accepted' },
                        { email: 'carol@example.com', responseStatus: 'needsAction' },
                    ],
                },
            ],
        });
        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        const items = await db.getAllFromIndex('items', 'userId', USER_ID);
        const overriddenItem = items.find((i) => (i.timeStart ?? '').startsWith(overrideDate));
        expect(overriddenItem?.attendees).toHaveLength(2);

        const masterItems = items.filter((i) => !(i.timeStart ?? '').startsWith(overrideDate) && i.routineId === 'cal-routine-1');
        for (const item of masterItems) {
            expect(item.attendees).toHaveLength(1);
            expect(item.attendees?.[0]?.email).toBe('alice@example.com');
        }
    });

    it('per-instance exception with only responseStatus override keeps master organizer/attendees', async () => {
        const nextMonday = dayjs().startOf('day').day(8);
        const overrideDate = nextMonday.format('YYYY-MM-DD');
        const routine = buildCalendarRoutine({
            organizer: { email: 'org@example.com' },
            attendees: [{ email: 'alice@example.com', responseStatus: 'accepted' }],
            responseStatus: 'accepted',
            routineExceptions: [
                {
                    date: overrideDate,
                    type: 'modified',
                    responseStatus: 'declined',
                },
            ],
        });
        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        const items = await db.getAllFromIndex('items', 'userId', USER_ID);
        const overriddenItem = items.find((i) => (i.timeStart ?? '').startsWith(overrideDate));
        expect(overriddenItem?.organizer?.email).toBe('org@example.com');
        expect(overriddenItem?.attendees).toHaveLength(1);
        expect(overriddenItem?.attendees?.[0]?.email).toBe('alice@example.com');
        expect(overriddenItem?.responseStatus).toBe('declined');
    });

    it('per-instance exception with explicit empty attendees clears the master attendee list on that date', async () => {
        const nextMonday = dayjs().startOf('day').day(8);
        const overrideDate = nextMonday.format('YYYY-MM-DD');
        const routine = buildCalendarRoutine({
            attendees: [{ email: 'alice@example.com', responseStatus: 'accepted' }],
            routineExceptions: [{ date: overrideDate, type: 'modified', attendees: [] }],
        });
        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        const items = await db.getAllFromIndex('items', 'userId', USER_ID);
        const overriddenItem = items.find((i) => (i.timeStart ?? '').startsWith(overrideDate));
        expect(overriddenItem?.attendees).toEqual([]);
    });

    it('does not create duplicate items for existing dates', async () => {
        const routine = buildCalendarRoutine();

        // Generate once
        await generateCalendarItemsToHorizon(db, USER_ID, routine);
        const firstCount = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === 'cal-routine-1').length;

        // Generate again — should not add duplicates
        await generateCalendarItemsToHorizon(db, USER_ID, routine);
        const secondCount = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === 'cal-routine-1').length;

        expect(secondCount).toBe(firstCount);
    });

    it('does not regenerate a moved `modified` exception (its original date is excluded)', async () => {
        // When the user edits a routine instance's time-of-day to a different day, the exception
        // carries the original rrule date + a newTimeStart on a later date. A second horizon pass
        // must NOT regenerate a fresh item for the original date — otherwise the user's move
        // silently duplicates.
        const nextMonday = dayjs().startOf('day').day(8);
        const originalDate = nextMonday.format('YYYY-MM-DD');
        const movedToDate = nextMonday.add(1, 'day').format('YYYY-MM-DD');
        const routine = buildCalendarRoutine({
            routineExceptions: [
                {
                    date: originalDate,
                    type: 'modified',
                    itemId: 'moved-item',
                    newTimeStart: `${movedToDate}T09:00:00`,
                    newTimeEnd: `${movedToDate}T09:30:00`,
                },
            ],
        });

        // The item on the moved date already exists in IDB — mirror what the dialog would leave.
        await db.put('items', {
            _id: 'moved-item',
            userId: USER_ID,
            status: 'calendar',
            title: 'Weekly standup',
            routineId: 'cal-routine-1',
            timeStart: `${movedToDate}T09:00:00`,
            timeEnd: `${movedToDate}T09:30:00`,
            createdTs: '2025-01-01T00:00:00.000Z',
            updatedTs: '2025-01-01T00:00:00.000Z',
        });

        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        const items = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === 'cal-routine-1');
        const onOriginalDate = items.filter((i) => (i.timeStart ?? '').startsWith(originalDate));
        expect(onOriginalDate).toHaveLength(0);
    });

    it('queues sync operations for each generated item', async () => {
        const routine = buildCalendarRoutine();
        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        const items = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === 'cal-routine-1');
        const ops = await db.getAll('syncOperations');
        // +1 for the routine update (lastGeneratedDate)
        expect(ops.length).toBe(items.length + 1);
    });

    it('throws RruleExhaustedError when series is exhausted', async () => {
        // COUNT=1 with createdTs in the past — the only occurrence is before today's horizon
        const routine = buildCalendarRoutine({
            rrule: 'FREQ=DAILY;COUNT=1',
            createdTs: '2020-01-01T00:00:00.000Z',
        });

        await expect(generateCalendarItemsToHorizon(db, USER_ID, routine)).rejects.toThrow(RruleExhaustedError);
    });

    it('does not call a yearly series exhausted when its next date is past the horizon', async () => {
        // A birthday's next occurrence is usually months away — beyond the default 2-month horizon.
        // "Nothing to generate yet" is not "series over": treating it so deactivated the routine
        // and capped its Google series.
        const routine = buildCalendarRoutine({
            rrule: 'FREQ=YEARLY',
            createdTs: dayjs().add(6, 'month').startOf('day').toISOString(),
            calendarItemTemplate: { allDay: true },
        });

        await expect(generateCalendarItemsToHorizon(db, USER_ID, routine)).resolves.toBeUndefined();
        const items = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === routine._id);
        expect(items).toHaveLength(0);
    });

    it('the production shape: a years-old yearly birthday whose occurrence was yesterday is not over', async () => {
        // Clock pinned so the UTC-day anchor and the local day agree in every TZ (a local-midnight
        // anchor read as a UTC date hid this bug under TZ=UTC).
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(dayjs.utc('2026-12-01T12:00:00Z').toDate());
        try {
            const routine = buildCalendarRoutine({ rrule: 'FREQ=YEARLY', startDate: '2023-11-30', calendarItemTemplate: { allDay: true } });
            await db.put('items', {
                _id: 'this-years-done',
                userId: USER_ID,
                status: 'done',
                title: 'Birthday',
                routineId: routine._id,
                allDay: true,
                timeStart: '2026-11-30',
                timeEnd: '2026-12-01',
                createdTs: '2026-11-01T00:00:00.000Z',
                updatedTs: '2026-11-30T12:00:00.000Z',
            });

            await expect(generateCalendarItemsToHorizon(db, USER_ID, routine)).resolves.toBeUndefined();
            expect(await isCalendarRoutineExhausted(db, USER_ID, routine)).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not call a routine exhausted when its start date is past the horizon', async () => {
        const routine = buildCalendarRoutine({ rrule: 'FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=27', startDate: dayjs().add(11, 'month').format('YYYY-MM-DD') });

        await expect(generateCalendarItemsToHorizon(db, USER_ID, routine)).resolves.toBeUndefined();
    });

    it('isCalendarRoutineExhausted is false for a yearly series whose next date is past the horizon', async () => {
        const routine = buildCalendarRoutine({ rrule: 'FREQ=YEARLY', createdTs: dayjs().add(6, 'month').startOf('day').toISOString() });

        expect(await isCalendarRoutineExhausted(db, USER_ID, routine)).toBe(false);
    });

    it('isCalendarRoutineExhausted is true when every remaining date is skipped', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(dayjs.utc('2026-12-01T12:00:00Z').toDate());
        try {
            const routine = buildCalendarRoutine({
                rrule: 'FREQ=DAILY;COUNT=3',
                startDate: '2026-12-02',
                routineExceptions: ['2026-12-02', '2026-12-03', '2026-12-04'].map((date) => ({ date, type: 'skipped' as const })),
            });

            expect(await isCalendarRoutineExhausted(db, USER_ID, routine)).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('isCalendarRoutineExhausted is true once a COUNT-bounded series has used its dates', async () => {
        const routine = buildCalendarRoutine({ rrule: 'FREQ=YEARLY;COUNT=2', createdTs: '2015-01-01T00:00:00.000Z' });

        expect(await isCalendarRoutineExhausted(db, USER_ID, routine)).toBe(true);
    });

    it('isCalendarRoutineExhausted is false while a live calendar item remains, even with no date left', async () => {
        const routine = buildCalendarRoutine({ rrule: 'FREQ=YEARLY;UNTIL=20200101T000000Z', createdTs: '2015-01-01T00:00:00.000Z' });
        await db.put('items', {
            _id: 'still-live',
            userId: USER_ID,
            status: 'calendar',
            title: 'Weekly standup',
            routineId: routine._id,
            timeStart: dayjs().add(2, 'day').format('YYYY-MM-DDT09:00:00'),
            timeEnd: dayjs().add(2, 'day').format('YYYY-MM-DDT09:30:00'),
            createdTs: '2025-01-01T00:00:00.000Z',
            updatedTs: '2025-01-01T00:00:00.000Z',
        });

        expect(await isCalendarRoutineExhausted(db, USER_ID, routine)).toBe(false);
    });

    it('isCalendarRoutineExhausted is still true once the rule has no date left at all', async () => {
        const routine = buildCalendarRoutine({ rrule: 'FREQ=YEARLY;UNTIL=20200101T000000Z', createdTs: '2015-01-01T00:00:00.000Z' });

        expect(await isCalendarRoutineExhausted(db, USER_ID, routine)).toBe(true);
    });

    it('does not recreate a calendar item for a date whose item was marked done (matrix A8)', async () => {
        // Regression guard: dedupe must match items of ANY status for this routine, not just
        // status === 'calendar'. Otherwise the disposal-time horizon extension creates a
        // duplicate item on the same date that was just marked done.
        const nextMonday = dayjs().startOf('day').day(8);
        const doneDate = nextMonday.format('YYYY-MM-DD');
        const routine = buildCalendarRoutine();

        await db.put('items', {
            _id: 'done-item',
            userId: USER_ID,
            status: 'done',
            title: 'Weekly standup',
            routineId: 'cal-routine-1',
            timeStart: `${doneDate}T09:00:00`,
            timeEnd: `${doneDate}T09:30:00`,
            createdTs: '2025-01-01T00:00:00.000Z',
            updatedTs: '2025-01-01T00:00:00.000Z',
        });

        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        const items = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === 'cal-routine-1');
        const onDoneDate = items.filter((i) => (i.timeStart ?? '').startsWith(doneDate));
        expect(onDoneDate).toHaveLength(1);
        expect(onDoneDate[0]?.status).toBe('done');
    });

    it('does not recreate a calendar item for a date whose item was marked trash', async () => {
        // Same dedupe rule as the done case — the `skipped` exception would also block it on the
        // trash path, but this covers the dedupe itself independently of the exception list.
        const nextMonday = dayjs().startOf('day').day(8);
        const trashDate = nextMonday.format('YYYY-MM-DD');
        const routine = buildCalendarRoutine();

        await db.put('items', {
            _id: 'trash-item',
            userId: USER_ID,
            status: 'trash',
            title: 'Weekly standup',
            routineId: 'cal-routine-1',
            timeStart: `${trashDate}T09:00:00`,
            timeEnd: `${trashDate}T09:30:00`,
            createdTs: '2025-01-01T00:00:00.000Z',
            updatedTs: '2025-01-01T00:00:00.000Z',
        });

        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        const items = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === 'cal-routine-1');
        const onTrashDate = items.filter((i) => (i.timeStart ?? '').startsWith(trashDate));
        expect(onTrashDate).toHaveLength(1);
        expect(onTrashDate[0]?.status).toBe('trash');
    });

    // ── all-day routines ──────────────────────────────────────────────────────

    it('generates all-day items with date-only timeStart/timeEnd and allDay: true', async () => {
        const routine = buildCalendarRoutine({
            // Replace the default timed template with the all-day shape — the generator's allDay
            // branch is independent of timeOfDay/duration, so omitting them must be safe.
            calendarItemTemplate: { allDay: true },
        });
        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        const items = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === 'cal-routine-1' && i.status === 'calendar');
        expect(items.length).toBeGreaterThan(0);
        for (const item of items) {
            expect(item.allDay).toBe(true);
            // timeStart is YYYY-MM-DD (no T component)
            expect(item.timeStart).toMatch(/^\d{4}-\d{2}-\d{2}$/);
            // timeEnd is exactly +1 day (GCal exclusive-end convention for single-day all-day)
            expect(item.timeEnd).toBe(dayjs(item.timeStart).add(1, 'day').format('YYYY-MM-DD'));
            // Items still land on Mondays per BYDAY=MO
            expect(dayjs(item.timeStart).day()).toBe(1);
        }
    });

    it('throws RruleExhaustedError when only done/trash items remain and rrule has no future occurrences', async () => {
        // Without gating exhaustion on live `calendar`-status items, historical done items would
        // suppress the exhausted signal and the routine would never be deactivated.
        const routine = buildCalendarRoutine({
            rrule: 'FREQ=DAILY;COUNT=1',
            createdTs: '2020-01-01T00:00:00.000Z',
        });
        await db.put('items', {
            _id: 'historical-done',
            userId: USER_ID,
            status: 'done',
            title: 'Weekly standup',
            routineId: 'cal-routine-1',
            timeStart: '2020-01-01T09:00:00',
            timeEnd: '2020-01-01T09:30:00',
            createdTs: '2020-01-01T00:00:00.000Z',
            updatedTs: '2020-01-01T00:00:00.000Z',
        });

        await expect(generateCalendarItemsToHorizon(db, USER_ID, routine)).rejects.toThrow(RruleExhaustedError);
    });
});

// ── planScheduleReconcile / reconcileFutureItemsWithSchedule ───────────────

// Mid-afternoon UTC keeps "today" the same calendar day from UTC-10 to UTC+14, so these tests read
// the same in every timezone. Assertions look at dates after today only: whether today's 00:00Z
// occurrence falls inside the generator's local-midnight window depends on the offset.
const NOW = '2026-11-06T15:00:00Z';

function dailyRoutine(overrides: Partial<StoredRoutine> = {}): StoredRoutine {
    return buildCalendarRoutine({
        _id: 'daily-1',
        title: 'Floss',
        rrule: 'FREQ=DAILY',
        startDate: '2026-11-01',
        template: { notes: 'between all teeth' },
        calendarItemTemplate: { timeOfDay: '22:00', duration: 5 },
        ...overrides,
    });
}

/** A Google-linked future occurrence of the daily routine, as generated before the edit. */
function linkedItem(date: string, overrides: Partial<StoredItem> = {}): StoredItem {
    return {
        _id: `item-${date}`,
        userId: USER_ID,
        status: 'calendar',
        title: 'Floss',
        notes: 'between all teeth',
        routineId: 'daily-1',
        timeStart: `${date}T22:00:00`,
        timeEnd: `${date}T22:05:00`,
        calendarInstanceEventId: `master_${date.replace(/-/g, '')}T200000Z`,
        createdTs: '2026-10-27T00:00:00.000Z',
        updatedTs: '2026-10-27T00:00:00.000Z',
        ...overrides,
    };
}

const datesOf = (items: StoredItem[]) => items.map((i) => (i.timeStart ?? '').slice(0, 10)).sort();

describe('planScheduleReconcile', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(NOW));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const week = ['2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12'];

    it('ending after N occurrences counts from the series start and deletes only the dates past the end', () => {
        const plan = planScheduleReconcile(
            dailyRoutine({ rrule: 'FREQ=DAILY;COUNT=10' }),
            week.map((d) => linkedItem(d)),
        );

        expect(datesOf(plan.deletes)).toEqual(['2026-11-11', '2026-11-12']);
        expect(plan.updates).toEqual([]);
    });

    it('a time change rewrites each kept item once, in place', () => {
        const plan = planScheduleReconcile(
            dailyRoutine({ calendarItemTemplate: { timeOfDay: '21:30', duration: 10 } }),
            week.map((d) => linkedItem(d)),
        );

        expect(plan.deletes).toEqual([]);
        expect(plan.updates).toHaveLength(week.length);
        const [first] = plan.updates;
        if (!first) throw new Error('expected an update');
        expect(first).toMatchObject({ _id: 'item-2026-11-07', timeStart: '2026-11-07T21:30:00', timeEnd: '2026-11-07T21:40:00' });
        expect(first.calendarInstanceEventId).toBe('master_20261107T200000Z');
    });

    it('a combined title and time edit is still one update per item', () => {
        const plan = planScheduleReconcile(
            dailyRoutine({ title: 'Floss + brush', calendarItemTemplate: { timeOfDay: '21:30', duration: 10 } }),
            week.map((d) => linkedItem(d)),
        );

        expect(plan.updates).toHaveLength(week.length);
        expect(plan.updates.every((i) => i.title === 'Floss + brush' && i.timeStart?.endsWith('T21:30:00'))).toBe(true);
    });

    it('keeps the time of an occurrence moved within its day in Google, across a COUNT edit and a time edit', () => {
        // Google-made moves arrive without an itemId — the pin is the verbatim new start time.
        const moved = linkedItem('2026-11-08', { timeStart: '2026-11-08T20:00:00', timeEnd: '2026-11-08T20:05:00' });
        const exceptions = [{ date: '2026-11-08', type: 'modified' as const, newTimeStart: '2026-11-08T20:00:00', newTimeEnd: '2026-11-08T20:05:00' }];

        const countEdit = planScheduleReconcile(dailyRoutine({ rrule: 'FREQ=DAILY;COUNT=10', routineExceptions: exceptions }), [moved]);
        const timeEdit = planScheduleReconcile(dailyRoutine({ calendarItemTemplate: { timeOfDay: '21:30', duration: 10 }, routineExceptions: exceptions }), [
            moved,
        ]);

        expect(countEdit).toEqual({ deletes: [], updates: [] });
        expect(timeEdit).toEqual({ deletes: [], updates: [] });
    });

    it('keeps an occurrence moved to another day in Google while its original date is still on the rule', () => {
        const moved = linkedItem('2026-11-09', { timeStart: '2026-11-11T08:00:00', timeEnd: '2026-11-11T08:05:00' });
        const exceptions = [{ date: '2026-11-09', type: 'modified' as const, newTimeStart: '2026-11-11T08:00:00' }];

        // Monday 9 Nov stays on a Mondays-only rule; the landing day (Wednesday) does not.
        const plan = planScheduleReconcile(dailyRoutine({ rrule: 'FREQ=WEEKLY;BYDAY=MO', routineExceptions: exceptions }), [moved]);

        expect(plan).toEqual({ deletes: [], updates: [] });
    });

    it('keeps a future item whose occurrence was moved from a date before today', () => {
        const moved = linkedItem('2026-11-04', { _id: 'moved-from-past', timeStart: '2026-11-09T08:00:00', timeEnd: '2026-11-09T08:05:00' });
        const exceptions = [{ date: '2026-11-04', type: 'modified' as const, itemId: 'moved-from-past', newTimeStart: '2026-11-09T08:00:00' }];

        const plan = planScheduleReconcile(dailyRoutine({ rrule: 'FREQ=DAILY;COUNT=10', routineExceptions: exceptions }), [moved]);

        expect(plan).toEqual({ deletes: [], updates: [] });
    });

    it('re-times in place across an all-day switch, both ways', () => {
        const toAllDay = planScheduleReconcile(dailyRoutine({ calendarItemTemplate: { allDay: true } }), [linkedItem('2026-11-07')]);
        expect(toAllDay.updates).toEqual([expect.objectContaining({ timeStart: '2026-11-07', timeEnd: '2026-11-08', allDay: true })]);

        const allDayItem = linkedItem('2026-11-07', { timeStart: '2026-11-07', timeEnd: '2026-11-08', allDay: true });
        const toTimed = planScheduleReconcile(dailyRoutine(), [allDayItem]);
        const [timed] = toTimed.updates;
        if (!timed) throw new Error('expected an update');
        expect(timed).toMatchObject({ timeStart: '2026-11-07T22:00:00', timeEnd: '2026-11-07T22:05:00' });
        expect(timed.allDay).toBeUndefined();
    });
});

describe('reconcileFutureItemsWithSchedule', () => {
    let db: IDBPDatabase<MyDB>;

    beforeEach(async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(NOW));
        db = await openTestDB();
    });

    afterEach(() => {
        db.close();
        vi.useRealTimers();
    });

    async function seed(items: StoredItem[]) {
        await Promise.all(items.map((i) => db.put('items', i)));
    }

    async function itemOps() {
        return (await db.getAll('syncOperations')).filter((op) => op.entityType === 'item');
    }

    it('applies the plan and creates only the dates the rule adds', async () => {
        await seed(['2026-11-07', '2026-11-09', '2026-11-12'].map((d) => linkedItem(d)));

        await reconcileFutureItemsWithSchedule(db, USER_ID, dailyRoutine({ rrule: 'FREQ=DAILY;COUNT=10' }));

        const ops = await itemOps();
        expect(ops.filter((op) => op.opType === 'delete').map((op) => op.entityId)).toEqual(['item-2026-11-12']);
        const created = ops.filter((op) => op.opType === 'create').map((op) => (op.snapshot && 'timeStart' in op.snapshot ? op.snapshot.timeStart : ''));
        expect(created.filter((t) => (t ?? '') > '2026-11-07').sort()).toEqual(['2026-11-08T22:00:00', '2026-11-10T22:00:00']);
        expect(await db.get('items', 'item-2026-11-07')).toMatchObject({ calendarInstanceEventId: 'master_20261107T200000Z' });
    });

    it('does not recreate a skipped date whose item was trashed', async () => {
        await seed([linkedItem('2026-11-07'), linkedItem('2026-11-08', { status: 'trash' })]);
        const routine = dailyRoutine({ rrule: 'FREQ=DAILY;COUNT=10', routineExceptions: [{ date: '2026-11-08', type: 'skipped' }] });

        await reconcileFutureItemsWithSchedule(db, USER_ID, routine);

        const touched = (await itemOps()).filter((op) => (op.snapshot && 'timeStart' in op.snapshot ? op.snapshot.timeStart : '')?.startsWith('2026-11-08'));
        expect(touched).toEqual([]);
        expect((await db.get('items', 'item-2026-11-08'))?.status).toBe('trash');
    });

    it('rejects a timed template missing its time before writing anything', async () => {
        await seed([linkedItem('2026-11-12')]);
        const broken = dailyRoutine({ rrule: 'FREQ=DAILY;COUNT=10', calendarItemTemplate: { duration: 5 } });

        await expect(reconcileFutureItemsWithSchedule(db, USER_ID, broken)).rejects.toThrow(/missing timeOfDay/);
        expect(await itemOps()).toEqual([]);
    });
});

// ── regenerateFutureItemContent ──────────────────────────────────────────────

describe('regenerateFutureItemContent', () => {
    let db: IDBPDatabase<MyDB>;

    beforeEach(async () => {
        db = await openTestDB();
    });

    afterEach(() => {
        db.close();
    });

    it('updates title and notes on future items, preserving their ids', async () => {
        const routine = buildCalendarRoutine();
        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        const before = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === 'cal-routine-1');
        const idsBefore = before.map((i) => i._id).sort();

        const renamed = { ...routine, title: 'Renamed standup', template: { ...routine.template, notes: 'fresh notes' } };
        await regenerateFutureItemContent(db, USER_ID, renamed);

        const after = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === 'cal-routine-1');
        expect(after.map((i) => i._id).sort()).toEqual(idsBefore);
        expect(after.every((i) => i.title === 'Renamed standup')).toBe(true);
        expect(after.every((i) => i.notes === 'fresh notes')).toBe(true);
    });

    it('preserves per-instance overrides from routineExceptions', async () => {
        const routine = buildCalendarRoutine();
        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        // Pick one future date to override
        const all = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === 'cal-routine-1');
        const [target] = all;
        if (!target) {
            throw new Error('expected at least one generated item');
        }
        const overrideDate = (target.timeStart ?? '').slice(0, 10);

        const renamed = {
            ...routine,
            title: 'Renamed standup',
            routineExceptions: [{ date: overrideDate, type: 'modified' as const, title: 'Custom override', notes: 'instance notes' }],
        };
        await regenerateFutureItemContent(db, USER_ID, renamed);

        const after = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === 'cal-routine-1');
        const overridden = after.find((i) => (i.timeStart ?? '').slice(0, 10) === overrideDate);
        expect(overridden?.title).toBe('Custom override');
        expect(overridden?.notes).toBe('instance notes');
        const nonOverridden = after.find((i) => (i.timeStart ?? '').slice(0, 10) !== overrideDate);
        expect(nonOverridden?.title).toBe('Renamed standup');
    });

    it('clears notes when master notes are removed and no override exists', async () => {
        const routine = buildCalendarRoutine({ template: { notes: 'initial' } });
        await generateCalendarItemsToHorizon(db, USER_ID, routine);

        const cleared = { ...routine, template: {} };
        await regenerateFutureItemContent(db, USER_ID, cleared);

        const after = (await db.getAllFromIndex('items', 'userId', USER_ID)).filter((i) => i.routineId === 'cal-routine-1');
        expect(after.every((i) => i.notes === undefined)).toBe(true);
    });
});
