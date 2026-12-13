/**
 * A pause trashes a calendar routine's future occurrences and leaves Google to the series cap
 * (`gcalMeta.seriesCapped`). Those trashed rows must give up their `calendarInstanceEventId`, or the
 * `(user, calendarInstanceEventId)` unique index blocks the resume from regenerating the same dates:
 * Google runs the series again while Done silently skips those occurrences.
 */
import dayjs from 'dayjs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import calendarIntegrationsDAO from '../dataAccess/calendarIntegrationsDAO.js';
import calendarSyncConfigsDAO from '../dataAccess/calendarSyncConfigsDAO.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import { applyAndPublishOperation, applyAndPublishOperations, type RawOperation } from '../lib/applyOperation.js';
import { maybePushToGCal } from '../lib/calendarPushback.js';
import { occurrencesLiveIn } from '../lib/resumeInstanceRelease.js';
import { regenerateFutureRoutineItems } from '../lib/routineItemRegeneration.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import type { CalendarIntegrationInterface, CalendarSyncConfigInterface, GCalOpMeta, ItemInterface, RoutineInterface } from '../types/entities.js';

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    await Promise.all(['items', 'routines', 'operations', 'calendarIntegrations', 'calendarSyncConfigs'].map((name) => db.collection(name).deleteMany({})));
    vi.restoreAllMocks();
});

const userId = 'user-series-cap-release';
const integrationId = 'integ-series-cap-release';
const configId = 'config-series-cap-release';
const DEVICE = { deviceId: 'dev-1', suppressGCalPushback: true } as const;

const LEFT_TO_SERIES_CAP: GCalOpMeta = { sendUpdates: 'none', keepGoogleEvent: true, seriesCapped: true };
const MISSED: GCalOpMeta = { sendUpdates: 'none', keepGoogleEvent: true };

async function seedCalendarIntegration() {
    const now = dayjs().toISOString();
    const integration: CalendarIntegrationInterface = {
        _id: integrationId,
        user: userId,
        provider: 'google',
        accessToken: 'at',
        refreshToken: 'rt',
        tokenExpiry: dayjs().add(1, 'hour').toISOString(),
        createdTs: now,
        updatedTs: now,
    };
    const config: CalendarSyncConfigInterface = {
        _id: configId,
        user: userId,
        integrationId,
        calendarId: 'cal-1',
        isDefault: true,
        enabled: true,
        timeZone: 'UTC',
        createdTs: now,
        updatedTs: now,
    };
    await calendarIntegrationsDAO.insertEncrypted(integration);
    await calendarSyncConfigsDAO.insertOne(config);
}

/** A weekly routine linked to Google, with its future occurrences generated (instance ids included). */
async function seedWeeklyWithOccurrences() {
    const started = dayjs().subtract(1, 'month');
    const routine: RoutineInterface = {
        _id: 'routine-series-cap-release',
        user: userId,
        title: 'Weekly review',
        routineType: 'calendar',
        rrule: 'FREQ=WEEKLY',
        template: {},
        active: true,
        startDate: started.format('YYYY-MM-DD'),
        calendarItemTemplate: { timeOfDay: '09:00', duration: 60 },
        createdTs: started.toISOString(),
        updatedTs: started.toISOString(),
        calendarEventId: 'gcal-master-series-cap',
        calendarIntegrationId: integrationId,
        calendarSyncConfigId: configId,
    };
    await routinesDAO.insertOne(routine);
    await regenerateFutureRoutineItems(routine, userId, started.toISOString(), 'UTC');
    const occurrences = await itemsDAO.findArray({ user: userId, routineId: routine._id, status: 'calendar' });
    return { routine, occurrences };
}

/** The trash op a device queues for an occurrence: the stored row as the device holds it, minus the instance id. */
function deviceTrashOp(item: ItemInterface, gcalMeta: GCalOpMeta, updatedTs: string): RawOperation {
    const { calendarInstanceEventId: _notOnDevice, ...asOnDevice } = item;
    return { entityType: 'item', opType: 'update', entityId: item._id ?? '', snapshot: { ...asOnDevice, status: 'trash', updatedTs }, gcalMeta };
}

function routineOp(routine: RoutineInterface, updatedTs: string): RawOperation {
    return { entityType: 'routine', opType: 'update', entityId: routine._id, snapshot: { ...routine, updatedTs } };
}

function firstOf<T>(list: T[]): T {
    const [first] = list;
    if (!first) {
        throw new Error('expected at least one');
    }
    return first;
}

async function liveDates(routineId: string) {
    const live = await itemsDAO.findArray({ user: userId, routineId, status: 'calendar' });
    return live.map((item) => (item.timeStart ?? '').slice(0, 10)).sort();
}

describe('a trash op left to the series cap', () => {
    it('stores the occurrence without its instance id, and says so on the op other devices pull', async () => {
        await seedCalendarIntegration();
        const { occurrences } = await seedWeeklyWithOccurrences();
        const occurrence = firstOf(occurrences);
        expect(occurrence.calendarInstanceEventId).toBeDefined();

        const op = await applyAndPublishOperation(userId, deviceTrashOp(occurrence, LEFT_TO_SERIES_CAP, dayjs().toISOString()), DEVICE);

        const stored = await itemsDAO.findByOwnerAndId(occurrence._id ?? '', userId);
        expect(stored?.status).toBe('trash');
        expect(stored?.calendarInstanceEventId).toBeUndefined();
        expect(op.snapshot).not.toHaveProperty('calendarInstanceEventId');
    });

    it('still carries the instance id forward for a missed occurrence, whose Google instance stays as history', async () => {
        await seedCalendarIntegration();
        const { occurrences } = await seedWeeklyWithOccurrences();
        const occurrence = firstOf(occurrences);

        await applyAndPublishOperation(userId, deviceTrashOp(occurrence, MISSED, dayjs().toISOString()), DEVICE);

        const stored = await itemsDAO.findByOwnerAndId(occurrence._id ?? '', userId);
        expect(stored?.calendarInstanceEventId).toBe(occurrence.calendarInstanceEventId);
    });

    it('frees the instance id even when the device still sends it in the snapshot', async () => {
        await seedCalendarIntegration();
        const { occurrences } = await seedWeeklyWithOccurrences();
        const occurrence = firstOf(occurrences);
        const withId: RawOperation = {
            entityType: 'item',
            opType: 'update',
            entityId: occurrence._id ?? '',
            snapshot: { ...occurrence, status: 'trash', updatedTs: dayjs().toISOString() },
            gcalMeta: LEFT_TO_SERIES_CAP,
        };

        const op = await applyAndPublishOperation(userId, withId, DEVICE);

        const stored = await itemsDAO.findByOwnerAndId(occurrence._id ?? '', userId);
        expect(stored?.calendarInstanceEventId).toBeUndefined();
        expect(op.snapshot).not.toHaveProperty('calendarInstanceEventId');
    });

    it('frees nothing when the op is not a trash, whatever its gcalMeta says', async () => {
        await seedCalendarIntegration();
        const { occurrences } = await seedWeeklyWithOccurrences();
        const occurrence = firstOf(occurrences);
        const { calendarInstanceEventId: _notOnDevice, ...asOnDevice } = occurrence;
        const markedDone: RawOperation = {
            entityType: 'item',
            opType: 'update',
            entityId: occurrence._id ?? '',
            snapshot: { ...asOnDevice, status: 'done', updatedTs: dayjs().toISOString() },
            gcalMeta: LEFT_TO_SERIES_CAP,
        };

        await applyAndPublishOperation(userId, markedDone, DEVICE);

        const stored = await itemsDAO.findByOwnerAndId(occurrence._id ?? '', userId);
        expect(stored?.status).toBe('done');
        expect(stored?.calendarInstanceEventId).toBe(occurrence.calendarInstanceEventId);
    });
});

describe('occurrencesLiveIn', () => {
    const trashed = (id: string, instance?: string): ItemInterface => ({
        _id: id,
        user: userId,
        status: 'trash',
        title: 'Weekly review',
        createdTs: '2026-12-01T00:00:00.000Z',
        updatedTs: '2026-12-01T00:00:00.000Z',
        ...(instance ? { calendarInstanceEventId: instance } : {}),
    });

    it('keeps the rows whose instance Google lists as live, and only those', () => {
        const rows = [trashed('a', 'm_1'), trashed('b', 'm_2'), trashed('c')];
        expect(occurrencesLiveIn(rows, new Set(['m_2', 'm_9'])).map((row) => row._id)).toEqual(['b']);
    });
});

describe('itemsDAO.replaceIfUnchanged — the revive write', () => {
    it('replaces the row only while it still stands as read, and never re-creates a deleted one', async () => {
        await seedCalendarIntegration();
        const { routine, occurrences } = await seedWeeklyWithOccurrences();
        await pauseFromDevice(routine, occurrences, LEFT_TO_SERIES_CAP);
        const [changed, deleted, untouched] = await itemsDAO.findArray({ user: userId, routineId: routine._id, status: 'trash' });
        if (!changed || !deleted || !untouched) throw new Error('expected three trashed occurrences');
        await restoreFromDevice(changed);
        await itemsDAO.deleteByOwner(deleted._id ?? '', userId);
        const revived = (read: ItemInterface) => ({ ...read, status: 'calendar' as const, title: 'revived' });

        expect(await itemsDAO.replaceIfUnchanged(changed, revived(changed))).toBe(false);
        expect(await itemsDAO.replaceIfUnchanged(deleted, revived(deleted))).toBe(false);
        expect(await itemsDAO.replaceIfUnchanged(untouched, revived(untouched))).toBe(true);

        expect((await itemsDAO.findByOwnerAndId(changed._id ?? '', userId))?.title).not.toBe('revived');
        expect(await itemsDAO.findByOwnerAndId(deleted._id ?? '', userId)).toBeNull();
        expect((await itemsDAO.findByOwnerAndId(untouched._id ?? '', userId))?.title).toBe('revived');
    });
});

describe('resume after a pause from a device', () => {
    it('regenerates every occurrence the pause left to the series cap', async () => {
        await seedCalendarIntegration();
        const { routine, occurrences } = await seedWeeklyWithOccurrences();
        const datesBeforePause = await liveDates(routine._id);
        await pauseFromDevice(routine, occurrences, LEFT_TO_SERIES_CAP);
        expect(await liveDates(routine._id)).toEqual([]);
        const google = googleShowing(occurrences);

        await resume(routine, google);

        expect(google.updateRecurringEvent).toHaveBeenCalledOnce();
        expect(await liveDates(routine._id)).toEqual(datesBeforePause);
    });

    // Reviving the trashed rows themselves (not inserting fresh ones beside them) leaves nothing in
    // the trash that a later restore could turn into a second row for the same date.
    it('brings the paused rows themselves back, so the trash holds nothing to restore twice', async () => {
        await seedCalendarIntegration();
        const { routine, occurrences } = await seedWeeklyWithOccurrences();
        await pauseFromDevice(routine, occurrences, LEFT_TO_SERIES_CAP);

        await resume(routine, googleShowing(occurrences));

        const live = await itemsDAO.findArray({ user: userId, routineId: routine._id, status: 'calendar' });
        expect(live.map((item) => item._id).sort()).toEqual(occurrences.map((item) => item._id).sort());
        expect(live.every((item) => item.calendarInstanceEventId)).toBe(true);
        expect(await itemsDAO.findArray({ user: userId, routineId: routine._id, status: 'trash' })).toEqual([]);
    });

    // A build from before `seriesCapped` trashed the occurrences with their instance ids kept. What
    // Google still shows is the evidence: those come back; one Google has cancelled stays trashed.
    it('repairs a pause from an older build from what Google shows, keeping what Google cancelled', async () => {
        await seedCalendarIntegration();
        const { routine, occurrences } = await seedWeeklyWithOccurrences();
        const [cancelledInGoogle, ...stillInGoogle] = occurrences;
        if (!cancelledInGoogle) throw new Error('expected occurrences');
        await pauseFromDevice(routine, occurrences, undefined);

        await resume(routine, googleShowing(stillInGoogle));

        expect(await liveDates(routine._id)).toEqual(stillInGoogle.map((item) => (item.timeStart ?? '').slice(0, 10)).sort());
        const skipped = await itemsDAO.findByOwnerAndId(cancelledInGoogle._id ?? '', userId);
        expect(skipped?.status).toBe('trash');
        expect(skipped?.calendarInstanceEventId).toBe(cancelledInGoogle.calendarInstanceEventId);
    });

    // The Google read takes a round trip; a device op landing meanwhile must not be overwritten by
    // the release's stale view of the row.
    it('leaves a trashed occurrence alone when a device restores it while Google is being read', async () => {
        await seedCalendarIntegration();
        const { routine, occurrences } = await seedWeeklyWithOccurrences();
        const restoredMeanwhile = firstOf(occurrences);
        await pauseFromDevice(routine, occurrences, undefined);
        const google = googleShowing(occurrences);
        google.listLiveInstanceIds.mockImplementation(async () => {
            await restoreFromDevice(restoredMeanwhile);
            return new Set(occurrences.flatMap((item) => (item.calendarInstanceEventId ? [item.calendarInstanceEventId] : [])));
        });

        await resume(routine, google);

        const row = await itemsDAO.findByOwnerAndId(restoredMeanwhile._id ?? '', userId);
        expect(row).toMatchObject({ status: 'calendar', calendarInstanceEventId: restoredMeanwhile.calendarInstanceEventId });
        const trashOpsAfterRestore = await db
            .collection('operations')
            .countDocuments({ entityId: restoredMeanwhile._id, 'snapshot.status': 'trash', 'snapshot.updatedTs': { $gt: row?.updatedTs ?? '' } });
        expect(trashOpsAfterRestore).toBe(0);
    });

    it('still resumes when Google cannot list the occurrences — the trashed rows just keep their ids', async () => {
        await seedCalendarIntegration();
        const { routine, occurrences } = await seedWeeklyWithOccurrences();
        await pauseFromDevice(routine, occurrences, undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const google = { ...googleShowing(occurrences), listLiveInstanceIds: vi.fn().mockRejectedValue(new Error('Backend Error')) };

        await resume(routine, google);

        expect(google.updateRecurringEvent).toHaveBeenCalledOnce();
        const trashed = await itemsDAO.findArray({ user: userId, routineId: routine._id, status: 'trash' });
        expect(trashed.every((item) => item.calendarInstanceEventId)).toBe(true);
    });

    it('leaves trashed rows that still hold their instance id alone when the series push failed', async () => {
        await seedCalendarIntegration();
        const { routine, occurrences } = await seedWeeklyWithOccurrences();
        await pauseFromDevice(routine, occurrences, undefined);
        const google = { ...googleShowing(occurrences), updateRecurringEvent: vi.fn().mockRejectedValue(new Error('Rate Limit Exceeded')) };

        await resume(routine, google);

        expect(google.listLiveInstanceIds).not.toHaveBeenCalled();
        expect(await liveDates(routine._id)).toEqual([]);
    });
});

/** The device's pause: trash every future occurrence (with the given gcalMeta), then flip the routine to inactive. */
async function pauseFromDevice(routine: RoutineInterface, occurrences: ItemInterface[], gcalMeta: GCalOpMeta | undefined) {
    const pausedTs = dayjs().subtract(1, 'minute').toISOString();
    const trashOps = occurrences.map((item) => (gcalMeta ? deviceTrashOp(item, gcalMeta, pausedTs) : olderBuildTrashOp(item, pausedTs)));
    await applyAndPublishOperations(userId, [...trashOps, routineOp({ ...routine, active: false }, pausedTs)], DEVICE);
}

/** A build from before `seriesCapped`: the trash carries no gcalMeta and the device had pulled the instance id. */
function olderBuildTrashOp(item: ItemInterface, updatedTs: string): RawOperation {
    return { entityType: 'item', opType: 'update', entityId: item._id ?? '', snapshot: { ...item, status: 'trash', updatedTs } };
}

/** A device restoring the trashed occurrence: back to `calendar`, newer than the pause, instance id still held. */
async function restoreFromDevice(item: ItemInterface) {
    const restored: ItemInterface = { ...item, status: 'calendar', updatedTs: dayjs().toISOString() };
    await applyAndPublishOperation(userId, { entityType: 'item', opType: 'update', entityId: item._id ?? '', snapshot: restored }, DEVICE);
}

/** Resumes the routine and runs its pushback against the given Google stand-in. */
async function resume(routine: RoutineInterface, google: ReturnType<typeof googleShowing>) {
    const resumeOp = await applyAndPublishOperation(userId, routineOp(routine, dayjs().toISOString()), DEVICE);
    await maybePushToGCal(resumeOp, () => google as never);
}

/** Google after the resume's series push: the listed occurrences are live in the series, any other is cancelled. */
function googleShowing(live: ItemInterface[]) {
    const liveIds = new Set(live.flatMap((item) => (item.calendarInstanceEventId ? [item.calendarInstanceEventId] : [])));
    return {
        updateRecurringEvent: vi.fn().mockResolvedValue(undefined),
        getCalendarTimeZone: vi.fn().mockResolvedValue('UTC'),
        listLiveInstanceIds: vi.fn().mockResolvedValue(liveIds),
    };
}
