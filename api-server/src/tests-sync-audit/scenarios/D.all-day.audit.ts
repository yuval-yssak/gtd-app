import { randomUUID } from 'node:crypto';
import dayjs from 'dayjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import itemsDAO from '../../dataAccess/itemsDAO.js';
import routinesDAO from '../../dataAccess/routinesDAO.js';
import { closeDataAccess, loadDataAccess } from '../../loaders/mainLoader.js';
import type { ItemInterface, RoutineInterface } from '../../types/entities.js';
import { cleanupByRunId } from '../harness/cleanup.js';
import { makeRunId } from '../harness/env.js';
import { getEvent, listInstances, setEventTiming } from '../harness/gcal.js';
import { pushSnapshot } from '../harness/push.js';
import { type SeedResult, seedFreshAccount } from '../harness/seed.js';
import { mintSessionCookie, triggerSync } from '../harness/sync.js';

/**
 * Section D — timed ↔ all-day, both directions, against the real Google Calendar.
 *
 * App → Google goes through the real pushback (`events.patch` for items, `events.update` for
 * series): the point is that Google's patch MERGES nested `start`/`end`, so a switch must clear
 * the other shape's key. Google → app goes through the real sync route.
 */
describe('D. Timed ↔ all-day switch', () => {
    let seed: SeedResult;
    let sessionCookie: string;
    const runId = makeRunId();
    const day = dayjs().add(10, 'day').format('YYYY-MM-DD');
    const nextDay = dayjs(day).add(1, 'day').format('YYYY-MM-DD');

    beforeAll(async () => {
        await loadDataAccess('gtd_test_sync_audit');
        await cleanupByRunId(runId);
        seed = await seedFreshAccount();
        sessionCookie = await mintSessionCookie(seed.userId);
        console.log(`[D.audit] runId=${runId} user=${seed.userId} calendar=${seed.config.calendarId}`);
    });

    afterAll(async () => {
        await cleanupByRunId(runId);
        await closeDataAccess();
    });

    /**
     * A Google-side edit within ECHO_WINDOW_SECONDS (5s, routes/calendar.ts) of Done's own push is
     * treated as that push's echo and skipped — a real user edits later than that, so wait it out.
     */
    async function waitPastOwnEchoWindow(): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 6_000));
    }

    async function saveAndPushItem(item: ItemInterface, opType: 'create' | 'update' = 'update'): Promise<ItemInterface> {
        const stamped = { ...item, updatedTs: dayjs().toISOString() };
        await itemsDAO.replaceById(stamped._id ?? '', stamped);
        await pushSnapshot(seed.userId, { entityType: 'item', snapshot: stamped }, opType);
        const stored = await itemsDAO.findByOwnerAndId(stamped._id ?? '', seed.userId);
        if (!stored) throw new Error('item vanished');
        return stored;
    }

    async function createLinkedTimedItem(title: string): Promise<ItemInterface & { calendarEventId: string }> {
        const now = dayjs().toISOString();
        const item: ItemInterface = {
            _id: `sync-audit-item-${randomUUID()}`,
            user: seed.userId,
            status: 'calendar',
            title,
            timeStart: `${day}T10:00:00`,
            timeEnd: `${day}T11:00:00`,
            createdTs: now,
            updatedTs: now,
        };
        await itemsDAO.insertOne(item);
        const linked = await saveAndPushItem(item, 'create');
        if (!linked.calendarEventId) throw new Error('item was not linked to a Google event');
        return { ...linked, calendarEventId: linked.calendarEventId };
    }

    it('D1 — app: a timed event turned all-day becomes a real all-day event in Google, and back', async () => {
        const item = await createLinkedTimedItem(`${runId}-D1 Toggle`);
        expect((await getEvent(item.calendarEventId)).start?.dateTime).toBeTruthy();

        const allDay = await saveAndPushItem({ ...item, allDay: true, timeStart: day, timeEnd: nextDay });
        const asAllDay = await getEvent(item.calendarEventId);
        expect(asAllDay.start).toMatchObject({ date: day });
        expect(asAllDay.start?.dateTime ?? null).toBeNull();
        expect(asAllDay.end).toMatchObject({ date: nextDay });

        const { allDay: _flag, ...withoutFlag } = allDay;
        await saveAndPushItem({ ...withoutFlag, timeStart: `${day}T09:30:00`, timeEnd: `${day}T10:15:00` });
        const asTimed = await getEvent(item.calendarEventId);
        expect(asTimed.start?.date ?? null).toBeNull();
        expect(dayjs(asTimed.start?.dateTime).format('HH:mm')).toBe('09:30');
        expect(dayjs(asTimed.end?.dateTime).format('HH:mm')).toBe('10:15');
    });

    it('D2 — Google: an event switched to all-day (and back) in Google updates the item', async () => {
        const item = await createLinkedTimedItem(`${runId}-D2 Toggle`);
        await waitPastOwnEchoWindow();

        await setEventTiming(item.calendarEventId, { allDay: true, startDate: day, endDate: nextDay });
        expect((await triggerSync(sessionCookie, seed.integration._id)).ok).toBe(true);
        expect(await itemsDAO.findByOwnerAndId(item._id ?? '', seed.userId)).toMatchObject({ allDay: true, timeStart: day, timeEnd: nextDay });
        await waitPastOwnEchoWindow();

        await setEventTiming(item.calendarEventId, {
            allDay: false,
            startDateTime: `${day}T14:00:00`,
            endDateTime: `${day}T15:00:00`,
            timeZone: seed.timeZone,
        });
        expect((await triggerSync(sessionCookie, seed.integration._id)).ok).toBe(true);
        const timed = await itemsDAO.findByOwnerAndId(item._id ?? '', seed.userId);
        expect(timed?.allDay).toBeUndefined();
        expect(timed?.timeStart).toContain('T14:00');
    });

    it('D3 — app: an all-day yearly routine (no calendar link, as MCP creates it) lands in Google as an all-day yearly series; switching it timed follows', async () => {
        const now = dayjs().toISOString();
        const birthday = dayjs().add(3, 'month');
        const routine: RoutineInterface = {
            _id: `sync-audit-routine-${randomUUID()}`,
            user: seed.userId,
            title: `${runId}-D3 Birthday`,
            routineType: 'calendar',
            rrule: `FREQ=YEARLY;BYMONTH=${birthday.month() + 1};BYMONTHDAY=${birthday.date()}`,
            startDate: birthday.format('YYYY-MM-DD'),
            template: {},
            active: true,
            createdTs: now,
            updatedTs: now,
            calendarItemTemplate: { allDay: true },
        };
        await routinesDAO.insertOne(routine);
        await pushSnapshot(seed.userId, { entityType: 'routine', snapshot: routine }, 'create');

        const linked = await routinesDAO.findByOwnerAndId(routine._id, seed.userId);
        if (!linked?.calendarEventId) throw new Error('routine was not linked to a Google series');
        const master = await getEvent(linked.calendarEventId);
        expect(master.start).toMatchObject({ date: birthday.format('YYYY-MM-DD') });
        expect(master.start?.dateTime ?? null).toBeNull();
        expect(master.recurrence?.[0]).toContain('FREQ=YEARLY');
        expect(master.recurrence?.[0]).toContain(`BYMONTHDAY=${birthday.date()}`);

        const timed: RoutineInterface = { ...linked, calendarItemTemplate: { timeOfDay: '08:00', duration: 30 }, updatedTs: dayjs().toISOString() };
        await routinesDAO.replaceById(routine._id, timed);
        await pushSnapshot(seed.userId, { entityType: 'routine', snapshot: timed });
        const timedMaster = await getEvent(linked.calendarEventId);
        expect(timedMaster.start?.date ?? null).toBeNull();
        expect(dayjs(timedMaster.start?.dateTime).format('HH:mm')).toBe('08:00');
    });

    it('D4 — Google: a timed series switched to all-day in Google makes the routine and its occurrences all-day', async () => {
        const now = dayjs().toISOString();
        const routine: RoutineInterface = {
            _id: `sync-audit-routine-${randomUUID()}`,
            user: seed.userId,
            title: `${runId}-D4 Weekly`,
            routineType: 'calendar',
            rrule: 'FREQ=WEEKLY;BYDAY=TH',
            template: {},
            active: true,
            createdTs: now,
            updatedTs: now,
            calendarItemTemplate: { timeOfDay: '18:00', duration: 60 },
            calendarIntegrationId: seed.integration._id,
            calendarSyncConfigId: seed.config._id,
        };
        await routinesDAO.insertOne(routine);
        await pushSnapshot(seed.userId, { entityType: 'routine', snapshot: routine }, 'create');
        const linked = await routinesDAO.findByOwnerAndId(routine._id, seed.userId);
        if (!linked?.calendarEventId) throw new Error('routine was not linked to a Google series');
        const master = await getEvent(linked.calendarEventId);
        const firstDate = dayjs(master.start?.dateTime).format('YYYY-MM-DD');
        await waitPastOwnEchoWindow();

        await setEventTiming(linked.calendarEventId, { allDay: true, startDate: firstDate, endDate: dayjs(firstDate).add(1, 'day').format('YYYY-MM-DD') });
        expect((await triggerSync(sessionCookie, seed.integration._id)).ok).toBe(true);

        const synced = await routinesDAO.findByOwnerAndId(routine._id, seed.userId);
        expect(synced?.calendarItemTemplate).toEqual({ allDay: true });
        const occurrences = await itemsDAO.findArray({ user: seed.userId, routineId: routine._id, status: 'calendar' } as never);
        expect(occurrences.every((occ) => occ.allDay === true && !occ.timeStart?.includes('T'))).toBe(true);
    });

    it('D5 — app: one occurrence of a timed series turned all-day (instance override) — Google accepts it or the op fails loudly', async () => {
        const now = dayjs().toISOString();
        const routine: RoutineInterface = {
            _id: `sync-audit-routine-${randomUUID()}`,
            user: seed.userId,
            title: `${runId}-D5 Daily`,
            routineType: 'calendar',
            rrule: 'FREQ=DAILY;COUNT=5',
            startDate: day,
            template: {},
            active: true,
            createdTs: now,
            updatedTs: now,
            calendarItemTemplate: { timeOfDay: '07:00', duration: 30 },
            calendarIntegrationId: seed.integration._id,
            calendarSyncConfigId: seed.config._id,
        };
        await routinesDAO.insertOne(routine);
        await pushSnapshot(seed.userId, { entityType: 'routine', snapshot: routine }, 'create');
        const linked = await routinesDAO.findByOwnerAndId(routine._id, seed.userId);
        if (!linked?.calendarEventId) throw new Error('routine was not linked to a Google series');
        const instances = await listInstances(linked.calendarEventId);
        const [first] = instances;
        if (!first?.id) throw new Error('expected the first occurrence');

        const occurrence: ItemInterface = {
            _id: `sync-audit-item-${randomUUID()}`,
            user: seed.userId,
            status: 'calendar',
            title: `${runId}-D5 Daily`,
            routineId: routine._id,
            calendarInstanceEventId: first.id,
            allDay: true,
            timeStart: day,
            timeEnd: nextDay,
            createdTs: now,
            updatedTs: now,
        };
        await itemsDAO.insertOne(occurrence);
        await pushSnapshot(seed.userId, { entityType: 'item', snapshot: occurrence });

        // Record Google's verdict either way — this is the one shape the API docs leave unclear.
        const after = await getEvent(first.id);
        console.log(`[D.audit] D5 instance after all-day override: start=${JSON.stringify(after.start)}`);
        expect(after.start).toMatchObject({ date: day });
    });
});
