import { randomUUID } from 'node:crypto';
import dayjs from 'dayjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import routinesDAO from '../../dataAccess/routinesDAO.js';
import { closeDataAccess, loadDataAccess } from '../../loaders/mainLoader.js';
import type { RoutineInterface } from '../../types/entities.js';
import { cleanupByRunId } from '../harness/cleanup.js';
import { makeRunId } from '../harness/env.js';
import { getEvent, listInstances, setUserOwnedSettings, type UserOwnedEventSettings } from '../harness/gcal.js';
import { pushSnapshot } from '../harness/push.js';
import { type SeedResult, seedFreshAccount } from '../harness/seed.js';

/**
 * Section E — what the user set on a series in Google survives Done's edits of the routine.
 *
 * Done owns a series' title, timing, rule and description; reminders, Free/Busy, colour and
 * location belong to the user. A save that replaced the whole event wiped them (birthdays lost
 * their reminders and turned Busy on 5 Dec 2026), so each scenario sets them first and reads them back.
 */
describe('E. User-owned settings on a series', () => {
    let seed: SeedResult;
    const runId = makeRunId();
    const userSettings: UserOwnedEventSettings = {
        reminders: {
            useDefault: false,
            overrides: [
                { method: 'email', minutes: 3780 },
                { method: 'popup', minutes: 600 },
            ],
        },
        transparency: 'transparent',
        colorId: '5',
        location: 'Sync audit place',
    };

    beforeAll(async () => {
        await loadDataAccess('gtd_test_sync_audit');
        await cleanupByRunId(runId);
        seed = await seedFreshAccount();
        console.log(`[E.audit] runId=${runId} user=${seed.userId} calendar=${seed.config.calendarId}`);
    });

    afterAll(async () => {
        await cleanupByRunId(runId);
        await closeDataAccess();
    });

    async function saveAndPush(routine: RoutineInterface, opType: 'create' | 'update' = 'update'): Promise<RoutineInterface> {
        const stamped = { ...routine, updatedTs: dayjs().toISOString() };
        await routinesDAO.replaceById(stamped._id, stamped);
        await pushSnapshot(seed.userId, { entityType: 'routine', snapshot: stamped }, opType);
        const stored = await routinesDAO.findByOwnerAndId(stamped._id, seed.userId);
        if (!stored) {
            throw new Error('routine vanished');
        }
        return stored;
    }

    /** A yearly birthday linked to a fresh Google series that carries the user's own settings. */
    async function createLinkedBirthday(label: string, overrides: Partial<RoutineInterface>): Promise<RoutineInterface & { calendarEventId: string }> {
        const now = dayjs().toISOString();
        const routine: RoutineInterface = {
            _id: `sync-audit-routine-${randomUUID()}`,
            user: seed.userId,
            title: `${runId}-${label} Birthday`,
            routineType: 'calendar',
            rrule: 'FREQ=YEARLY',
            template: {},
            active: true,
            createdTs: now,
            updatedTs: now,
            calendarItemTemplate: { allDay: true },
            calendarIntegrationId: seed.integration._id,
            calendarSyncConfigId: seed.config._id,
            ...overrides,
        };
        await routinesDAO.insertOne(routine);
        const linked = await saveAndPush(routine, 'create');
        if (!linked.calendarEventId) {
            throw new Error('routine was not linked to a Google series');
        }
        await setUserOwnedSettings(linked.calendarEventId, userSettings);
        return { ...linked, calendarEventId: linked.calendarEventId };
    }

    async function expectUserSettingsKept(eventId: string): Promise<void> {
        const master = await getEvent(eventId);
        expect(master.reminders).toEqual({ useDefault: false, overrides: expect.arrayContaining(userSettings.reminders.overrides) });
        expect(master.transparency).toBe('transparent');
        expect(master.colorId).toBe('5');
        expect(master.location).toBe('Sync audit place');
    }

    it('E1 — app: renaming a series and switching it timed and back to all-day keeps its reminders, Free, colour and location', async () => {
        const linked = await createLinkedBirthday('E1', {});

        const timed = await saveAndPush({ ...linked, title: `${runId}-E1 Birthday (renamed)`, calendarItemTemplate: { timeOfDay: '08:00', duration: 30 } });
        const timedMaster = await getEvent(linked.calendarEventId);
        expect(timedMaster.summary).toBe(`${runId}-E1 Birthday (renamed)`);
        expect(timedMaster.start?.date ?? null).toBeNull();
        expect(dayjs(timedMaster.start?.dateTime).format('HH:mm')).toBe('08:00');
        await expectUserSettingsKept(linked.calendarEventId);

        await saveAndPush({ ...timed, calendarItemTemplate: { allDay: true } });
        const allDayMaster = await getEvent(linked.calendarEventId);
        expect(allDayMaster.start?.dateTime ?? null).toBeNull();
        expect(allDayMaster.start?.date).toBeDefined();
        await expectUserSettingsKept(linked.calendarEventId);
    });

    it('E2 — app: extending an ended, paused series continues the same Google series, settings intact', async () => {
        // Born three years ago so the series has history; the cap lands before this year's occurrence.
        // Day 15: a Feb-29 anchor would only recur in leap years and break the next-year check.
        const born = dayjs().subtract(3, 'year').subtract(1, 'month').date(15);
        const lastYear = dayjs().subtract(1, 'year').format('YYYYMMDD');
        const linked = await createLinkedBirthday('E2', { createdTs: born.toISOString(), startDate: born.format('YYYY-MM-DD') });

        const capped = await saveAndPush({ ...linked, rrule: `FREQ=YEARLY;UNTIL=${lastYear}T235959Z` });
        const ended = await saveAndPush({ ...capped, active: false });
        expect((await getEvent(linked.calendarEventId)).recurrence?.[0]).toContain('UNTIL=');

        const extended = await saveAndPush({ ...ended, rrule: 'FREQ=YEARLY', active: true });

        expect(extended.calendarEventId).toBe(linked.calendarEventId);
        const master = await getEvent(linked.calendarEventId);
        expect(master.recurrence).toEqual(['RRULE:FREQ=YEARLY']);
        const nextOccurrence = born.year(dayjs().year() + 1).format('YYYY-MM-DD');
        const instances = await listInstances(linked.calendarEventId);
        expect(instances.some((instance) => instance.start?.date === nextOccurrence)).toBe(true);
        await expectUserSettingsKept(linked.calendarEventId);
    });
});
