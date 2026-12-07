/**
 * The routine half of "Sync now"'s repair: a routine whose series push failed retryably (the
 * SyncIssuesPanel rows a Retry would fix) is re-sent as stored now, and its rows clear when Google
 * accepts. The motivating case: a rate-limited pause left a weekly series running in Google while
 * Done showed it paused. Candidates come from recorded failures only — an inactive or recently
 * touched routine is not proof of a lost push.
 */
import dayjs from 'dayjs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GCalEvent } from '../calendarProviders/CalendarProvider.js';
import calendarIntegrationsDAO from '../dataAccess/calendarIntegrationsDAO.js';
import calendarSyncConfigsDAO from '../dataAccess/calendarSyncConfigsDAO.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import operationsDAO from '../dataAccess/operationsDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import { runRoutineSeriesSweep } from '../lib/calendarPushback.js';
import { markdownToHtml } from '../lib/markdownHtml.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import type { CalendarIntegrationInterface, CalendarSyncConfigInterface, ItemInterface, OperationInterface, RoutineInterface } from '../types/entities.js';

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    await Promise.all([
        db.collection('items').deleteMany({}),
        db.collection('routines').deleteMany({}),
        db.collection('operations').deleteMany({}),
        db.collection('calendarIntegrations').deleteMany({}),
        db.collection('calendarSyncConfigs').deleteMany({}),
    ]);
    vi.restoreAllMocks();
});

const userId = 'user-series-sweep';
const integrationId = 'integ-series-1';
const configId = 'config-series-1';
const masterEventId = 'gcal-master-series';
const routineId = 'routine-series-1';
const pauseTs = '2026-12-05T10:01:44.340Z';
const before = '2026-12-06T00:00:00.000Z';
const RUNNING = 'RRULE:FREQ=WEEKLY;BYDAY=TH';

function googleError(code: number, reason: string) {
    return Object.assign(new Error(reason), { code, errors: [{ reason }] });
}

async function seedCalendarIntegration() {
    const now = dayjs().toISOString();
    const integration: CalendarIntegrationInterface = {
        _id: integrationId,
        user: userId,
        provider: 'google',
        accessToken: 'at',
        refreshToken: 'rt',
        tokenExpiry: now,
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
        timeZone: 'Asia/Jerusalem',
        createdTs: now,
        updatedTs: now,
    };
    await calendarIntegrationsDAO.insertEncrypted(integration);
    await calendarSyncConfigsDAO.insertOne(config);
}

/** A weekly routine paused on 5 Dec, linked to its own Google series. */
function pausedRoutine(overrides: Partial<RoutineInterface> = {}): RoutineInterface {
    return {
        _id: routineId,
        user: userId,
        title: 'Video recording',
        routineType: 'calendar',
        rrule: 'FREQ=WEEKLY;BYDAY=TH',
        active: false,
        calendarItemTemplate: { timeOfDay: '21:15', duration: 15 },
        template: {},
        calendarEventId: masterEventId,
        calendarIntegrationId: integrationId,
        calendarSyncConfigId: configId,
        createdTs: '2026-07-23T18:15:00.000Z',
        updatedTs: pauseTs,
        ...overrides,
    };
}

/** The routine op whose series push Google rejected — what the SyncIssuesPanel lists. */
function failedRoutineOp(snapshot: RoutineInterface, overrides: Partial<OperationInterface> = {}): OperationInterface {
    return {
        _id: `op-${crypto.randomUUID()}`,
        user: userId,
        deviceId: 'dev-1',
        ts: snapshot.updatedTs,
        entityType: 'routine',
        entityId: snapshot._id,
        opType: 'update',
        snapshot,
        syncFailed: true,
        failureReason: 'transient_exhausted',
        failureDetail: 'Rate Limit Exceeded',
        failedTs: snapshot.updatedTs,
        ...overrides,
    };
}

/** Stores the routine and records its series push as failed. */
async function seedFailedPush(routine: RoutineInterface, opOverrides: Partial<OperationInterface> = {}) {
    await routinesDAO.insertOne(routine);
    const op = failedRoutineOp(routine, opOverrides);
    await operationsDAO.insertOne(op);
    return op;
}

function master(recurrence: string, overrides: Partial<GCalEvent> = {}): GCalEvent {
    return {
        id: masterEventId,
        title: 'Video recording',
        status: 'confirmed',
        timeStart: '2026-07-23T21:15:00+03:00',
        timeEnd: '2026-07-23T21:30:00+03:00',
        recurrence: [recurrence],
        updated: '2026-12-03T19:00:00.000Z',
        ...overrides,
    };
}

function futureOccurrence(): ItemInterface {
    return {
        _id: 'occ-1',
        user: userId,
        status: 'calendar',
        title: 'Video recording',
        routineId,
        timeStart: '2099-01-01T21:15:00',
        timeEnd: '2099-01-01T21:30:00',
        createdTs: pauseTs,
        updatedTs: pauseTs,
    };
}

function fakeProvider(googleMaster: GCalEvent | null) {
    return {
        getEvent: vi.fn().mockResolvedValue(googleMaster),
        capRecurringEvent: vi.fn().mockResolvedValue(undefined),
        updateRecurringEvent: vi.fn().mockResolvedValue(undefined),
        getCalendarTimeZone: vi.fn().mockResolvedValue('Asia/Jerusalem'),
    };
}

async function sweep(provider: ReturnType<typeof fakeProvider>) {
    return runRoutineSeriesSweep({ userId, integrationId, before }, () => provider as never);
}

async function storedOp(opId: string) {
    const op = await operationsDAO.findOne({ _id: opId });
    if (!op) throw new Error(`op ${opId} vanished`);
    return op;
}

describe('runRoutineSeriesSweep — paused routines', () => {
    it('caps the series a rate-limited pause left running, at the day before the pause, and clears the row', async () => {
        await seedCalendarIntegration();
        const op = await seedFailedPush(pausedRoutine());
        const provider = fakeProvider(master(RUNNING));

        expect(await sweep(provider)).toEqual({ repushedRoutines: 1 });

        expect(provider.capRecurringEvent).toHaveBeenCalledWith(masterEventId, '20261204T235959Z', 'cal-1', 'Asia/Jerusalem');
        expect(await storedOp(op._id)).not.toHaveProperty('syncFailed');
    });

    // A later rename while paused moves updatedTs; the series must still end where the pause was.
    it('caps at the failed pause, not at a later edit of the paused routine', async () => {
        await seedCalendarIntegration();
        const renamed = pausedRoutine({ title: 'Video recording (renamed)', updatedTs: '2026-12-09T08:00:00.000Z' });
        await seedFailedPush(renamed, { ts: pauseTs, snapshot: pausedRoutine() });
        const provider = fakeProvider(master(RUNNING));

        await sweep(provider);

        expect(provider.capRecurringEvent).toHaveBeenCalledWith(masterEventId, '20261204T235959Z', 'cal-1', 'Asia/Jerusalem');
    });

    // A Sync issues Retry republishes the op under a fresh ts; only the snapshot remembers the pause.
    it('caps at the paused snapshot, not at a retry that republished the op later', async () => {
        await seedCalendarIntegration();
        await seedFailedPush(pausedRoutine(), { ts: '2026-12-09T08:00:00.000Z' });
        const provider = fakeProvider(master(RUNNING));

        await runRoutineSeriesSweep({ userId, integrationId, before: '2026-12-10T00:00:00.000Z' }, () => provider as never);

        expect(provider.capRecurringEvent).toHaveBeenCalledWith(masterEventId, '20261204T235959Z', 'cal-1', 'Asia/Jerusalem');
    });

    // Paused, resumed and paused again with every push failing: the series ran during the resume.
    it('caps at the latest pause cycle when an earlier pause was undone by a failed resume', async () => {
        await seedCalendarIntegration();
        const repaused = pausedRoutine({ updatedTs: '2026-12-20T09:00:00.000Z' });
        await seedFailedPush(repaused, { ts: '2026-12-20T09:00:00.000Z' });
        await operationsDAO.insertOne(failedRoutineOp(pausedRoutine()));
        await operationsDAO.insertOne(failedRoutineOp(pausedRoutine({ active: true, updatedTs: '2026-12-10T09:00:00.000Z' })));
        const provider = fakeProvider(master(RUNNING));

        await runRoutineSeriesSweep({ userId, integrationId, before: '2026-12-21T00:00:00.000Z' }, () => provider as never);

        expect(provider.capRecurringEvent).toHaveBeenCalledWith(masterEventId, '20261219T235959Z', 'cal-1', 'Asia/Jerusalem');
    });

    it('clears the row without a write when Google already ends the series', async () => {
        await seedCalendarIntegration();
        const op = await seedFailedPush(pausedRoutine());
        const provider = fakeProvider(master('RRULE:FREQ=WEEKLY;UNTIL=20261209T215959Z;BYDAY=TH'));

        await sweep(provider);

        expect(provider.capRecurringEvent).not.toHaveBeenCalled();
        expect(await storedOp(op._id)).not.toHaveProperty('syncFailed');
    });

    it('leaves a series Google deleted alone and turns the row Dismiss-only', async () => {
        await seedCalendarIntegration();
        const op = await seedFailedPush(pausedRoutine());
        const provider = fakeProvider(master(RUNNING, { status: 'cancelled' }));

        await sweep(provider);

        expect(provider.capRecurringEvent).not.toHaveBeenCalled();
        expect(await storedOp(op._id)).toMatchObject({ syncFailed: true, failureReason: 'terminal' });
    });
});

describe('runRoutineSeriesSweep — active routines', () => {
    it('re-sends the full series of an active routine whose edit failed, with its notes bookkeeping', async () => {
        await seedCalendarIntegration();
        const notes = 'Bring the **tripod**';
        const op = await seedFailedPush(pausedRoutine({ active: true, template: { notes } }));
        await itemsDAO.insertOne(futureOccurrence());
        const provider = fakeProvider(master(RUNNING));

        expect(await sweep(provider)).toEqual({ repushedRoutines: 1 });

        expect(provider.updateRecurringEvent).toHaveBeenCalledWith(masterEventId, expect.objectContaining({ _id: routineId }), 'cal-1', 'Asia/Jerusalem');
        expect(await routinesDAO.findByOwnerAndId(routineId, userId)).toMatchObject({ lastSyncedNotes: markdownToHtml(notes) });
        expect((await itemsDAO.findByOwnerAndId('occ-1', userId))?.notes).toBe(notes);
        expect(await storedOp(op._id)).not.toHaveProperty('syncFailed');
    });
});

describe('runRoutineSeriesSweep — what it refuses to touch', () => {
    // Timestamps are not evidence: duplicates, retirements and server bookkeeping all leave inactive
    // routines whose updatedTs is newer than every push.
    it('ignores a paused routine with no failed push, even with Google still running its series', async () => {
        await seedCalendarIntegration();
        await routinesDAO.insertOne(pausedRoutine());
        const provider = fakeProvider(master(RUNNING));

        expect(await sweep(provider)).toEqual({ repushedRoutines: 0 });
        expect(provider.getEvent).not.toHaveBeenCalled();
    });

    // A demoted duplicate shares the live routine's event id on the same integration. Capping "its"
    // series would end the live one, and the next inbound sync would then pause the live routine.
    it('never caps a series another routine is linked to, and turns the row Dismiss-only', async () => {
        await seedCalendarIntegration();
        await routinesDAO.insertOne(pausedRoutine({ _id: 'live-routine', active: true }));
        const op = await seedFailedPush(pausedRoutine({ _id: 'demoted-duplicate' }));
        const provider = fakeProvider(master(RUNNING));

        await sweep(provider);

        expect(provider.capRecurringEvent).not.toHaveBeenCalled();
        expect(await storedOp(op._id)).toMatchObject({ failureReason: 'terminal' });
    });

    // The live routine must stay repairable even though a demoted copy still names its series.
    it('re-sends an active routine whose series a demoted inactive copy also names', async () => {
        await seedCalendarIntegration();
        await routinesDAO.insertOne(pausedRoutine({ _id: 'demoted-duplicate' }));
        await seedFailedPush(pausedRoutine({ active: true, title: 'Renamed' }));
        const provider = fakeProvider(master(RUNNING));

        expect(await sweep(provider)).toEqual({ repushedRoutines: 1 });
        expect(provider.updateRecurringEvent).toHaveBeenCalledOnce();
    });

    it('never pushes a series Google retired', async () => {
        await seedCalendarIntegration();
        const op = await seedFailedPush(pausedRoutine({ retiredByGCal: true }));
        const provider = fakeProvider(master(RUNNING));

        await sweep(provider);

        expect(provider.getEvent).not.toHaveBeenCalled();
        expect(await storedOp(op._id)).toMatchObject({ failureReason: 'terminal' });
    });

    // Resolving through the default calendar would patch this series id on the wrong calendar.
    it('refuses a routine whose calendar link is gone rather than falling back to the default calendar', async () => {
        await seedCalendarIntegration();
        const op = await seedFailedPush(pausedRoutine({ calendarSyncConfigId: 'config-deleted' }));
        const provider = fakeProvider(master(RUNNING));

        await sweep(provider);

        expect(provider.getEvent).not.toHaveBeenCalled();
        expect(await storedOp(op._id)).toMatchObject({ failureReason: 'terminal' });
    });

    it('leaves a routine of another integration to that integration’s sync', async () => {
        await seedCalendarIntegration();
        const op = await seedFailedPush(pausedRoutine({ calendarIntegrationId: 'integ-other' }));
        const provider = fakeProvider(master(RUNNING));

        await sweep(provider);

        expect(provider.getEvent).not.toHaveBeenCalled();
        expect(await storedOp(op._id)).toMatchObject({ failureReason: 'transient_exhausted' });
    });

    it('does not let another integration’s leftover failures crowd this integration out', async () => {
        await seedCalendarIntegration();
        const foreign = Array.from({ length: 20 }, (_, index) =>
            pausedRoutine({
                _id: `foreign-${index}`,
                calendarEventId: `foreign-master-${index}`,
                calendarIntegrationId: 'integ-dead',
                updatedTs: dayjs(pauseTs)
                    .subtract(index + 1, 'hour')
                    .toISOString(),
            }),
        );
        await Promise.all(foreign.map((routine) => seedFailedPush(routine)));
        await seedFailedPush(pausedRoutine());
        const provider = fakeProvider(master(RUNNING));

        expect(await sweep(provider)).toEqual({ repushedRoutines: 1 });
        expect(provider.capRecurringEvent).toHaveBeenCalledExactlyOnceWith(masterEventId, '20261204T235959Z', 'cal-1', 'Asia/Jerusalem');
    });

    it('marks the failure of a routine that no longer exists as Dismiss-only', async () => {
        await seedCalendarIntegration();
        const op = failedRoutineOp(pausedRoutine());
        await operationsDAO.insertOne(op);

        await sweep(fakeProvider(master(RUNNING)));

        expect(await storedOp(op._id)).toMatchObject({ failureReason: 'entity_missing' });
    });
});

describe('runRoutineSeriesSweep — Google failures', () => {
    it('keeps a row Google rate-limits again for the next sweep', async () => {
        await seedCalendarIntegration();
        const op = await seedFailedPush(pausedRoutine());
        const provider = fakeProvider(master(RUNNING));
        provider.capRecurringEvent.mockRejectedValueOnce(googleError(403, 'rateLimitExceeded'));

        expect(await sweep(provider)).toEqual({ repushedRoutines: 0 });
        expect(await storedOp(op._id)).toMatchObject({ syncFailed: true, failureReason: 'transient_exhausted' });

        expect(await sweep(provider)).toEqual({ repushedRoutines: 1 });
        expect(await storedOp(op._id)).not.toHaveProperty('syncFailed');
    });

    it('stops retrying a change Google rejects outright', async () => {
        await seedCalendarIntegration();
        const op = await seedFailedPush(pausedRoutine({ active: true }));
        const provider = fakeProvider(master(RUNNING));
        provider.updateRecurringEvent.mockRejectedValue(googleError(404, 'notFound'));

        await sweep(provider);

        expect(await storedOp(op._id)).toMatchObject({ failureReason: 'terminal' });
    });

    it('takes at most 20 routines per sweep, oldest failure first', async () => {
        await seedCalendarIntegration();
        const routines = Array.from({ length: 21 }, (_, index) =>
            pausedRoutine({ _id: `r-${index}`, calendarEventId: `master-${index}`, updatedTs: dayjs(pauseTs).add(index, 'minute').toISOString() }),
        );
        await Promise.all(routines.map((routine) => seedFailedPush(routine)));
        const provider = fakeProvider(master(RUNNING));

        await sweep(provider);

        const cappedIds = provider.capRecurringEvent.mock.calls.map(([eventId]) => eventId);
        expect(cappedIds).toHaveLength(20);
        expect(cappedIds).not.toContain('master-20');
    }, 20_000);
});
