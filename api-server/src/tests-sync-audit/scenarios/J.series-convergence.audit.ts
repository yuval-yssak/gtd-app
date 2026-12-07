import { randomUUID } from 'node:crypto';
import dayjs from 'dayjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import operationsDAO from '../../dataAccess/operationsDAO.js';
import routinesDAO from '../../dataAccess/routinesDAO.js';
import { closeDataAccess, loadDataAccess } from '../../loaders/mainLoader.js';
import type { RoutineInterface } from '../../types/entities.js';
import { cleanupByRunId } from '../harness/cleanup.js';
import { makeRunId } from '../harness/env.js';
import { getEvent } from '../harness/gcal.js';
import { pushSnapshot } from '../harness/push.js';
import { type SeedResult, seedFreshAccount } from '../harness/seed.js';
import { mintSessionCookie, triggerSync } from '../harness/sync.js';

/**
 * Section J — Done and Google converge after a series push that never reached Google.
 *
 * On 5 Dec 2026 a weekly routine's pause was rate-limited: Done showed it paused while Google kept
 * the series running, and the Sync issues Retry cleared the row without capping it. "Sync now" now
 * re-sends a routine whose series push failed retryably, so each scenario stores the change, records
 * its push as rate-limited (Google left stale on purpose) and syncs.
 */
describe('J. Series convergence after a lost push', () => {
    let seed: SeedResult;
    let sessionCookie: string;
    const runId = makeRunId();

    beforeAll(async () => {
        await loadDataAccess('gtd_test_sync_audit');
        await cleanupByRunId(runId);
        seed = await seedFreshAccount();
        sessionCookie = await mintSessionCookie(seed.userId);
        console.log(`[J.audit] runId=${runId} user=${seed.userId} calendar=${seed.config.calendarId}`);
    });

    afterAll(async () => {
        await cleanupByRunId(runId);
        await closeDataAccess();
    });

    /** A weekly routine started a month ago, linked to a fresh Google series. */
    async function createLinkedWeekly(label: string): Promise<RoutineInterface & { calendarEventId: string }> {
        const started = dayjs().subtract(1, 'month');
        const routine: RoutineInterface = {
            _id: `sync-audit-routine-${randomUUID()}`,
            user: seed.userId,
            title: `${runId}-${label} Weekly`,
            routineType: 'calendar',
            rrule: 'FREQ=WEEKLY',
            template: {},
            active: true,
            createdTs: started.toISOString(),
            updatedTs: started.toISOString(),
            startDate: started.format('YYYY-MM-DD'),
            calendarItemTemplate: { timeOfDay: '21:15', duration: 15 },
            calendarIntegrationId: seed.integration._id,
            calendarSyncConfigId: seed.config._id,
        };
        await routinesDAO.insertOne(routine);
        await pushSnapshot(seed.userId, { entityType: 'routine', snapshot: routine }, 'create');
        const linked = await routinesDAO.findByOwnerAndId(routine._id, seed.userId);
        if (!linked?.calendarEventId) {
            throw new Error('routine was not linked to a Google series');
        }
        return { ...linked, calendarEventId: linked.calendarEventId };
    }

    /** Stores the routine change and records its series push as rate-limited, as the pushback would. */
    async function storeWithFailedPush(changed: RoutineInterface): Promise<void> {
        await routinesDAO.replaceById(changed._id, changed);
        await operationsDAO.insertOne({
            _id: `sync-audit-op-${randomUUID()}`,
            user: seed.userId,
            deviceId: `${runId}-device`,
            ts: changed.updatedTs,
            entityType: 'routine',
            entityId: changed._id,
            opType: 'update',
            snapshot: changed,
            syncFailed: true,
            failureReason: 'transient_exhausted',
            failureDetail: 'Rate Limit Exceeded',
            failedTs: changed.updatedTs,
        });
    }

    it('J1 — a pause whose cap was rate-limited is finished by Sync now', async () => {
        const linked = await createLinkedWeekly('J1');
        // The pause as Done stored it, with the push that should have capped Google lost.
        const pausedTs = dayjs();
        await storeWithFailedPush({ ...linked, active: false, updatedTs: pausedTs.toISOString() });
        expect((await getEvent(linked.calendarEventId)).recurrence?.[0]).not.toContain('UNTIL=');

        const syncRes = await triggerSync(sessionCookie, seed.integration._id);

        expect(syncRes).toMatchObject({ ok: true, repushedRoutines: 1 });
        const expectedUntil = `UNTIL=${pausedTs.subtract(1, 'day').utc().format('YYYYMMDD')}T235959Z`;
        expect((await getEvent(linked.calendarEventId)).recurrence?.[0]).toContain(expectedUntil);
    });

    it('J2 — an active routine edit whose push failed is re-sent by Sync now', async () => {
        const linked = await createLinkedWeekly('J2');
        const renamed = `${runId}-J2 Weekly (renamed)`;
        await storeWithFailedPush({ ...linked, title: renamed, updatedTs: dayjs().toISOString() });

        const syncRes = await triggerSync(sessionCookie, seed.integration._id);

        expect(syncRes).toMatchObject({ ok: true, repushedRoutines: 1 });
        expect((await getEvent(linked.calendarEventId)).summary).toBe(renamed);
    });
});
