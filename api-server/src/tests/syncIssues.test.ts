import dayjs from 'dayjs';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoogleCalendarProvider } from '../calendarProviders/GoogleCalendarProvider.js';
import calendarIntegrationsDAO from '../dataAccess/calendarIntegrationsDAO.js';
import calendarSyncConfigsDAO from '../dataAccess/calendarSyncConfigsDAO.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import operationsDAO from '../dataAccess/operationsDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import * as sseConnections from '../lib/sseConnections.js';
import { auth, closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { syncRoutes } from '../routes/sync.js';
import type {
    CalendarIntegrationInterface,
    CalendarSyncConfigInterface,
    ItemInterface,
    OperationInterface,
    OpFailureReason,
    RoutineInterface,
} from '../types/entities.js';
import { authenticatedRequest, oauthLogin, SESSION_COOKIE } from './helpers.js';

const app = new Hono().on(['GET', 'POST'], '/auth/*', (c) => auth.handler(c.req.raw)).route('/sync', syncRoutes);

// ─── Lifecycle ──────────────────────────────────────────────────────────────

beforeAll(async () => {
    await loadDataAccess('gtd_test_sync_issues');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    await Promise.all([
        db.collection('user').deleteMany({}),
        db.collection('session').deleteMany({}),
        db.collection('account').deleteMany({}),
        db.collection('verification').deleteMany({}),
        db.collection('items').deleteMany({}),
        db.collection('routines').deleteMany({}),
        db.collection('operations').deleteMany({}),
        db.collection('calendarIntegrations').deleteMany({}),
        db.collection('calendarSyncConfigs').deleteMany({}),
    ]);
    vi.restoreAllMocks();
    // Avoid live network call when retry triggers resolvePushContext on a calendar item.
    vi.spyOn(GoogleCalendarProvider.prototype, 'getCalendarTimeZone').mockResolvedValue('Asia/Jerusalem');
});

// ─── Helpers ────────────────────────────────────────────────────────────────

async function loginAsAlice(): Promise<string> {
    const { sessionCookie } = await oauthLogin(app, 'google');
    if (!sessionCookie) throw new Error('missing session cookie for Alice');
    return sessionCookie;
}

async function loginAsBob(): Promise<string> {
    // Use GitHub so Bob's account is distinct from Alice's Google identity.
    const { sessionCookie } = await oauthLogin(app, 'github', { email: 'bob@example.com', login: 'bob-gh' });
    if (!sessionCookie) throw new Error('missing session cookie for Bob');
    return sessionCookie;
}

async function getUserId(sessionCookie: string): Promise<string> {
    const res = await app.fetch(new Request('http://localhost:4000/auth/get-session', { headers: { Cookie: `${SESSION_COOKIE}=${sessionCookie}` } }));
    const { user } = (await res.json()) as { user: { id: string } };
    return user.id;
}

function makeFailedOp(userId: string, overrides: Partial<OperationInterface> & { failureReason: OpFailureReason }): OperationInterface {
    const now = dayjs().toISOString();
    const baseId = `op-${crypto.randomUUID()}`;
    return {
        _id: baseId,
        user: userId,
        deviceId: 'dev-1',
        ts: now,
        entityType: 'item',
        entityId: `item-${crypto.randomUUID()}`,
        opType: 'rsvp',
        snapshot: null,
        syncFailed: true,
        failureDetail: 'mocked detail',
        failedTs: now,
        ...overrides,
    };
}

function makeIntegration(userId: string): CalendarIntegrationInterface {
    const now = dayjs().toISOString();
    return {
        _id: 'int-issues',
        user: userId,
        provider: 'google',
        accessToken: 'at',
        refreshToken: 'rt',
        tokenExpiry: now,
        createdTs: now,
        updatedTs: now,
    };
}

function makeSyncConfig(userId: string): CalendarSyncConfigInterface {
    const now = dayjs().toISOString();
    return {
        _id: 'sync-issues',
        integrationId: 'int-issues',
        user: userId,
        calendarId: 'primary',
        isDefault: true,
        enabled: true,
        timeZone: 'Asia/Jerusalem',
        createdTs: now,
        updatedTs: now,
    };
}

function makeCalendarItem(userId: string, itemId: string): ItemInterface {
    const now = dayjs().toISOString();
    return {
        _id: itemId,
        user: userId,
        status: 'calendar',
        title: 'Linked meeting',
        timeStart: dayjs().add(1, 'day').toISOString(),
        timeEnd: dayjs().add(1, 'day').add(30, 'minute').toISOString(),
        calendarEventId: 'gcal-evt-1',
        calendarIntegrationId: 'int-issues',
        calendarSyncConfigId: 'sync-issues',
        attendees: [
            { email: 'me@example.com', responseStatus: 'needsAction', self: true },
            { email: 'host@example.com', responseStatus: 'accepted', organizer: true },
        ],
        responseStatus: 'needsAction',
        createdTs: now,
        updatedTs: now,
    };
}

/**
 * Seeds the 2026-08-19 incident shape: a GCal-linked daily routine, one trashed generated
 * instance, and the instance's update op previously marked failed by a rate-limited (403)
 * cancellation PATCH. Returns the failed op ready for a /sync/issues/:opId/retry call.
 */
async function seedRateLimitedCancellationOp(userId: string): Promise<OperationInterface> {
    await calendarIntegrationsDAO.insertEncrypted(makeIntegration(userId));
    await calendarSyncConfigsDAO.insertOne(makeSyncConfig(userId));
    const now = dayjs().toISOString();
    const routine: RoutineInterface = {
        _id: `routine-${crypto.randomUUID()}`,
        user: userId,
        title: 'Daily standup',
        routineType: 'calendar',
        rrule: 'FREQ=DAILY',
        template: {},
        active: true,
        createdTs: now,
        updatedTs: now,
        calendarItemTemplate: { timeOfDay: '09:45', duration: 15 },
        calendarEventId: 'recurring-master-issues',
        calendarIntegrationId: 'int-issues',
        calendarSyncConfigId: 'sync-issues',
    };
    await routinesDAO.insertOne(routine);
    const trashedInstance: ItemInterface = {
        _id: `item-${crypto.randomUUID()}`,
        user: userId,
        status: 'trash',
        title: 'Daily standup',
        routineId: routine._id,
        timeStart: dayjs().add(6, 'day').toISOString(),
        timeEnd: dayjs().add(6, 'day').add(15, 'minute').toISOString(),
        createdTs: now,
        updatedTs: now,
    };
    await itemsDAO.insertOne(trashedInstance);
    const op = makeFailedOp(userId, {
        entityId: trashedInstance._id as string,
        opType: 'update',
        snapshot: trashedInstance,
        failureReason: 'transient_exhausted',
        failureDetail: 'Rate Limit Exceeded',
    });
    await operationsDAO.insertOne(op);
    return op;
}

/**
 * A paused calendar routine whose pause op failed on a rate-limited cap, preceded by another paused
 * op — so replaying the failed op alone sees no active→paused transition.
 */
async function seedRateLimitedPauseOp(userId: string): Promise<OperationInterface> {
    await calendarIntegrationsDAO.insertEncrypted(makeIntegration(userId));
    await calendarSyncConfigsDAO.insertOne(makeSyncConfig(userId));
    const pausedTs = dayjs().subtract(1, 'hour').toISOString();
    const routine: RoutineInterface = {
        _id: `routine-${crypto.randomUUID()}`,
        user: userId,
        title: 'Video recording',
        routineType: 'calendar',
        rrule: 'FREQ=WEEKLY;BYDAY=TH',
        template: {},
        active: false,
        createdTs: '2026-07-23T18:15:00.000Z',
        updatedTs: pausedTs,
        calendarItemTemplate: { timeOfDay: '21:15', duration: 15 },
        calendarEventId: 'recurring-master-issues',
        calendarIntegrationId: 'int-issues',
        calendarSyncConfigId: 'sync-issues',
    };
    await routinesDAO.insertOne(routine);
    const earlierPause: OperationInterface = {
        _id: `op-${crypto.randomUUID()}`,
        user: userId,
        deviceId: 'dev-1',
        ts: dayjs(pausedTs).subtract(1, 'second').toISOString(),
        entityType: 'routine',
        entityId: routine._id,
        opType: 'update',
        snapshot: routine,
    };
    await operationsDAO.insertOne(earlierPause);
    const op = makeFailedOp(userId, {
        entityType: 'routine',
        entityId: routine._id,
        opType: 'update',
        snapshot: routine,
        failureReason: 'transient_exhausted',
        failureDetail: 'Rate Limit Exceeded',
    });
    await operationsDAO.insertOne(op);
    return op;
}

function runningMaster() {
    return {
        id: 'recurring-master-issues',
        title: 'Video recording',
        status: 'confirmed' as const,
        timeStart: '2026-07-23T21:15:00+03:00',
        timeEnd: '2026-07-23T21:30:00+03:00',
        recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TH'],
        updated: '2026-12-03T19:00:00.000Z',
    };
}

/** Everything a device that has pulled nothing yet would be sent — the pull query itself. */
const opsADeviceCanStillPull = (userId: string) => operationsDAO.findOpsAfter(userId, { ts: '', id: '' });

async function issueIds(sessionCookie: string): Promise<string[]> {
    const res = await authenticatedRequest(app, { method: 'GET', path: '/sync/issues', sessionCookie });
    const body = (await res.json()) as { issues: Array<{ _id: string }> };
    return body.issues.map((issue) => issue._id);
}

/** A failed rsvp op on a linked calendar item, with the integration it pushes through. */
async function seedFailedRsvpOp(userId: string, responseStatus: 'accepted' | 'declined' = 'accepted'): Promise<OperationInterface> {
    const itemId = `item-${crypto.randomUUID()}`;
    await calendarIntegrationsDAO.insertEncrypted(makeIntegration(userId));
    await calendarSyncConfigsDAO.insertOne(makeSyncConfig(userId));
    await itemsDAO.insertOne(makeCalendarItem(userId, itemId));
    const op = makeFailedOp(userId, {
        entityId: itemId,
        failureReason: 'scope_missing',
        rsvp: { itemId, calendarEventId: 'gcal-evt-1', calendarIntegrationId: 'int-issues', responseStatus },
    });
    await operationsDAO.insertOne(op);
    return op;
}

// ─── GET /sync/issues ──────────────────────────────────────────────────────

describe('GET /sync/issues', () => {
    it('returns rows for the session user with retryable flagged per failureReason', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        await operationsDAO.insertMany([
            makeFailedOp(userId, { failureReason: 'transient_exhausted' }),
            makeFailedOp(userId, { failureReason: 'scope_missing' }),
            makeFailedOp(userId, { failureReason: 'terminal' }),
            makeFailedOp(userId, { failureReason: 'entity_conflict', opType: 'update', notApplied: true }),
        ]);

        const res = await authenticatedRequest(app, { method: 'GET', path: '/sync/issues', sessionCookie: cookie });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { issues: Array<{ failureReason: OpFailureReason; retryable: boolean }> };
        expect(body.issues).toHaveLength(4);
        const byReason = new Map(body.issues.map((i) => [i.failureReason, i.retryable]));
        expect(byReason.get('transient_exhausted')).toBe(true);
        expect(byReason.get('scope_missing')).toBe(true);
        expect(byReason.get('terminal')).toBe(false);
        // A snapshot the collection refused (unique key owned by another row) can never apply on retry.
        expect(byReason.get('entity_conflict')).toBe(false);
    });

    it('includes entityTitle from the op snapshot, with a live-item fallback for snapshot-less rsvp ops', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const liveItemId = `item-${crypto.randomUUID()}`;
        await itemsDAO.insertOne(makeCalendarItem(userId, liveItemId));

        const snapshotOp = makeFailedOp(userId, {
            failureReason: 'entity_missing',
            opType: 'update',
            snapshot: { ...makeCalendarItem(userId, `item-${crypto.randomUUID()}`), title: 'Ghost item title' },
        });
        // rsvp ops carry no snapshot — the title must come from the live item.
        const rsvpOp = makeFailedOp(userId, { failureReason: 'scope_missing', entityId: liveItemId });
        // delete op on a gone entity: no snapshot AND no live item → row stays untitled.
        const untitledOp = makeFailedOp(userId, { failureReason: 'entity_missing', opType: 'delete' });
        // Non-item snapshots carry `name`, not `title` — the projection must read either.
        const now = dayjs().toISOString();
        const personOp = makeFailedOp(userId, {
            failureReason: 'entity_missing',
            opType: 'update',
            entityType: 'person',
            snapshot: { _id: `person-${crypto.randomUUID()}`, user: userId, name: 'Dana Cohen', createdTs: now, updatedTs: now },
        });
        await operationsDAO.insertMany([snapshotOp, rsvpOp, untitledOp, personOp]);

        const res = await authenticatedRequest(app, { method: 'GET', path: '/sync/issues', sessionCookie: cookie });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { issues: Array<{ _id: string; entityTitle?: string; failedTs?: string }> };
        const rowById = new Map(body.issues.map((i) => [i._id, i]));
        expect(rowById.get(snapshotOp._id)?.entityTitle).toBe('Ghost item title');
        expect(rowById.get(rsvpOp._id)?.entityTitle).toBe('Linked meeting');
        expect(rowById.get(untitledOp._id)?.entityTitle).toBeUndefined();
        expect(rowById.get(personOp._id)?.entityTitle).toBe('Dana Cohen');
        // failedTs rides along so the panel can display when the failure happened (ts mutates on retry).
        expect(rowById.get(snapshotOp._id)?.failedTs).toBe(snapshotOp.failedTs);
    });

    // One push that reached the server twice (its first answer was lost) logs two failed ops with
    // one snapshot; the panel folds them into one row by this field.
    it('names the updatedTs of the snapshot each op carries, and leaves it out for an op without a snapshot', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const snapshot: ItemInterface = {
            _id: 'item-twice',
            user: userId,
            status: 'inbox',
            title: 'Pushed twice',
            createdTs: '2026-01-01T00:00:00.000Z',
            updatedTs: '2026-01-02T00:00:00.000Z',
        };
        await operationsDAO.insertMany([
            makeFailedOp(userId, { entityId: 'item-twice', opType: 'update', snapshot, failureReason: 'entity_missing' }),
            makeFailedOp(userId, { entityId: 'item-twice', opType: 'update', snapshot, failureReason: 'entity_missing' }),
            makeFailedOp(userId, { entityId: 'item-gone', opType: 'delete', snapshot: null, failureReason: 'terminal' }),
        ]);

        const res = await authenticatedRequest(app, { method: 'GET', path: '/sync/issues', sessionCookie: cookie });

        const { issues } = (await res.json()) as { issues: Array<{ entityId: string; snapshotUpdatedTs?: string }> };
        expect(issues.filter((issue) => issue.entityId === 'item-twice').map((issue) => issue.snapshotUpdatedTs)).toEqual([
            snapshot.updatedTs,
            snapshot.updatedTs,
        ]);
        expect(issues.find((issue) => issue.entityId === 'item-gone')).not.toHaveProperty('snapshotUpdatedTs');
    });

    it("does not leak another user's item title into the live-title fallback (tenant isolation)", async () => {
        const aliceCookie = await loginAsAlice();
        const bobCookie = await loginAsBob();
        const aliceId = await getUserId(aliceCookie);
        const bobItemId = `item-${crypto.randomUUID()}`;
        // Bob owns the item; Alice has a snapshot-less rsvp op pointing at its id.
        await itemsDAO.insertOne(makeCalendarItem(await getUserId(bobCookie), bobItemId));
        await operationsDAO.insertOne(makeFailedOp(aliceId, { failureReason: 'scope_missing', entityId: bobItemId }));

        const res = await authenticatedRequest(app, { method: 'GET', path: '/sync/issues', sessionCookie: aliceCookie });
        const body = (await res.json()) as { issues: Array<{ entityTitle?: string }> };
        expect(body.issues).toHaveLength(1);
        const [row] = body.issues;
        if (!row) throw new Error('expected one issue row');
        expect(row.entityTitle).toBeUndefined(); // Bob's title must never surface
    });

    it('omits ops without syncFailed and ops belonging to other users (tenant isolation)', async () => {
        const aliceCookie = await loginAsAlice();
        const bobCookie = await loginAsBob();
        const aliceId = await getUserId(aliceCookie);
        const bobId = await getUserId(bobCookie);

        // One failed op per user, plus a healthy op for Alice that must NOT be returned.
        const aliceFailed = makeFailedOp(aliceId, { failureReason: 'transient_exhausted' });
        const bobFailed = makeFailedOp(bobId, { failureReason: 'terminal' });
        const aliceHealthy: OperationInterface = {
            _id: 'op-healthy',
            user: aliceId,
            deviceId: 'dev-1',
            ts: dayjs().toISOString(),
            entityType: 'item',
            entityId: 'item-healthy',
            opType: 'update',
            snapshot: null,
        };
        await operationsDAO.insertMany([aliceFailed, bobFailed, aliceHealthy]);

        const res = await authenticatedRequest(app, { method: 'GET', path: '/sync/issues', sessionCookie: aliceCookie });
        const body = (await res.json()) as { issues: Array<{ _id: string }> };
        const returnedIds = body.issues.map((i) => i._id);
        expect(returnedIds).toContain(aliceFailed._id);
        expect(returnedIds).not.toContain(bobFailed._id); // tenant isolation
        expect(returnedIds).not.toContain(aliceHealthy._id); // healthy op never surfaced
    });
});

// ─── POST /sync/issues/:opId/dismiss ───────────────────────────────────────

describe('POST /sync/issues/:opId/dismiss', () => {
    it('clears the issue but keeps the op in the log, so a device that has not pulled it yet still receives it', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const op = makeFailedOp(userId, { failureReason: 'terminal' });
        await operationsDAO.insertOne(op);

        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/dismiss`, sessionCookie: cookie });
        expect(res.status).toBe(200);

        expect(await issueIds(cookie)).toEqual([]);
        const { syncFailed: _sf, failureReason: _fr, failureDetail: _fd, failedTs: _ft, ...opWithoutFailure } = op;
        expect(await opsADeviceCanStillPull(userId)).toEqual([opWithoutFailure]);
    });

    it('keeps a dismissed quarantined op out of every pull and out of the issues list', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const quarantined = { ...makeFailedOp(userId, { failureReason: 'entity_missing' }), notApplied: true as const };
        await operationsDAO.insertOne(quarantined);

        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${quarantined._id}/dismiss`, sessionCookie: cookie });
        expect(res.status).toBe(200);

        expect(await issueIds(cookie)).toEqual([]);
        expect(await opsADeviceCanStillPull(userId)).toEqual([]);
        expect((await operationsDAO.findOne({ _id: quarantined._id }))?.notApplied).toBe(true);
    });

    it('answers 404 to a second dismiss, and to an op that is not an issue, and leaves the op alone', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const op = makeFailedOp(userId, { failureReason: 'terminal' });
        const {
            syncFailed: _sf,
            failureReason: _fr,
            failureDetail: _fd,
            failedTs: _ft,
            ...healthyFields
        } = makeFailedOp(userId, { failureReason: 'terminal' });
        const healthy: OperationInterface = { ...healthyFields, _id: 'op-never-failed' };
        await operationsDAO.insertMany([op, healthy]);
        const dismiss = (opId: string) => authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${opId}/dismiss`, sessionCookie: cookie });

        expect((await dismiss(op._id)).status).toBe(200);
        expect((await dismiss(op._id)).status).toBe(404);
        expect((await dismiss(healthy._id)).status).toBe(404);

        expect(await operationsDAO.findOne({ _id: healthy._id })).toEqual(healthy);
        expect(await opsADeviceCanStillPull(userId)).toHaveLength(2);
    });

    it("returns 404 when dismissing another user's op (tenant isolation)", async () => {
        const aliceCookie = await loginAsAlice();
        const bobCookie = await loginAsBob();
        const aliceId = await getUserId(aliceCookie);
        const bobOp = makeFailedOp(await getUserId(bobCookie), { failureReason: 'terminal' });
        await operationsDAO.insertOne(bobOp);

        // Alice tries to dismiss Bob's op — must 404 and the row must remain.
        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${bobOp._id}/dismiss`, sessionCookie: aliceCookie });
        expect(res.status).toBe(404);
        const stillThere = await operationsDAO.findOne({ _id: bobOp._id });
        expect(stillThere?.user).toBe(bobOp.user);
        // Sanity: Alice's own ops untouched (the misfire didn't leak into Alice's row set).
        expect(await operationsDAO.findArray({ user: aliceId })).toHaveLength(0);
    });
});

// ─── POST /sync/issues/:opId/retry ─────────────────────────────────────────

describe('POST /sync/issues/:opId/retry', () => {
    it('re-runs replayRsvpOp and, on success, clears the issue while the op stays in the log', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const itemId = `item-${crypto.randomUUID()}`;
        await calendarIntegrationsDAO.insertEncrypted(makeIntegration(userId));
        await calendarSyncConfigsDAO.insertOne(makeSyncConfig(userId));
        await itemsDAO.insertOne(makeCalendarItem(userId, itemId));

        // Seed a previously-failed rsvp op (scope_missing) so the panel surfaces it as retryable.
        const op = makeFailedOp(userId, {
            entityId: itemId,
            failureReason: 'scope_missing',
            rsvp: {
                itemId,
                calendarEventId: 'gcal-evt-1',
                calendarIntegrationId: 'int-issues',
                responseStatus: 'accepted',
            },
        });
        await operationsDAO.insertOne(op);

        // This time the provider succeeds — the issue clears.
        vi.spyOn(GoogleCalendarProvider.prototype, 'getMyEmail').mockResolvedValue('me@example.com');
        const patchSpy = vi.spyOn(GoogleCalendarProvider.prototype, 'patchEventAttendees').mockResolvedValue(undefined);

        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: boolean };
        expect(body.ok).toBe(true);
        expect(patchSpy).toHaveBeenCalledOnce();
        // Successful retry → the panel entry clears, and the op is still there for a device that
        // has not pulled it yet (deleting it lost that device the change for good).
        expect(await issueIds(cookie)).toEqual([]);
        expect((await opsADeviceCanStillPull(userId)).map((pullable) => pullable._id)).toContain(op._id);
    });

    it('a retried create fans the server-stamped link op out to every device (the originating one included)', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await calendarIntegrationsDAO.insertEncrypted(makeIntegration(userId));
        await calendarSyncConfigsDAO.insertOne(makeSyncConfig(userId));
        // The create that failed transiently: the row exists but was never linked.
        const {
            calendarEventId: _e,
            calendarIntegrationId: _i,
            calendarSyncConfigId: _c,
            ...unlinked
        } = makeCalendarItem(userId, `item-${crypto.randomUUID()}`);
        await itemsDAO.insertOne(unlinked);
        const op = makeFailedOp(userId, { entityId: unlinked._id as string, opType: 'create', snapshot: unlinked, failureReason: 'transient_exhausted' });
        await operationsDAO.insertOne(op);
        vi.spyOn(GoogleCalendarProvider.prototype, 'createEvent').mockResolvedValue({ eventId: 'gcal-evt-retried' });
        const sseSpy = vi.spyOn(sseConnections, 'notifyUserViaSse');

        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });
        expect(res.status).toBe(200);

        expect((await itemsDAO.findByOwnerAndId(unlinked._id as string, userId))?.calendarEventId).toBe('gcal-evt-retried');
        // The link stamp is a server op: no source device to echo-suppress.
        const hasNoSourceDevice = (payload: object) => !('sourceDeviceId' in payload) || payload.sourceDeviceId === undefined;
        const linkFanOut = sseSpy.mock.calls.find(([user, payload]) => user === userId && hasNoSourceDevice(payload));
        expect(linkFanOut).toBeDefined();
    });

    it('re-marks syncFailed when the retry hits the same failure again', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const itemId = `item-${crypto.randomUUID()}`;
        await calendarIntegrationsDAO.insertEncrypted(makeIntegration(userId));
        await calendarSyncConfigsDAO.insertOne(makeSyncConfig(userId));
        await itemsDAO.insertOne(makeCalendarItem(userId, itemId));

        const op = makeFailedOp(userId, {
            entityId: itemId,
            failureReason: 'scope_missing',
            rsvp: { itemId, calendarEventId: 'gcal-evt-1', calendarIntegrationId: 'int-issues', responseStatus: 'declined' },
        });
        await operationsDAO.insertOne(op);

        vi.spyOn(GoogleCalendarProvider.prototype, 'getMyEmail').mockResolvedValue('me@example.com');
        vi.spyOn(GoogleCalendarProvider.prototype, 'patchEventAttendees').mockRejectedValue(new Error('invalid_grant'));

        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: boolean; failureReason?: string };
        expect(body.ok).toBe(false);
        // The same op carries the markers again, so the panel re-surfaces it — and nothing was
        // added to or removed from the log.
        const failedRows = await operationsDAO.findArray({ user: userId, entityId: itemId, syncFailed: true });
        expect(failedRows).toHaveLength(1);
        const [refreshed] = failedRows;
        if (!refreshed) throw new Error('expected the re-failed retried op to persist');
        expect(refreshed._id).toBe(op._id);
        expect(refreshed.failureReason).toBe('scope_missing');
        expect(body.failureReason).toBe('scope_missing');
        expect(await operationsDAO.findArray({ user: userId })).toHaveLength(1);
    });

    it.each([
        // A response Google accepted changes the item, and that row follows as an ordinary snapshot op.
        { outcome: 'succeeds', patch: () => Promise.resolve(undefined), opsAfterTheRetriedOp: ['update'] },
        { outcome: 'fails again', patch: () => Promise.reject(new Error('invalid_grant')), opsAfterTheRetriedOp: [] },
    ])('a retry that $outcome leaves the op at its place in the log: no device loses it and none is sent it twice', async ({ patch, opsAfterTheRetriedOp }) => {
        // An op is delivered by its (ts, _id) position. Retry used to republish it under a fresh
        // identity and delete the original — and, on success, the republished row too — so a device
        // that had not pulled it yet never received the change.
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const op = await seedFailedRsvpOp(userId);
        const cursorBehindTheOp = { ts: '', id: '' };
        const cursorPastTheOp = { ts: op.ts, id: op._id };
        vi.spyOn(GoogleCalendarProvider.prototype, 'getMyEmail').mockResolvedValue('me@example.com');
        vi.spyOn(GoogleCalendarProvider.prototype, 'patchEventAttendees').mockImplementation(patch);

        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });
        expect(res.status).toBe(200);

        const behind = (await operationsDAO.findOpsAfter(userId, cursorBehindTheOp)).filter((pullable) => pullable.opType === 'rsvp');
        expect(behind.map((pullable) => ({ _id: pullable._id, ts: pullable.ts }))).toEqual([{ _id: op._id, ts: op.ts }]);
        expect((await operationsDAO.findOpsAfter(userId, cursorPastTheOp)).map((pullable) => pullable.opType)).toEqual(opsAfterTheRetriedOp);
    });

    it('a second retry of an issue that the first one cleared is refused and pushes nothing more', async () => {
        const cookie = await loginAsAlice();
        const op = await seedFailedRsvpOp(await getUserId(cookie));
        vi.spyOn(GoogleCalendarProvider.prototype, 'getMyEmail').mockResolvedValue('me@example.com');
        const patchSpy = vi.spyOn(GoogleCalendarProvider.prototype, 'patchEventAttendees').mockResolvedValue(undefined);
        const retry = () => authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });

        expect((await retry()).status).toBe(200);
        expect((await retry()).status).toBe(400);

        expect(patchSpy).toHaveBeenCalledOnce();
    });

    it('two retries racing for one issue push to Google once', async () => {
        const cookie = await loginAsAlice();
        const op = await seedFailedRsvpOp(await getUserId(cookie));
        vi.spyOn(GoogleCalendarProvider.prototype, 'getMyEmail').mockResolvedValue('me@example.com');
        const patchSpy = vi.spyOn(GoogleCalendarProvider.prototype, 'patchEventAttendees').mockResolvedValue(undefined);
        const retry = () => authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });

        const statuses = (await Promise.all([retry(), retry()])).map((res) => res.status);

        expect(statuses.toSorted()).toEqual([200, 400]);
        expect(patchSpy).toHaveBeenCalledOnce();
    });

    it('a retry that fails again can be dismissed, and the op still reaches devices', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const op = await seedFailedRsvpOp(userId, 'declined');
        vi.spyOn(GoogleCalendarProvider.prototype, 'getMyEmail').mockResolvedValue('me@example.com');
        vi.spyOn(GoogleCalendarProvider.prototype, 'patchEventAttendees').mockRejectedValue(new Error('invalid_grant'));

        await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });
        expect(await issueIds(cookie)).toEqual([op._id]);
        const dismissed = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/dismiss`, sessionCookie: cookie });

        expect(dismissed.status).toBe(200);
        expect(await issueIds(cookie)).toEqual([]);
        expect((await opsADeviceCanStillPull(userId)).map((pullable) => pullable._id)).toEqual([op._id]);
    });

    it.each(['terminal', 'entity_missing', 'entity_conflict'] as const)(
        'returns 400 when the op is %s (not retryable) and leaves it as it was',
        async (failureReason) => {
            const cookie = await loginAsAlice();
            const userId = await getUserId(cookie);
            const op = makeFailedOp(userId, { failureReason });
            await operationsDAO.insertOne(op);

            const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });

            expect(res.status).toBe(400);
            // Left untouched — dismiss is the only path forward.
            expect(await operationsDAO.findOne({ _id: op._id })).toEqual(op);
        },
    );

    it('puts the issue back when the replay itself breaks, so the claim does not leave it cleared and unpushed', async () => {
        const cookie = await loginAsAlice();
        const op = await seedFailedRsvpOp(await getUserId(cookie));
        const patchSpy = vi.spyOn(GoogleCalendarProvider.prototype, 'patchEventAttendees').mockResolvedValue(undefined);
        // Not a Google failure (those are recorded on the op by the replay): the replay never got that far.
        vi.spyOn(itemsDAO, 'findByOwnerAndId').mockRejectedValueOnce(new Error('mongo went away'));
        vi.spyOn(console, 'error').mockImplementation(() => {});

        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });

        expect(res.status).toBe(500);
        expect(patchSpy).not.toHaveBeenCalled();
        expect(await operationsDAO.findOne({ _id: op._id })).toEqual(op);
        expect(await issueIds(cookie)).toEqual([op._id]);
    });

    it('can be retried again after a replay that broke', async () => {
        const cookie = await loginAsAlice();
        const op = await seedFailedRsvpOp(await getUserId(cookie));
        vi.spyOn(GoogleCalendarProvider.prototype, 'getMyEmail').mockResolvedValue('me@example.com');
        const patchSpy = vi.spyOn(GoogleCalendarProvider.prototype, 'patchEventAttendees').mockResolvedValue(undefined);
        vi.spyOn(itemsDAO, 'findByOwnerAndId').mockRejectedValueOnce(new Error('mongo went away'));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const retry = () => authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });

        expect((await retry()).status).toBe(500);
        expect((await retry()).status).toBe(200);

        expect(patchSpy).toHaveBeenCalledOnce();
        expect(await issueIds(cookie)).toEqual([]);
    });

    it('retries a rate-limited routine-instance cancellation via the generic pushback and clears the row on success', async () => {
        // End-to-end shape of the 2026-08-19 incident: a burst-trash cancellation PATCH was
        // rate-limited (403 Rate Limit Exceeded → transient_exhausted). The panel's Retry must
        // re-fire maybePushToGCal, land the cancellation once Google stops throttling, and clear
        // the row.
        const cookie = await loginAsAlice();
        const op = await seedRateLimitedCancellationOp(await getUserId(cookie));

        // Google has stopped throttling — the retried cancellation goes through.
        const cancelSpy = vi.spyOn(GoogleCalendarProvider.prototype, 'cancelRecurringInstance').mockResolvedValue(undefined);

        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: boolean };
        expect(body.ok).toBe(true);
        expect(cancelSpy).toHaveBeenCalledOnce();
        expect(cancelSpy.mock.calls[0]?.[0]).toBe('recurring-master-issues');
        expect(await issueIds(cookie)).toEqual([]);
        expect(await operationsDAO.findOne({ _id: op._id })).not.toBeNull();
    });

    it('re-marks a routine-instance cancellation retry that is rate-limited again', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const op = await seedRateLimitedCancellationOp(userId);

        const stillThrottled = Object.assign(new Error('Rate Limit Exceeded'), {
            code: 403,
            errors: [{ reason: 'rateLimitExceeded' }],
        });
        vi.spyOn(GoogleCalendarProvider.prototype, 'cancelRecurringInstance').mockRejectedValue(stillThrottled);

        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: boolean; failureReason?: string };
        expect(body.ok).toBe(false);
        expect(body.failureReason).toBe('transient_exhausted');
        // Retry republished the op under a fresh (ts, _id); the re-failed row stays retryable —
        // not demoted to terminal by the 403 — and surfaces under its new id.
        const [refreshed] = await operationsDAO.findArray({ user: userId, entityId: op.entityId, syncFailed: true });
        if (!refreshed) throw new Error('expected the re-failed retried op to persist');
        expect(refreshed.failureReason).toBe('transient_exhausted');
    });

    // 2026-12-05: a pause whose cap was rate-limited. Replaying the op diffed it against the op before
    // it — also paused — saw no transition, and cleared the row without ever capping the series.
    it('retrying a rate-limited pause caps the series that Google still runs', async () => {
        const cookie = await loginAsAlice();
        const op = await seedRateLimitedPauseOp(await getUserId(cookie));
        vi.spyOn(GoogleCalendarProvider.prototype, 'getEvent').mockResolvedValue(runningMaster());
        const capSpy = vi.spyOn(GoogleCalendarProvider.prototype, 'capRecurringEvent').mockResolvedValue(undefined);

        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });

        expect(res.status).toBe(200);
        expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
        expect(capSpy).toHaveBeenCalledExactlyOnceWith('recurring-master-issues', expect.any(String), expect.any(String), expect.any(String));
        expect(await operationsDAO.findArray({ user: op.user, entityId: op.entityId, syncFailed: true })).toHaveLength(0);
    });

    // The retry route republishes the op under a fresh ts; the cap must still land at the pause.
    it('caps a pause retried days later at the day before the pause, not the retry', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const op = await seedRateLimitedPauseOp(userId);
        const pausedTs = dayjs().subtract(3, 'day').toISOString();
        await routinesDAO.updateOne({ _id: op.entityId }, { $set: { updatedTs: pausedTs } });
        await operationsDAO.updateOne({ _id: op._id }, { $set: { 'snapshot.updatedTs': pausedTs } });
        vi.spyOn(GoogleCalendarProvider.prototype, 'getEvent').mockResolvedValue(runningMaster());
        const capSpy = vi.spyOn(GoogleCalendarProvider.prototype, 'capRecurringEvent').mockResolvedValue(undefined);

        await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });

        const expectedUntil = `${dayjs(pausedTs).subtract(1, 'day').utc().format('YYYYMMDD')}T235959Z`;
        expect(capSpy).toHaveBeenCalledExactlyOnceWith('recurring-master-issues', expectedUntil, expect.any(String), expect.any(String));
    });

    it('re-marks a pause retry that Google rate-limits again', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const op = await seedRateLimitedPauseOp(userId);
        vi.spyOn(GoogleCalendarProvider.prototype, 'getEvent').mockResolvedValue(runningMaster());
        const stillThrottled = Object.assign(new Error('Rate Limit Exceeded'), { code: 403, errors: [{ reason: 'rateLimitExceeded' }] });
        vi.spyOn(GoogleCalendarProvider.prototype, 'capRecurringEvent').mockRejectedValue(stillThrottled);

        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });

        const body = (await res.json()) as { ok: boolean; failureReason?: string };
        expect(body).toEqual({ ok: false, failureReason: 'transient_exhausted' });
        const [refreshed] = await operationsDAO.findArray({ user: userId, entityId: op.entityId, syncFailed: true });
        if (!refreshed) throw new Error('expected the re-failed retried op to persist');
        expect(refreshed.failureReason).toBe('transient_exhausted');
    });

    // Replaying the op would push its stale snapshot: a re-pause or re-link of a routine that is gone.
    it('settles a routine op retry without touching Google once the routine is deleted', async () => {
        const cookie = await loginAsAlice();
        const op = await seedRateLimitedPauseOp(await getUserId(cookie));
        await routinesDAO.deleteByOwner(op.entityId, op.user);
        const getEventSpy = vi.spyOn(GoogleCalendarProvider.prototype, 'getEvent');

        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });

        expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
        expect(getEventSpy).not.toHaveBeenCalled();
    });

    it('never re-links a routine that was disconnected from Google since the failure', async () => {
        const cookie = await loginAsAlice();
        const op = await seedRateLimitedPauseOp(await getUserId(cookie));
        await routinesDAO.updateOne({ _id: op.entityId }, { $set: { lastKnownCalendarEventId: 'recurring-master-issues' } });
        const getEventSpy = vi.spyOn(GoogleCalendarProvider.prototype, 'getEvent');

        await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });

        expect(getEventSpy).not.toHaveBeenCalled();
    });

    // Reporting success here would drop the row while Google still runs the series.
    it('keeps the row, asking for a reconnect, when the calendar connection is suspended', async () => {
        const cookie = await loginAsAlice();
        const op = await seedRateLimitedPauseOp(await getUserId(cookie));
        await calendarIntegrationsDAO.updateOne({ _id: 'int-issues' }, { $set: { status: 'suspended' } });

        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${op._id}/retry`, sessionCookie: cookie });

        expect(await res.json()).toEqual({ ok: false, failureReason: 'scope_missing' });
    });

    it("returns 404 when retrying another user's op (tenant isolation)", async () => {
        const aliceCookie = await loginAsAlice();
        const bobCookie = await loginAsBob();
        const bobOp = makeFailedOp(await getUserId(bobCookie), { failureReason: 'scope_missing' });
        await operationsDAO.insertOne(bobOp);

        const res = await authenticatedRequest(app, { method: 'POST', path: `/sync/issues/${bobOp._id}/retry`, sessionCookie: aliceCookie });
        expect(res.status).toBe(404);
        // Bob's op preserved — no cross-tenant write.
        const stillThere = await operationsDAO.findOne({ _id: bobOp._id });
        expect(stillThere?.syncFailed).toBe(true);
    });
});
