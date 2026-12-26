/** biome-ignore-all lint/style/noNonNullAssertion: test code asserts status before using ! */
import dayjs from 'dayjs';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import itemsDAO from '../dataAccess/itemsDAO.js';
import operationsDAO from '../dataAccess/operationsDAO.js';
import { recordOperation } from '../lib/operationHelpers.js';
import { PULL_PAGE_MAX } from '../lib/pullPaging.js';
import { STALE_DEVICE_DAYS } from '../lib/purgeFloor.js';
import { sseConnectionCountForUser } from '../lib/sseConnections.js';
import { auth, closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { syncRoutes } from '../routes/sync.js';
import {
    type DeviceSyncStateInterface,
    type DeviceUserInterface,
    deviceSyncStateId,
    type EntityType,
    type ItemInterface,
    MAX_OP_ID,
    type OperationInterface,
    type OpType,
    type PersonInterface,
    type PushSubscriptionRecord,
    type RoutineInterface,
    type WorkContextInterface,
} from '../types/entities.js';
import { authenticatedRequest, bootstrapAsSessionAccount, namingAccount, oauthLogin, SESSION_COOKIE } from './helpers.js';

const app = new Hono().on(['GET', 'POST'], '/auth/*', (c) => auth.handler(c.req.raw)).route('/sync', syncRoutes);

// ─── Lifecycle ──────────────────────────────────────────────────────────────

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    // Env cleanup FIRST: if closeDataAccess throws, a leftover '0' would silently disable the
    // holdback for every later-running test file (vitest runs files in one process).
    delete process.env.SYNC_CURSOR_HOLDBACK_SECONDS;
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
        db.collection('people').deleteMany({}),
        db.collection('workContexts').deleteMany({}),
        db.collection('operations').deleteMany({}),
        db.collection('deviceSyncState').deleteMany({}),
        db.collection('pushSubscriptions').deleteMany({}),
        db.collection('deviceUsers').deleteMany({}),
    ]);
    vi.restoreAllMocks();
    // Zero the pull/bootstrap cursor holdback for this file: the cursor-mechanics and purge tests
    // below drive multi-pull ack sequences that would otherwise need real >5s waits per assertion.
    // Tests that exercise the holdback itself override this locally (see the holdback describe).
    process.env.SYNC_CURSOR_HOLDBACK_SECONDS = '0';
});

// ─── Local helpers ──────────────────────────────────────────────────────────

async function loginAsAlice(): Promise<string> {
    const { sessionCookie } = await oauthLogin(app, 'google');
    return sessionCookie!;
}

async function loginAsBob(): Promise<string> {
    // Use GitHub (not Google) so Bob gets a different provider identity — Google logins always
    // use the same GOOGLE_TOKEN.id_token.sub ('g1'), which would link Bob to Alice's account.
    const { sessionCookie } = await oauthLogin(app, 'github', { email: 'bob@example.com', login: 'bob-gh' });
    return sessionCookie!;
}

async function getUserId(sessionCookie: string): Promise<string> {
    const res = await app.fetch(
        new Request('http://localhost:4000/auth/get-session', {
            headers: { Cookie: `${SESSION_COOKIE}=${sessionCookie}` },
        }),
    );
    const { user } = (await res.json()) as { user: { id: string } };
    return user.id;
}

function makeClientOp(entityType: EntityType, entityId: string, opType: OpType, snapshot: Record<string, unknown> | null) {
    return { entityType, entityId, opType, queuedAt: dayjs().toISOString(), snapshot };
}

// Snapshots in tests omit the `userId` field — the server strips it from inbound ops anyway, and
// the /sync/push mismatch guard rejects ops whose snapshot.userId disagrees with the session.
// Real clients always set `userId === session.user.id` (validated separately in sync.push.mismatch).
function makeItemSnapshot(entityId: string, updatedTs: string, overrides?: Record<string, unknown>) {
    return {
        _id: entityId,
        status: 'inbox',
        title: 'Test Item',
        createdTs: '2024-01-01T00:00:00.000Z',
        updatedTs,
        ...overrides,
    };
}

async function push(sessionCookie: string, deviceId: string, ops: ReturnType<typeof makeClientOp>[]) {
    return authenticatedRequest(app, { method: 'POST', path: '/sync/push', sessionCookie, body: { deviceId, ops } });
}

async function pull(
    sessionCookie: string,
    opts: {
        since?: string;
        sinceId?: string;
        ackedTs?: string;
        ackedId?: string;
        deviceId?: string;
        timezone?: string;
        appVersion?: string;
        limit?: string;
        expectUserId?: string;
    } = {},
) {
    const params = new URLSearchParams();
    if (opts.limit !== undefined) params.set('limit', opts.limit);
    // Names the session's own account unless the test names another: a pull that names none is refused.
    params.set('expectUserId', opts.expectUserId ?? (await getUserId(sessionCookie)));
    if (opts.since !== undefined) params.set('since', opts.since);
    if (opts.sinceId !== undefined) params.set('sinceId', opts.sinceId);
    if (opts.ackedTs !== undefined) params.set('ackedTs', opts.ackedTs);
    if (opts.ackedId !== undefined) params.set('ackedId', opts.ackedId);
    if (opts.deviceId !== undefined) params.set('deviceId', opts.deviceId);
    if (opts.timezone !== undefined) params.set('timezone', opts.timezone);
    if (opts.appVersion !== undefined) params.set('appVersion', opts.appVersion);
    return authenticatedRequest(app, { method: 'GET', path: `/sync/pull?${params}`, sessionCookie });
}

/**
 * Inserts a `deviceSyncState` row directly, mirroring the shape /sync/bootstrap creates. /sync/pull
 * now answers 409 bootstrapRequired for a deviceId with no row (the reaped-device guard), so tests
 * that model "a registered device pulls" must seed the row first — the real client always
 * bootstraps before its first pull, which is exactly what this stands in for.
 */
async function registerDevice(deviceId: string, userId: string, row: { lastSyncedTs?: string; lastSyncedId?: string; lastSeenTs?: string } = {}) {
    await db.collection<DeviceSyncStateInterface>('deviceSyncState').insertOne({
        _id: deviceSyncStateId(deviceId, userId),
        deviceId,
        user: userId,
        lastSyncedTs: row.lastSyncedTs ?? dayjs(0).toISOString(),
        lastSyncedId: row.lastSyncedId ?? '',
        lastSeenTs: row.lastSeenTs ?? dayjs().toISOString(),
    });
}

/** A deviceSyncState row as written before the compound (ts, _id) cursor existed: no `lastSyncedId` (read back as ''). */
type LegacyDeviceSyncStateRow = Omit<DeviceSyncStateInterface, 'lastSyncedId'>;

/** Small delay to guarantee strictly-ordered ISO timestamps across sequential operations. */
const tick = () => new Promise<void>((r) => setTimeout(r, 5));

/**
 * Per-test cursor-holdback override. The file default is '0' (re-set in beforeEach) so cursor/purge
 * mechanics don't need real multi-second waits; holdback-focused tests opt into a real window here.
 */
function setHoldbackSeconds(value: string): void {
    process.env.SYNC_CURSOR_HOLDBACK_SECONDS = value;
}

/**
 * Polls a predicate against MongoDB until it returns true or the timeout elapses. Returns silently
 * on timeout, so the caller's own `expect(...)` reports the meaningful diff.
 * Use this for assertions on fire-and-forget writes the response does not await — the purge and
 * stale-device reap in /sync/pull, the auth middleware's deviceUsers upsert. A fixed `tick()` is
 * racy under CPU load (each is several awaits); polling passes as soon as the write lands.
 */
async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await predicate()) {
            return;
        }
        await new Promise<void>((r) => setTimeout(r, 10));
    }
}

// ─── POST /sync/push ────────────────────────────────────────────────────────

describe('POST /sync/push', () => {
    it('item create: 200, item stored in items collection, op stored in operations', async () => {
        const cookie = await loginAsAlice();
        const entityId = crypto.randomUUID();

        const res = await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);

        expect(res.status).toBe(200);
        expect(await db.collection<ItemInterface>('items').countDocuments({ _id: entityId })).toBe(1);
        expect(await db.collection<OperationInterface>('operations').countDocuments({ entityId })).toBe(1);
    });

    it('item update last-write-wins: newer ts replaces, older ts is ignored', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const entityId = crypto.randomUUID();

        // Seed an item directly at T1
        await db.collection<ItemInterface>('items').insertOne({
            _id: entityId,
            user: userId,
            status: 'inbox',
            title: 'Original',
            createdTs: '2024-01-01T00:00:00.000Z',
            updatedTs: '2024-01-02T00:00:00.000Z',
        });

        // Push update with T2 > T1 → should replace
        await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'update', makeItemSnapshot(entityId, '2024-01-03T00:00:00.000Z', { title: 'Updated' }))]);
        const afterNewer = await db.collection<ItemInterface>('items').findOne({ _id: entityId });
        expect(afterNewer?.title).toBe('Updated');

        // Push update with T0 < current updatedTs → should be ignored (stale write rejected)
        await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'update', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z', { title: 'Stale' }))]);
        const afterStale = await db.collection<ItemInterface>('items').findOne({ _id: entityId });
        expect(afterStale?.title).toBe('Updated');
    });

    it('item delete: item removed from items collection, op recorded', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const entityId = crypto.randomUUID();

        await db.collection<ItemInterface>('items').insertOne({
            _id: entityId,
            user: userId,
            status: 'inbox',
            title: 'To delete',
            createdTs: '2024-01-01T00:00:00.000Z',
            updatedTs: '2024-01-01T00:00:00.000Z',
        });

        const res = await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'delete', null)]);

        expect(res.status).toBe(200);
        expect(await db.collection<ItemInterface>('items').countDocuments({ _id: entityId })).toBe(0);
        expect(await db.collection<OperationInterface>('operations').countDocuments({ entityId, opType: 'delete' })).toBe(1);
    });

    it('routine delete: succeeds when routine is already gone (concurrent delete from another device)', async () => {
        const cookie = await loginAsAlice();
        const routineId = crypto.randomUUID();
        // Routine intentionally NOT inserted: models the case where another device's delete arrived first.
        const res = await push(cookie, 'dev-1', [makeClientOp('routine', routineId, 'delete', null)]);
        expect(res.status).toBe(200);
        const op = await db.collection<OperationInterface>('operations').findOne({ entityId: routineId, opType: 'delete' });
        expect(op?.snapshot).toBeNull();
    });

    it('stale item update for a superseded routine instance: 200, skipped, no resurrection (E11000 regression, 2026-08-03 incident)', async () => {
        // Reproduces the stuck-sync incident: a client queued "mark instance done" offline, the
        // routine's items were regenerated server-side (old item deleted, a NEW item claimed the
        // same unique (user, calendarInstanceEventId) key), and every retry of the queued op then
        // 500'd on E11000 — permanently wedging the client's sync. The push must now succeed and
        // simply skip the unappliable op.
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const staleId = crypto.randomUUID(); // deleted by regeneration; the client doesn't know
        const successorId = crypto.randomUUID();
        const instanceKey = 'gcal-evt-abc_20260803T071500Z';

        await db.collection<ItemInterface>('items').insertOne({
            _id: successorId,
            user: userId,
            status: 'done',
            title: 'Daily standup',
            timeStart: '2026-08-03T10:15:00',
            timeEnd: '2026-08-03T10:30:00',
            calendarInstanceEventId: instanceKey,
            createdTs: '2026-08-02T11:18:16.231Z',
            updatedTs: '2026-08-03T14:43:05.562Z',
        });

        const res = await push(cookie, 'dev-1', [
            makeClientOp(
                'item',
                staleId,
                'update',
                makeItemSnapshot(staleId, '2026-08-03T19:08:11.722Z', {
                    status: 'done',
                    title: 'Daily standup',
                    timeStart: '2026-08-03T10:15:00',
                    timeEnd: '2026-08-03T10:30:00',
                    calendarInstanceEventId: instanceKey,
                }),
            ),
        ]);

        expect(res.status).toBe(200);
        // Not resurrected, and the successor still solely owns the unique key.
        expect(await db.collection<ItemInterface>('items').countDocuments({ _id: staleId })).toBe(0);
        expect(await db.collection<ItemInterface>('items').countDocuments({ user: userId, calendarInstanceEventId: instanceKey })).toBe(1);
        // The op is still recorded for audit.
        expect(await db.collection<OperationInterface>('operations').countDocuments({ entityId: staleId })).toBe(1);
    });

    it('routine delete: pre-delete snapshot is captured on the recorded op', async () => {
        // The client sends `snapshot: null` for delete ops. The server hydrates the snapshot
        // from the current routine doc so the calendar push-back cascade can read calendarEventId.
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const routineId = crypto.randomUUID();

        await db.collection<RoutineInterface>('routines').insertOne({
            _id: routineId,
            user: userId,
            title: 'Weekly standup',
            routineType: 'calendar',
            rrule: 'FREQ=WEEKLY;BYDAY=MO',
            template: {},
            active: true,
            calendarEventId: 'gcal-evt-xyz',
            calendarIntegrationId: 'int-xyz',
            createdTs: '2024-01-01T00:00:00.000Z',
            updatedTs: '2024-01-01T00:00:00.000Z',
        });

        await push(cookie, 'dev-1', [makeClientOp('routine', routineId, 'delete', null)]);

        expect(await db.collection<RoutineInterface>('routines').countDocuments({ _id: routineId })).toBe(0);
        const op = await db.collection<OperationInterface>('operations').findOne({ entityId: routineId, opType: 'delete' });
        expect(op?.snapshot).toMatchObject({ _id: routineId, calendarEventId: 'gcal-evt-xyz', calendarIntegrationId: 'int-xyz' });
    });

    it('all four entity types are stored in their respective collections', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const itemId = crypto.randomUUID();
        const routineId = crypto.randomUUID();
        const personId = crypto.randomUUID();
        const workContextId = crypto.randomUUID();

        const ts = '2024-01-01T00:00:00.000Z';
        await push(cookie, 'dev-1', [
            makeClientOp('item', itemId, 'create', makeItemSnapshot(itemId, ts)),
            makeClientOp('routine', routineId, 'create', {
                _id: routineId,
                userId,
                title: 'Daily standup',
                routineType: 'nextAction',
                rrule: 'FREQ=DAILY',
                template: {},
                active: true,
                createdTs: ts,
                updatedTs: ts,
            }),
            makeClientOp('person', personId, 'create', { _id: personId, userId, name: 'Alice', createdTs: ts, updatedTs: ts }),
            makeClientOp('workContext', workContextId, 'create', { _id: workContextId, userId, name: 'At desk', createdTs: ts, updatedTs: ts }),
        ]);

        expect(await db.collection<ItemInterface>('items').countDocuments({ _id: itemId })).toBe(1);
        expect(await db.collection<RoutineInterface>('routines').countDocuments({ _id: routineId })).toBe(1);
        expect(await db.collection<PersonInterface>('people').countDocuments({ _id: personId })).toBe(1);
        expect(await db.collection<WorkContextInterface>('workContexts').countDocuments({ _id: workContextId })).toBe(1);
    });

    it('empty ops array: returns 200 without writing anything', async () => {
        const cookie = await loginAsAlice();

        const res = await push(cookie, 'dev-1', []);

        expect(res.status).toBe(200);
        expect(await db.collection<OperationInterface>('operations').countDocuments()).toBe(0);
    });

    it('unauthenticated push returns 401', async () => {
        const res = await app.fetch(
            new Request('http://localhost:4000/sync/push', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ deviceId: 'dev-x', ops: [] }),
            }),
        );
        expect(res.status).toBe(401);
    });

    it('stored snapshot uses server user.id, not the client-supplied userId', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const entityId = crypto.randomUUID();

        // Real clients tag the snapshot with their session userId; the server still strips and
        // re-injects from the session. We pass userId=session.user.id so the mismatch guard
        // (which rejects forged userIds) doesn't fire on the legitimate-but-tagged path.
        await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z', { userId }))]);

        const op = await db.collection<OperationInterface>('operations').findOne({ entityId });
        // The snapshot stored on the op should expose `user`, not `userId` — the server's strip+remap.
        expect(op?.snapshot).toMatchObject({ user: userId });
        expect(op?.snapshot).not.toHaveProperty('userId');
    });
});

// ─── POST /sync/push — clamped timestamps ───────────────────────────────────

describe('POST /sync/push — a batch that hits a unique index', () => {
    it('answers 400 and records it as a routine rejection, without the key value Mongo reports', async () => {
        const cookie = await loginAsAlice();
        const entityId = crypto.randomUUID();
        // What the driver throws for E11000: the message and `keyValue` quote the colliding value.
        const duplicateKey = Object.assign(new Error('E11000 duplicate key error dup key: { calendarEventId: "evt-private-123" }'), {
            code: 11000,
            keyPattern: { user: 1, calendarEventId: 1 },
            keyValue: { user: 'u', calendarEventId: 'evt-private-123' },
        });
        vi.spyOn(operationsDAO, 'insertMany').mockRejectedValueOnce(duplicateKey);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});

        const res = await push(cookie, 'dev-dup', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'duplicate_key' });
        expect(warn).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith('[sync-push] duplicate-key rejection answered 400', {
            deviceId: 'dev-dup',
            opCount: 1,
            keyFields: ['user', 'calendarEventId'],
        });
        expect(JSON.stringify(log.mock.calls)).not.toContain('evt-private-123');
    });
});

describe('POST /sync/push — a device whose clock runs fast', () => {
    const minutesAhead = (minutes: number) => dayjs().add(minutes, 'minute').toISOString();
    type Restamped = { entityType: string; entityId: string; pushedUpdatedTs: string; updatedTs: string };

    it('answers with the row and the updatedTs it stored when it clamped the pushed one', async () => {
        const cookie = await loginAsAlice();
        const entityId = crypto.randomUUID();
        const pushedUpdatedTs = minutesAhead(3);

        const res = await push(cookie, 'dev-fast', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, pushedUpdatedTs))]);

        const stored = await db.collection<ItemInterface>('items').findOne({ _id: entityId });
        if (!stored) throw new Error('expected the pushed item to be stored');
        expect(stored.updatedTs < pushedUpdatedTs).toBe(true);
        expect(await res.json()).toEqual({ ok: true, restamped: [{ entityType: 'item', entityId, pushedUpdatedTs, updatedTs: stored.updatedTs }] });
    });

    it('names no row when the pushed updatedTs was stored as sent', async () => {
        const cookie = await loginAsAlice();
        const entityId = crypto.randomUUID();

        const res = await push(cookie, 'dev-on-time', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);

        expect(await res.json()).toEqual({ ok: true, restamped: [] });
    });

    it('names no row for a clamped update that was not applied because its row is gone', async () => {
        const cookie = await loginAsAlice();
        const entityId = crypto.randomUUID();

        const res = await push(cookie, 'dev-fast', [makeClientOp('item', entityId, 'update', makeItemSnapshot(entityId, minutesAhead(3)))]);

        expect(res.status).toBe(200);
        expect(await db.collection<ItemInterface>('items').countDocuments({ _id: entityId })).toBe(0);
        expect(((await res.json()) as { restamped: Restamped[] }).restamped).toEqual([]);
    });

    it('names only the clamped rows of a batch', async () => {
        const cookie = await loginAsAlice();
        const [fastId, onTimeId] = [crypto.randomUUID(), crypto.randomUUID()];

        const res = await push(cookie, 'dev-fast', [
            makeClientOp('item', fastId, 'create', makeItemSnapshot(fastId, minutesAhead(2))),
            makeClientOp('item', onTimeId, 'create', makeItemSnapshot(onTimeId, '2024-01-01T00:00:00.000Z')),
        ]);

        expect(((await res.json()) as { restamped: Restamped[] }).restamped.map((row) => row.entityId)).toEqual([fastId]);
    });
});

// ─── GET /sync/pull ─────────────────────────────────────────────────────────

describe('GET /sync/pull', () => {
    it('basic pull: returns all ops pushed by another device, sorted by ts', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const entityId = crypto.randomUUID();
        await registerDevice('dev-2', userId);

        await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);

        const res = await pull(cookie, { since: dayjs(0).toISOString(), deviceId: 'dev-2' });

        expect(res.status).toBe(200);
        const { ops } = (await res.json()) as { ops: { entityId: string }[] };
        expect(ops).toHaveLength(1);
        expect(ops[0]!.entityId).toBe(entityId);
    });

    it('compound cursor: returns ops strictly after (since, sinceId)', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const id1 = crypto.randomUUID();
        const id2 = crypto.randomUUID();
        await registerDevice('dev-2', userId);

        await push(cookie, 'dev-1', [makeClientOp('item', id1, 'create', makeItemSnapshot(id1, '2024-01-01T00:00:00.000Z'))]);
        // Record the (ts, _id) of the first op to use as the compound cursor
        const firstOp = await db.collection<OperationInterface>('operations').findOne({ entityId: id1 });
        const t1 = firstOp!.ts;
        const opId1 = firstOp!._id;

        // Small delay ensures the second push gets a strictly later server ts
        await tick();
        await push(cookie, 'dev-1', [makeClientOp('item', id2, 'create', makeItemSnapshot(id2, '2024-01-02T00:00:00.000Z'))]);

        // Passing the first op's _id as sinceId excludes it (we already have it) and returns only op2.
        const res = await pull(cookie, { since: t1, sinceId: opId1, deviceId: 'dev-2' });
        const { ops } = (await res.json()) as { ops: { entityId: string }[] };

        expect(ops).toHaveLength(1);
        expect(ops[0]!.entityId).toBe(id2);
    });

    it('old-client compat: missing sinceId re-checks the whole boundary ms ($gte since)', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const id1 = crypto.randomUUID();
        const id2 = crypto.randomUUID();
        await registerDevice('dev-2', userId);

        await push(cookie, 'dev-1', [makeClientOp('item', id1, 'create', makeItemSnapshot(id1, '2024-01-01T00:00:00.000Z'))]);
        const firstOp = await db.collection<OperationInterface>('operations').findOne({ entityId: id1 });
        const t1 = firstOp!.ts;
        await tick();
        await push(cookie, 'dev-1', [makeClientOp('item', id2, 'create', makeItemSnapshot(id2, '2024-01-02T00:00:00.000Z'))]);

        // Old client sends only `since` (no `sinceId`). Server treats missing id as '' (lowest) →
        // the op AT exactly t1 is re-included. Re-delivery is safe; never a skip. This is the
        // behavior that protects pre-upgrade clients from the same-ms drop the fix targets.
        const res = await pull(cookie, { since: t1, deviceId: 'dev-2' });
        const { ops } = (await res.json()) as { ops: { entityId: string }[] };

        expect(ops).toHaveLength(2);
        expect(ops.map((o) => o.entityId)).toEqual([id1, id2]);
    });

    it('pull with deviceId updates deviceSyncState lastSyncedTs to ackedTs (composite per-user _id)', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        // Explicit-ack protocol: server records `ackedTs` (what the client has durably persisted),
        // not the response's `serverTs`. Client typically passes `ackedTs === since === IDB cursor`.
        const ackedTs = '2025-01-15T00:00:00.000Z';
        await registerDevice('dev-2', userId);
        // Assert the pull itself succeeded before inspecting its DB side-effect. The handler awaits
        // the deviceSyncState upsert before responding, so a 200 guarantees the row exists; without
        // this guard a transient 500 (e.g. a Mongo hiccup under CI load) surfaces downstream as a
        // cryptic `state === undefined` instead of the real HTTP failure.
        const res = await pull(cookie, { since: ackedTs, ackedTs, deviceId: 'dev-2' });
        expect(res.status).toBe(200);

        const state = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-2::${userId}` });
        expect(state?.lastSyncedTs).toBe(ackedTs);
        expect(state?.deviceId).toBe('dev-2');
        expect(state?.user).toBe(userId);
    });

    it('pull without deviceId does not create a deviceSyncState doc', async () => {
        const cookie = await loginAsAlice();

        // Guard the negative assertion: a 500 would also leave zero docs, falsely "passing".
        const res = await pull(cookie);
        expect(res.status).toBe(200);

        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments()).toBe(0);
    });

    it('per-user cursor: explicit since=T does not exclude another user’s op also at ts=T (strict-$gt regression)', async () => {
        // Drives the failure mode at the API level: even when a client explicitly passes since=T
        // (which is what doPull does after a stale shared cursor), per-user cursors mean user B's
        // pull is independent of user A's cursor. The bug was that a second user's pull at the
        // same timestamp boundary returned 0 ops because the cursor was already advanced.
        // Here we simulate by inserting two ops with the same artificial ts directly into the
        // operations collection — bypassing dayjs() differences in the push handler.
        const aliceCookie = await loginAsAlice();
        const aliceId = await getUserId(aliceCookie);
        vi.restoreAllMocks();
        const bobCookie = await loginAsBob();
        const bobId = await getUserId(bobCookie);

        const sharedTs = '2025-04-30T19:38:54.754Z';
        const aliceItemId = crypto.randomUUID();
        const bobItemId = crypto.randomUUID();
        await registerDevice('shared-dev', aliceId);
        await registerDevice('shared-dev', bobId);
        await db.collection<OperationInterface>('operations').insertMany([
            {
                _id: crypto.randomUUID(),
                user: aliceId,
                deviceId: 'shared-dev',
                ts: sharedTs,
                entityType: 'item',
                entityId: aliceItemId,
                opType: 'create',
                snapshot: { _id: aliceItemId, user: aliceId, status: 'inbox', title: 'A', createdTs: sharedTs, updatedTs: sharedTs },
            },
            {
                _id: crypto.randomUUID(),
                user: bobId,
                deviceId: 'shared-dev',
                ts: sharedTs,
                entityType: 'item',
                entityId: bobItemId,
                opType: 'create',
                snapshot: { _id: bobItemId, user: bobId, status: 'inbox', title: 'B', createdTs: sharedTs, updatedTs: sharedTs },
            },
        ]);

        // Alice pulls — gets her op, advances her own cursor to sharedTs.
        const aliceRes = await pull(aliceCookie, { deviceId: 'shared-dev' });
        const { ops: aliceOps } = (await aliceRes.json()) as { ops: { entityId: string }[] };
        expect(aliceOps.map((o) => o.entityId)).toEqual([aliceItemId]);

        // Bob pulls. Under the old shared-cursor model his pull would be { since: sharedTs },
        // strict-$gt would exclude his own op at sharedTs, and bobOps would be empty.
        // With per-user cursors his cursor is independent (still epoch), so he gets his op.
        const bobRes = await pull(bobCookie, { deviceId: 'shared-dev' });
        const { ops: bobOps } = (await bobRes.json()) as { ops: { entityId: string }[] };
        expect(bobOps.map((o) => o.entityId)).toEqual([bobItemId]);
    });

    it('per-user cursor: two users on the same device each track their own pull cursor (boundary-op regression)', async () => {
        // Repro of the cross-account-move bug: when two users share a device, a strict ts > since
        // filter combined with a single device-shared cursor lets one user's pull advance past
        // the other user's boundary op. Per-(device, user) cursors fix it.
        const aliceCookie = await loginAsAlice();
        const aliceId = await getUserId(aliceCookie);
        vi.restoreAllMocks();
        const bobCookie = await loginAsBob();
        const bobId = await getUserId(bobCookie);

        const aliceItemId = crypto.randomUUID();
        const bobItemId = crypto.randomUUID();
        await registerDevice('shared-dev', aliceId);
        await registerDevice('shared-dev', bobId);

        // Alice and Bob both push from the same deviceId. We capture the operations' actual ts
        // values rather than asserting they share one — the test is meaningful even if they differ.
        await push(aliceCookie, 'shared-dev', [makeClientOp('item', aliceItemId, 'create', makeItemSnapshot(aliceItemId, '2024-01-01T00:00:00.000Z'))]);
        await push(bobCookie, 'shared-dev', [makeClientOp('item', bobItemId, 'create', makeItemSnapshot(bobItemId, '2024-01-01T00:00:00.000Z'))]);

        // Alice pulls first — under per-user cursors, this should not affect Bob's pull cursor.
        const aliceRes = await pull(aliceCookie, { deviceId: 'shared-dev' });
        const { ops: aliceOps } = (await aliceRes.json()) as { ops: { entityId: string }[] };
        expect(aliceOps.map((o) => o.entityId)).toEqual([aliceItemId]);

        // Bob pulls from the same device — under the old shared cursor, Bob's cursor would already
        // be at Alice's serverTs and Bob would miss his own boundary op. Under per-user cursors, Bob
        // still gets his create op.
        const bobRes = await pull(bobCookie, { deviceId: 'shared-dev' });
        const { ops: bobOps } = (await bobRes.json()) as { ops: { entityId: string }[] };
        expect(bobOps.map((o) => o.entityId)).toEqual([bobItemId]);

        // Both per-(device, user) cursor rows exist independently.
        const aliceState = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `shared-dev::${aliceId}` });
        const bobState = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `shared-dev::${bobId}` });
        expect(aliceState).not.toBeNull();
        expect(bobState).not.toBeNull();
        expect(aliceState?.user).toBe(aliceId);
        expect(bobState?.user).toBe(bobId);
        expect(aliceState?.deviceId).toBe('shared-dev');
        expect(bobState?.deviceId).toBe('shared-dev');
    });

    it('user isolation: Bob pulls zero ops after Alice pushes', async () => {
        const aliceCookie = await loginAsAlice();
        vi.restoreAllMocks();
        const bobCookie = await loginAsBob();

        const entityId = crypto.randomUUID();
        await push(aliceCookie, 'dev-alice', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);

        const res = await pull(bobCookie, { since: dayjs(0).toISOString() });
        const { ops } = (await res.json()) as { ops: unknown[] };

        expect(ops).toHaveLength(0);
    });

    it('same-ms tie-group split across two pulls loses no op (compound cursor regression)', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-2', userId);

        // One push batch → applyAndPublishOperations stamps every op with one identical `ts`. This is
        // the exact shape that stranded the OOO item under the old `$gt ts` cursor.
        const ids = Array.from({ length: 15 }, () => crypto.randomUUID());
        await push(
            cookie,
            'dev-1',
            ids.map((id) => makeClientOp('item', id, 'create', makeItemSnapshot(id, '2024-01-01T00:00:00.000Z'))),
        );

        // The persisted ops, in the exact (ts, _id) order the server paginates by.
        const persisted = await db.collection<OperationInterface>('operations').find({}).sort({ ts: 1, _id: 1 }).toArray();
        expect(persisted).toHaveLength(15);

        // allocateOpIdentity reads the real wall clock per op (see opIdentity.ts), so under CI load
        // the batch can occasionally straddle a millisecond boundary instead of landing in one tie
        // group. Find any index where consecutive ops truly share a `ts` — that is the boundary this
        // test needs to exercise the regression, wherever it falls — rather than assuming index 6.
        const K = persisted.findIndex((op, i) => i > 0 && op.ts === persisted[i - 1]!.ts);
        if (K === -1) {
            // Never observed locally or in CI, but allocateOpIdentity's contract doesn't guarantee a
            // tie among 15 sequential real-clock reads — fail loudly rather than silently no-op so a
            // genuine regression in the allocator (e.g. losing the same-ms sequence) is still caught.
            throw new Error('expected at least one same-ts pair among 15 rapidly-allocated ops; opIdentity allocator may be broken');
        }
        const boundary = persisted[K - 1];
        const second = (await (await pull(cookie, { since: boundary!.ts, sinceId: boundary!._id, deviceId: 'dev-2' })).json()) as {
            ops: { entityId: string }[];
        };

        // The second pull returns exactly the survivors after the boundary — none skipped.
        const firstHalf = persisted.slice(0, K).map((op) => op.entityId);
        const survivors = persisted.slice(K).map((op) => op.entityId);
        expect(second.ops.map((o) => o.entityId)).toEqual(survivors);

        // Union over both pulls = all 15, no gaps, no dups.
        const union = new Set([...firstHalf, ...second.ops.map((o) => o.entityId)]);
        expect(union.size).toBe(15);
        expect(ids.every((id) => union.has(id))).toBe(true);
    });

    it('unauthenticated pull returns 401', async () => {
        const res = await app.fetch(new Request('http://localhost:4000/sync/pull'));
        expect(res.status).toBe(401);
    });
});

// ─── Fields that never leave the server ──────────────────────────────────────

describe('the notes anchor never reaches a device', () => {
    const ts = '2024-01-01T00:00:00.000Z';
    const laterTs = '2024-01-02T00:00:00.000Z';

    /** A previous server build rejects a pushed snapshot holding a field it does not know, so a device must never hold this one. */
    async function seedAnchoredRows(userId: string) {
        const item: ItemInterface = {
            _id: 'item-anchored',
            user: userId,
            status: 'inbox',
            title: 'Item',
            notes: 'n',
            notesEditedTs: ts,
            createdTs: ts,
            updatedTs: laterTs,
        };
        const routine: RoutineInterface = {
            _id: 'routine-anchored',
            user: userId,
            title: 'Routine',
            routineType: 'nextAction',
            rrule: 'FREQ=DAILY',
            template: { notes: 'n' },
            active: true,
            notesEditedTs: ts,
            createdTs: ts,
            updatedTs: laterTs,
        };
        await db.collection<ItemInterface>('items').insertOne(item);
        await db.collection<RoutineInterface>('routines').insertOne(routine);
        return { item, routine };
    }

    it('is left out of the bootstrap rows', async () => {
        const cookie = await loginAsAlice();
        const { item, routine } = await seedAnchoredRows(await getUserId(cookie));

        const res = await bootstrapAsSessionAccount(app, cookie);

        const { notesEditedTs: _itemAnchor, ...deviceItem } = item;
        const { notesEditedTs: _routineAnchor, ...deviceRoutine } = routine;
        const body = (await res.json()) as { items: ItemInterface[]; routines: RoutineInterface[] };
        expect(body.items).toEqual([deviceItem]);
        expect(body.routines).toEqual([deviceRoutine]);
    });

    it('is left out of pulled op snapshots, which are otherwise untouched', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const { item, routine } = await seedAnchoredRows(userId);
        await recordOperation(userId, { entityType: 'item', entityId: 'item-anchored', snapshot: item, opType: 'update', now: laterTs });
        await recordOperation(userId, { entityType: 'routine', entityId: 'routine-anchored', snapshot: routine, opType: 'update', now: laterTs });
        await recordOperation(userId, { entityType: 'item', entityId: 'item-gone', snapshot: null, opType: 'delete', now: laterTs });

        const res = await pull(cookie, { since: '1970-01-01T00:00:00.000Z' });

        const { notesEditedTs: _itemAnchor, ...deviceItem } = item;
        const { notesEditedTs: _routineAnchor, ...deviceRoutine } = routine;
        const { ops } = (await res.json()) as { ops: OperationInterface[] };
        expect(ops.map((op) => op.snapshot)).toEqual([deviceItem, deviceRoutine, null]);
    });

    // The apply leaves the pre-detach row on the op it logs (`detachedCalendar`), anchor included.
    it('is left out of the pre-detach row a logged op carries', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const { item } = await seedAnchoredRows(userId);
        const detaching = await recordOperation(userId, { entityType: 'item', entityId: 'item-anchored', snapshot: item, opType: 'update', now: laterTs });
        await operationsDAO.updateOne({ _id: detaching._id }, { $set: { detachedCalendar: item } });

        const res = await pull(cookie, { since: '1970-01-01T00:00:00.000Z' });

        const { notesEditedTs: _anchor, ...deviceItem } = item;
        const { ops } = (await res.json()) as { ops: OperationInterface[] };
        expect(ops.map((op) => op.detachedCalendar)).toEqual([deviceItem]);
    });
});

// ─── GET /sync/bootstrap ────────────────────────────────────────────────────

describe('GET /sync/bootstrap', () => {
    it('full hydration: returns all four entity arrays and serverTs', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const ts = '2024-01-01T00:00:00.000Z';

        await Promise.all([
            db
                .collection<ItemInterface>('items')
                .insertOne({ _id: crypto.randomUUID(), user: userId, status: 'inbox', title: 'Item', createdTs: ts, updatedTs: ts }),
            db.collection<RoutineInterface>('routines').insertOne({
                _id: crypto.randomUUID(),
                user: userId,
                title: 'Routine',
                routineType: 'nextAction',
                rrule: 'FREQ=DAILY',
                template: {},
                active: true,
                createdTs: ts,
                updatedTs: ts,
            }),
            db.collection<PersonInterface>('people').insertOne({ _id: crypto.randomUUID(), user: userId, name: 'Alice', createdTs: ts, updatedTs: ts }),
            db
                .collection<WorkContextInterface>('workContexts')
                .insertOne({ _id: crypto.randomUUID(), user: userId, name: 'At desk', createdTs: ts, updatedTs: ts }),
        ]);

        const res = await bootstrapAsSessionAccount(app, cookie);

        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: unknown[]; routines: unknown[]; people: unknown[]; workContexts: unknown[]; serverTs: string };
        expect(body.items).toHaveLength(1);
        expect(body.routines).toHaveLength(1);
        expect(body.people).toHaveLength(1);
        expect(body.workContexts).toHaveLength(1);
        expect(body.serverTs).toBeTruthy();
    });

    it('user isolation: Alice bootstrap returns only her entities', async () => {
        const aliceCookie = await loginAsAlice();
        const aliceId = await getUserId(aliceCookie);
        vi.restoreAllMocks();
        const bobCookie = await loginAsBob();
        const bobId = await getUserId(bobCookie);

        const ts = '2024-01-01T00:00:00.000Z';
        await db
            .collection<ItemInterface>('items')
            .insertOne({ _id: crypto.randomUUID(), user: aliceId, status: 'inbox', title: "Alice's item", createdTs: ts, updatedTs: ts });
        await db
            .collection<ItemInterface>('items')
            .insertOne({ _id: crypto.randomUUID(), user: bobId, status: 'inbox', title: "Bob's item", createdTs: ts, updatedTs: ts });

        const res = await bootstrapAsSessionAccount(app, aliceCookie);
        const { items } = (await res.json()) as { items: { title: string }[] };

        expect(items).toHaveLength(1);
        expect(items[0]!.title).toBe("Alice's item");
    });

    it('new user with no data: bootstrap returns empty arrays and serverTs', async () => {
        const cookie = await loginAsAlice();

        const res = await bootstrapAsSessionAccount(app, cookie);

        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: unknown[]; routines: unknown[]; people: unknown[]; workContexts: unknown[]; serverTs: string };
        expect(body.items).toHaveLength(0);
        expect(body.routines).toHaveLength(0);
        expect(body.people).toHaveLength(0);
        expect(body.workContexts).toHaveLength(0);
        expect(body.serverTs).toBeTruthy();
    });

    it('unauthenticated bootstrap returns 401', async () => {
        const res = await app.fetch(new Request('http://localhost:4000/sync/bootstrap'));
        expect(res.status).toBe(401);
    });

    it('registers the device in deviceSyncState when ?deviceId= is present', async () => {
        // Bootstrap delivers a full snapshot ≤ serverTs, so writing lastSyncedTs := serverTs is
        // honest — the client provably has everything by the time fetchBootstrap resolves. We need
        // the row to exist immediately so a sibling device's pull cannot drop the purge floor
        // through the missing row before this device's first incremental pull runs.
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        const res = await bootstrapAsSessionAccount(app, cookie, 'deviceId=dev-boot');
        const { serverTs } = (await res.json()) as { serverTs: string };

        const state = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-boot::${userId}` });
        expect(state?.lastSyncedTs).toBe(serverTs);
        expect(state?.deviceId).toBe('dev-boot');
        expect(state?.user).toBe(userId);
        // Fresh rows are stamped with a live lastSeenTs (not epoch) so they aren't born half-stale
        // relative to the STALE_DEVICE_DAYS reaper. serverTs is the held-back cursor boundary, so
        // lastSeenTs sits at-or-after it — assert freshness, not equality.
        expect(String(state?.lastSeenTs) >= serverTs).toBe(true);
        expect(dayjs().diff(dayjs(String(state?.lastSeenTs)), 'second')).toBeLessThan(30);
    });

    it('stores a trimmed, length-capped autoLabel when ?deviceLabel= is present', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        const longLabel = `  Chrome on macOS${'x'.repeat(100)}`;
        await bootstrapAsSessionAccount(app, cookie, `deviceId=dev-boot&deviceLabel=${encodeURIComponent(longLabel)}`);

        const state = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-boot::${userId}` });
        expect(state?.autoLabel).toBe(longLabel.trim().slice(0, 80));
    });

    it('a bootstrap without deviceLabel keeps the previously stored autoLabel', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        await bootstrapAsSessionAccount(app, cookie, 'deviceId=dev-boot&deviceLabel=Firefox%20on%20Linux');
        await bootstrapAsSessionAccount(app, cookie, 'deviceId=dev-boot');

        const state = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-boot::${userId}` });
        expect(state?.autoLabel).toBe('Firefox on Linux');
    });

    it('holds the bootstrap cursor back so a recent op is re-delivered on the first pull, never skipped', async () => {
        // Regression for the bootstrap-vs-concurrent-write race: an op whose insert commits around
        // the snapshot read used to land behind the wall-clock (serverTs, MAX_OP_ID) cursor and was
        // never delivered. The cursor now starts at the held-back boundary (serverTs − holdback, ''),
        // so the first incremental pull re-checks the window — re-delivery is idempotent, a skip is
        // silent data loss.
        setHoldbackSeconds('5');
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        // An op recorded moments before the bootstrap — inside the holdback window.
        const entityId = crypto.randomUUID();
        await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);

        const res = await bootstrapAsSessionAccount(app, cookie, 'deviceId=dev-boot');
        const { serverTs, serverId } = (await res.json()) as { serverTs: string; serverId: string };
        expect(serverId).toBe('');
        expect(MAX_OP_ID > serverId).toBe(true); // legacy sentinel rows must still sort above the new boundary ids

        // The floor written for the device matches the advertised boundary exactly.
        const state = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-boot::${userId}` });
        expect(state?.lastSyncedTs).toBe(serverTs);
        expect(state?.lastSyncedId).toBe('');

        // First incremental pull from the bootstrap cursor re-delivers the recent op (the snapshot
        // already contains its entity — applying it again is a no-op for the client).
        const pullBody = (await (await pull(cookie, { since: serverTs, sinceId: serverId, deviceId: 'dev-boot' })).json()) as {
            ops: { entityId: string }[];
        };
        expect(pullBody.ops.map((op) => op.entityId)).toContain(entityId);
    });

    it('does NOT register a device when ?deviceId= is absent (back-compat for old clients)', async () => {
        const cookie = await loginAsAlice();
        const res = await bootstrapAsSessionAccount(app, cookie);
        expect(res.status).toBe(200);
        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments()).toBe(0);
    });

    it('round-trips routine.startDate through push + bootstrap', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const routineId = crypto.randomUUID();
        const ts = dayjs().toISOString();
        const snapshot = {
            _id: routineId,
            userId,
            title: 'Daily',
            routineType: 'nextAction',
            rrule: 'FREQ=DAILY',
            template: {},
            active: true,
            createdTs: ts,
            updatedTs: ts,
            startDate: '2026-06-15',
        };
        const res = await push(cookie, 'device-1', [makeClientOp('routine', routineId, 'create', snapshot)]);
        expect(res.status).toBe(200);

        const bootstrap = await bootstrapAsSessionAccount(app, cookie);
        const body = (await bootstrap.json()) as { routines: Array<{ startDate?: string }> };
        expect(body.routines[0]!.startDate).toBe('2026-06-15');
    });
});

// ─── Purge logic ─────────────────────────────────────────────────────────────

describe('Purge logic', () => {
    it('lost-response retry: ops are NOT purged before the client acknowledges them (explicit-ack)', async () => {
        // Reproduces the LinkedIn inbox bug: pre-fix, /sync/pull recorded lastSyncedTs := serverTs
        // before returning. If the response was lost or partially applied, the server thought the
        // device had acked ops it never persisted, and purge deleted them from the log. The next
        // pull returned zero rows and the item was invisible forever.
        // Under explicit-ack the server records lastSyncedTs := ackedTs. As long as the client's
        // IDB cursor hasn't advanced, ackedTs stays at the prior value and the op survives.
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const entityId = crypto.randomUUID();
        await registerDevice('dev-1', userId);
        await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, dayjs().toISOString()))]);
        await tick();

        // First pull: client sends since=epoch AND ackedTs=epoch. Server records lastSyncedTs=epoch.
        const first = await pull(cookie, { since: dayjs(0).toISOString(), ackedTs: dayjs(0).toISOString(), deviceId: 'dev-1' });
        const firstBody = (await first.json()) as { ops: unknown[] };
        expect(firstBody.ops).toHaveLength(1);
        const recorded = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-1::${userId}` });
        expect(recorded?.lastSyncedTs).toBe(dayjs(0).toISOString());

        // Simulate lost response: client retries with the SAME since AND ackedTs (its IDB cursor
        // never advanced). The op is still in the log because the recorded floor is still epoch:
        // purgeOldOperations computes min(lastSyncedTs) = epoch and deleteOlderThan only removes
        // ops with ts <= epoch — the op's ts is dayjs() (well past epoch), so no purge timing
        // can affect this assertion. Pre-fix the floor would have advanced to the op's ts and the
        // retry would return zero rows.
        const retry = await pull(cookie, { since: dayjs(0).toISOString(), ackedTs: dayjs(0).toISOString(), deviceId: 'dev-1' });
        const retryBody = (await retry.json()) as { ops: unknown[] };
        expect(retryBody.ops).toHaveLength(1);
    });

    it('old client without ackedTs falls back to recording `since`, never `serverTs`', async () => {
        // Backwards-compat path: a client that pre-dates the ackedTs rollout. Server must fall
        // back to writing lastSyncedTs := since — strictly safer than the pre-fix `serverTs` write
        // (which was the bug). On server-only rollout, old clients are immediately protected.
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const entityId = crypto.randomUUID();
        await registerDevice('dev-1', userId);
        await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, dayjs().toISOString()))]);
        await tick();

        // Old client: only `since`, no `ackedTs`.
        const res = await pull(cookie, { since: dayjs(0).toISOString(), deviceId: 'dev-1' });
        const body = (await res.json()) as { ops: unknown[] };
        expect(body.ops).toHaveLength(1);

        const recorded = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-1::${userId}` });
        expect(recorded?.lastSyncedTs).toBe(dayjs(0).toISOString());
    });

    it('happy path: ops older than min(lastSyncedTs) across all devices are deleted after two-pull ack', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const entityId = crypto.randomUUID();
        // Both pulling devices must be registered — push no longer creates device rows.
        await registerDevice('dev-1', userId);
        await registerDevice('dev-2', userId);

        // dev-1 pushes an op — server records it with ts = T
        await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);
        await tick();

        // Under explicit-ack each device needs two pulls to advance its purge floor past an op:
        //   1) First pull returns the op; server records lastSyncedTs := ackedTs (still epoch).
        //   2) Second pull sends ackedTs = first.serverTs; server advances lastSyncedTs to op.ts.
        const dev1First = (await (await pull(cookie, { since: dayjs(0).toISOString(), ackedTs: dayjs(0).toISOString(), deviceId: 'dev-1' })).json()) as {
            serverTs: string;
            serverId: string;
        };
        await tick();
        // Ack BOTH cursor components: without ackedId the floor's id stays '' and the boundary-ms
        // clause (_id <= '') matches no op, so the op would never purge.
        await pull(cookie, {
            since: dev1First.serverTs,
            sinceId: dev1First.serverId,
            ackedTs: dev1First.serverTs,
            ackedId: dev1First.serverId,
            deviceId: 'dev-1',
        });
        await tick();

        const dev2First = (await (await pull(cookie, { since: dayjs(0).toISOString(), ackedTs: dayjs(0).toISOString(), deviceId: 'dev-2' })).json()) as {
            serverTs: string;
            serverId: string;
        };
        await tick();
        await pull(cookie, {
            since: dev2First.serverTs,
            sinceId: dev2First.serverId,
            ackedTs: dev2First.serverTs,
            ackedId: dev2First.serverId,
            deviceId: 'dev-2',
        });

        // Purge is fire-and-forget — poll until it converges instead of guessing a fixed delay.
        await waitUntil(async () => (await db.collection<OperationInterface>('operations').countDocuments()) === 0);
        expect(await db.collection<OperationInterface>('operations').countDocuments()).toBe(0);
    });

    it('single device: push then two pulls deletes all older ops (ackedTs advances floor)', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const entityId = crypto.randomUUID();
        await registerDevice('dev-1', userId);

        await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);
        await tick();
        // First pull receives the op but records ackedTs=epoch (client hasn't committed yet).
        const first = (await (await pull(cookie, { since: dayjs(0).toISOString(), ackedTs: dayjs(0).toISOString(), deviceId: 'dev-1' })).json()) as {
            serverTs: string;
            serverId: string;
        };
        // Second pull acknowledges the previous response (both components) — server advances the floor.
        await pull(cookie, { since: first.serverTs, sinceId: first.serverId, ackedTs: first.serverTs, ackedId: first.serverId, deviceId: 'dev-1' });

        await waitUntil(async () => (await db.collection<OperationInterface>('operations').countDocuments()) === 0);
        expect(await db.collection<OperationInterface>('operations').countDocuments()).toBe(0);
    });

    it('boundary safety: same-ms ops past the acked _id are NOT purged prematurely', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-1', userId);

        // One batch of 3 ops sharing a single millisecond ts.
        const ids = Array.from({ length: 3 }, () => crypto.randomUUID());
        await push(
            cookie,
            'dev-1',
            ids.map((id) => makeClientOp('item', id, 'create', makeItemSnapshot(id, '2024-01-01T00:00:00.000Z'))),
        );
        const persisted = await db.collection<OperationInterface>('operations').find({}).sort({ ts: 1, _id: 1 }).toArray();
        expect(persisted).toHaveLength(3);
        const [op1, , op3] = persisted;

        // Device acks only through op1 (the first of the tie-group). The floor is (T, op1._id).
        // deleteOlderThan must delete only op1 (_id <= op1._id at ts T), leaving op2/op3 — the dual
        // of the pull bug: a naive `ts <= T` purge would wipe the unacked survivors.
        await pull(cookie, { ackedTs: op1!.ts, ackedId: op1!._id, deviceId: 'dev-1' });
        await waitUntil(async () => (await db.collection<OperationInterface>('operations').countDocuments()) === 2);
        expect(await db.collection<OperationInterface>('operations').countDocuments()).toBe(2);
        expect(await db.collection<OperationInterface>('operations').countDocuments({ _id: op1!._id })).toBe(0);

        // Once the device acks through op3, the rest of the ms purges.
        await pull(cookie, { ackedTs: op3!.ts, ackedId: op3!._id, deviceId: 'dev-1' });
        await waitUntil(async () => (await db.collection<OperationInterface>('operations').countDocuments()) === 0);
        expect(await db.collection<OperationInterface>('operations').countDocuments()).toBe(0);
    });

    it('compound-min floor: two devices at the same ts, different _id → floor is the lower _id', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        // 3 ops in one batch → one shared ms; devices ack to different positions within it. Only
        // dev-A and dev-B are registered (push never creates rows), so the floor comparison is
        // exactly between the two acking devices.
        await registerDevice('dev-A', userId);
        await registerDevice('dev-B', userId);
        const ids = Array.from({ length: 3 }, () => crypto.randomUUID());
        await push(
            cookie,
            'dev-A',
            ids.map((id) => makeClientOp('item', id, 'create', makeItemSnapshot(id, '2024-01-01T00:00:00.000Z'))),
        );
        const persisted = await db.collection<OperationInterface>('operations').find({}).sort({ ts: 1, _id: 1 }).toArray();
        const [op1, , op3] = persisted;
        const T = op1!.ts;

        // dev-A acks through op1 (lower _id), dev-B acks through op3 (higher _id). The compound-min
        // floor must be (T, op1._id) — the LOWER pair — not independent mins that would fabricate a
        // floor no device reached. So only op1 may purge; op2/op3 survive (dev-A hasn't received them).
        await pull(cookie, { ackedTs: T, ackedId: op1!._id, deviceId: 'dev-A' });
        await pull(cookie, { ackedTs: T, ackedId: op3!._id, deviceId: 'dev-B' });

        await waitUntil(async () => (await db.collection<OperationInterface>('operations').countDocuments()) === 2);
        expect(await db.collection<OperationInterface>('operations').countDocuments()).toBe(2);
        expect(await db.collection<OperationInterface>('operations').countDocuments({ _id: op1!._id })).toBe(0);
    });

    it('legacy device row without lastSyncedId blocks purge of its boundary ms (conservative)', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        // Only dev-active is registered as a non-legacy cursor (push never creates rows), so the
        // fully-acked cursor we write below is the only thing competing with the legacy row.
        await registerDevice('dev-active', userId);
        const ids = Array.from({ length: 2 }, () => crypto.randomUUID());
        await push(
            cookie,
            'dev-active',
            ids.map((id) => makeClientOp('item', id, 'create', makeItemSnapshot(id, '2024-01-01T00:00:00.000Z'))),
        );
        const persisted = await db.collection<OperationInterface>('operations').find({}).sort({ ts: 1, _id: 1 }).toArray();
        const [op1, op2] = persisted;
        const T = op1!.ts;

        // A legacy (pre-fix) row: lastSyncedTs set to the boundary ms, but no lastSyncedId field.
        // Read as '' (lowest id) → floor (T, '') → boundary clause `_id <= ''` matches nothing.
        await db
            .collection<LegacyDeviceSyncStateRow>('deviceSyncState')
            .insertOne({ _id: `dev-legacy::${userId}`, deviceId: 'dev-legacy', user: userId, lastSeenTs: T, lastSyncedTs: T });

        // The active device fully acks past the whole batch — were it the only device, both ops would
        // purge. The legacy row is what holds them: floor = min((T, ''), (T, op2._id)) = (T, ''), whose
        // boundary clause deletes nothing at T. Confirms the `?? ''` legacy path is strictly conservative.
        await pull(cookie, { ackedTs: T, ackedId: op2!._id, deviceId: 'dev-active' });
        await waitUntil(async () => (await db.collection<OperationInterface>('operations').countDocuments()) < 2, 300);
        expect(await db.collection<OperationInterface>('operations').countDocuments()).toBe(2);
    });

    it('pull response is returned before purge completes (purge is non-blocking)', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const entityId = crypto.randomUUID();
        await registerDevice('dev-1', userId);

        await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);
        await tick();

        // The pull response must contain { ops, serverTs } regardless of purge timing
        const res = await pull(cookie, { deviceId: 'dev-1' });
        const body = (await res.json()) as { ops: unknown[]; serverTs: string };

        // Response is correct before we even check whether purge ran
        expect(body.serverTs).toBeTruthy();
        expect(Array.isArray(body.ops)).toBe(true);
    });
});

// ─── Stale device cleanup ──────────────────────────────────────────────────

describe('Stale device cleanup', () => {
    it('devices inactive past STALE_DEVICE_DAYS are pruned from deviceSyncState and pushSubscriptions on pull', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const staleTs = dayjs()
            .subtract(STALE_DEVICE_DAYS + 1, 'day')
            .toISOString();

        // Per-(device, user) row for the stale device. The push subscription is still keyed by
        // raw deviceId (subscriptions are device-scoped, not user-scoped).
        await db
            .collection<LegacyDeviceSyncStateRow>('deviceSyncState')
            .insertOne({ _id: `dev-stale::${userId}`, deviceId: 'dev-stale', user: userId, lastSeenTs: staleTs, lastSyncedTs: staleTs });
        await db
            .collection<PushSubscriptionRecord>('pushSubscriptions')
            .insertOne({ _id: 'dev-stale', user: userId, endpoint: 'https://push.example.com/stale', keys: { p256dh: 'k1', auth: 'k2' }, updatedTs: staleTs });
        // deviceUsers join row rides along with the reap so push fan-out stops targeting the pair.
        await db
            .collection<DeviceUserInterface>('deviceUsers')
            .insertOne({ _id: `dev-stale:${userId}`, deviceId: 'dev-stale', userId, createdTs: staleTs, lastSeenTs: staleTs });
        await registerDevice('dev-active', userId);

        // Active device pushes and pulls — pull triggers purge
        const entityId = crypto.randomUUID();
        await push(cookie, 'dev-active', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);
        await tick();
        await pull(cookie, { deviceId: 'dev-active' });

        // The reap deletes the sync row, then the device-user join row, then the push subscription, one
        // after another in a fire-and-forget purge — wait for the last of them, not just the first.
        const countStaleRows = async () =>
            (await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments({ deviceId: 'dev-stale' })) +
            (await db.collection<PushSubscriptionRecord>('pushSubscriptions').countDocuments({ _id: 'dev-stale' })) +
            (await db.collection<DeviceUserInterface>('deviceUsers').countDocuments({ deviceId: 'dev-stale' }));
        await waitUntil(async () => (await countStaleRows()) === 0);
        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments({ deviceId: 'dev-stale' })).toBe(0);
        expect(await db.collection<PushSubscriptionRecord>('pushSubscriptions').countDocuments({ _id: 'dev-stale' })).toBe(0);
        expect(await db.collection<DeviceUserInterface>('deviceUsers').countDocuments({ deviceId: 'dev-stale' })).toBe(0);
        // Active device still exists
        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments({ deviceId: 'dev-active' })).toBe(1);
    });

    it('devices active within STALE_DEVICE_DAYS are not pruned', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const recentTs = dayjs()
            .subtract(STALE_DEVICE_DAYS - 1, 'day')
            .toISOString();

        await db
            .collection<LegacyDeviceSyncStateRow>('deviceSyncState')
            .insertOne({ _id: `dev-recent::${userId}`, deviceId: 'dev-recent', user: userId, lastSeenTs: recentTs, lastSyncedTs: recentTs });
        await registerDevice('dev-active', userId);

        const entityId = crypto.randomUUID();
        await push(cookie, 'dev-active', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);
        await tick();
        await pull(cookie, { deviceId: 'dev-active' });
        await tick();

        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments({ deviceId: 'dev-recent' })).toBe(1);
    });

    it('stale device removal unblocks operation purging', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const staleTs = dayjs()
            .subtract(STALE_DEVICE_DAYS + 1, 'day')
            .toISOString();

        // Abandoned device with epoch lastSyncedTs blocks purge
        await db
            .collection<LegacyDeviceSyncStateRow>('deviceSyncState')
            .insertOne({ _id: `dev-abandoned::${userId}`, deviceId: 'dev-abandoned', user: userId, lastSeenTs: staleTs, lastSyncedTs: dayjs(0).toISOString() });
        await registerDevice('dev-active', userId);

        const entityId = crypto.randomUUID();
        await push(cookie, 'dev-active', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);
        await tick();
        // Two-pull ack pattern (explicit-ack protocol): first pull receives the op, second pull
        // confirms it so the device's lastSyncedTs advances past op.ts and the purge can fire.
        const first = (await (await pull(cookie, { since: dayjs(0).toISOString(), ackedTs: dayjs(0).toISOString(), deviceId: 'dev-active' })).json()) as {
            serverTs: string;
            serverId: string;
        };
        await pull(cookie, { since: first.serverTs, sinceId: first.serverId, ackedTs: first.serverTs, ackedId: first.serverId, deviceId: 'dev-active' });

        // Purge runs in two phases: first the abandoned device row is removed, then the now-
        // unblocked operations purge fires. Wait for the second phase since it's the slower one.
        await waitUntil(async () => (await db.collection<OperationInterface>('operations').countDocuments()) === 0);
        // Abandoned (device, user) row pruned, so ops can be purged
        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments({ deviceId: 'dev-abandoned' })).toBe(0);
        expect(await db.collection<OperationInterface>('operations').countDocuments()).toBe(0);
    });

    it('device with stale lastSeenTs but recent lastSyncedTs is not pruned', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const staleTs = dayjs()
            .subtract(STALE_DEVICE_DAYS + 1, 'day')
            .toISOString();
        const recentTs = dayjs().subtract(1, 'day').toISOString();

        // A row written before /sync/pull refreshed lastSeenTs (or seeded by a migration) — the reaper
        // must still need BOTH fields stale
        await db
            .collection<LegacyDeviceSyncStateRow>('deviceSyncState')
            .insertOne({ _id: `dev-pull-only::${userId}`, deviceId: 'dev-pull-only', user: userId, lastSeenTs: staleTs, lastSyncedTs: recentTs });
        await registerDevice('dev-active', userId);

        const entityId = crypto.randomUUID();
        await push(cookie, 'dev-active', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);
        await tick();
        await pull(cookie, { deviceId: 'dev-active' });
        await tick();

        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments({ deviceId: 'dev-pull-only' })).toBe(1);
    });

    it('multi-user device: prunes only the stale (device, user) row and keeps the push subscription alive', async () => {
        // dev-multi has two logged-in users; alice's row is stale, bob's is active. The stale row
        // should be pruned, but the device's push subscription (keyed by raw deviceId) must stay
        // because bob still uses it. The DAO returns deviceIds whose *every* row was wiped, so
        // dev-multi is not returned and the subscription survives.
        const aliceCookie = await loginAsAlice();
        const aliceId = await getUserId(aliceCookie);
        vi.restoreAllMocks();
        const bobCookie = await loginAsBob();
        const bobId = await getUserId(bobCookie);

        const staleTs = dayjs()
            .subtract(STALE_DEVICE_DAYS + 1, 'day')
            .toISOString();
        const recentTs = dayjs().subtract(1, 'day').toISOString();

        await db
            .collection<LegacyDeviceSyncStateRow>('deviceSyncState')
            .insertOne({ _id: `dev-multi::${aliceId}`, deviceId: 'dev-multi', user: aliceId, lastSeenTs: staleTs, lastSyncedTs: staleTs });
        await db
            .collection<LegacyDeviceSyncStateRow>('deviceSyncState')
            .insertOne({ _id: `dev-multi::${bobId}`, deviceId: 'dev-multi', user: bobId, lastSeenTs: recentTs, lastSyncedTs: recentTs });
        await db.collection<PushSubscriptionRecord>('pushSubscriptions').insertOne({
            _id: 'dev-multi',
            user: aliceId,
            endpoint: 'https://push.example.com/multi',
            keys: { p256dh: 'k1', auth: 'k2' },
            updatedTs: recentTs,
        });

        // Alice's pull triggers her purge — only her stale row should go.
        await registerDevice('dev-alice-active', aliceId);
        const entityId = crypto.randomUUID();
        await push(aliceCookie, 'dev-alice-active', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);
        await tick();
        await pull(aliceCookie, { deviceId: 'dev-alice-active' });

        await waitUntil(async () => (await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments({ _id: `dev-multi::${aliceId}` })) === 0);
        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments({ _id: `dev-multi::${aliceId}` })).toBe(0);
        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments({ _id: `dev-multi::${bobId}` })).toBe(1);
        // bob still uses dev-multi → push subscription survives
        expect(await db.collection<PushSubscriptionRecord>('pushSubscriptions').countDocuments({ _id: 'dev-multi' })).toBe(1);
    });
});

// ─── Reaped-device bootstrap guard ──────────────────────────────────────────

describe('Reaped-device bootstrap guard', () => {
    it('pull with a deviceId that has no row returns 409 { bootstrapRequired: true }', async () => {
        const cookie = await loginAsAlice();

        const res = await pull(cookie, { since: dayjs(0).toISOString(), deviceId: 'dev-reaped' });

        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ bootstrapRequired: true });
    });

    it('the 409 short-circuits before any write — no deviceSyncState row is created', async () => {
        const cookie = await loginAsAlice();

        const res = await pull(cookie, { since: dayjs(0).toISOString(), ackedTs: dayjs(0).toISOString(), deviceId: 'dev-reaped' });

        expect(res.status).toBe(409);
        // Re-registering the row on this path would pin the stale cursor back into the purge
        // floor — the exact silent-data-loss bug the guard exists to prevent.
        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments()).toBe(0);
    });

    it('regression (rejected Attempt-A design): a registered device whose full history was purged pulls 200 + newer ops', async () => {
        // The rejected design 409'd when the pull cursor sorted below the user's oldest surviving
        // op. That misfires for every healthy fully-purged device: the device acks through T,
        // purge deletes everything ≤ T, a new op lands at T2 > T → the next pull from T sees
        // oldest-op > cursor and would falsely 409. The row-missing trigger must return 200 here.
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        const id1 = crypto.randomUUID();
        await push(cookie, 'dev-src', [makeClientOp('item', id1, 'create', makeItemSnapshot(id1, '2024-01-01T00:00:00.000Z'))]);
        const ackedOp = await db.collection<OperationInterface>('operations').findOne({ entityId: id1 });
        if (!ackedOp) throw new Error('expected the pushed op to be recorded');
        // dev-A registered exactly at the op's compound position — it has acked all history.
        await registerDevice('dev-A', userId, { lastSyncedTs: ackedOp.ts, lastSyncedId: ackedOp._id });
        // Purge everything at-or-below dev-A's cursor (what purgeOldOperations would have done).
        await db.collection('operations').deleteMany({});

        await tick();
        const id2 = crypto.randomUUID();
        await push(cookie, 'dev-src', [makeClientOp('item', id2, 'create', makeItemSnapshot(id2, '2024-01-02T00:00:00.000Z'))]);

        const res = await pull(cookie, { since: ackedOp.ts, sinceId: ackedOp._id, deviceId: 'dev-A' });
        expect(res.status).toBe(200);
        const { ops } = (await res.json()) as { ops: { entityId: string }[] };
        expect(ops.map((o) => o.entityId)).toEqual([id2]);
    });

    it('end-to-end reap: stale row swept by an active pull → stale device 409s on its next pull', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const staleTs = dayjs()
            .subtract(STALE_DEVICE_DAYS + 1, 'day')
            .toISOString();
        await registerDevice('dev-dormant', userId, { lastSyncedTs: staleTs, lastSeenTs: staleTs });
        await registerDevice('dev-active', userId);

        // The active device's pull fires the (fire-and-forget) stale-device reaper.
        const activeRes = await pull(cookie, { deviceId: 'dev-active' });
        expect(activeRes.status).toBe(200);
        await waitUntil(async () => (await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments({ deviceId: 'dev-dormant' })) === 0);
        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments({ deviceId: 'dev-dormant' })).toBe(0);

        // The reaped device comes back online and pulls from its stale cursor → forced bootstrap.
        const res = await pull(cookie, { since: staleTs, deviceId: 'dev-dormant' });
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ bootstrapRequired: true });
    });

    it('push from an unregistered device applies ops but creates no deviceSyncState row', async () => {
        const cookie = await loginAsAlice();
        const entityId = crypto.randomUUID();

        const res = await push(cookie, 'dev-unregistered', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);

        expect(res.status).toBe(200);
        // Offline work is never dropped: flushed ops land in entities + op log regardless.
        expect(await db.collection<ItemInterface>('items').countDocuments({ _id: entityId })).toBe(1);
        expect(await db.collection<OperationInterface>('operations').countDocuments({ entityId })).toBe(1);
        // But the row is NOT resurrected — that would mask the row-missing 409 on the following
        // pull and re-pin the purge floor at an epoch cursor (indefinitely, via the SW flush).
        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments()).toBe(0);
    });

    it('push with an existing row refreshes lastSeenTs and leaves lastSyncedTs untouched', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const cursorTs = '2025-01-01T00:00:00.000Z';
        const oldSeenTs = dayjs().subtract(3, 'day').toISOString();
        await registerDevice('dev-1', userId, { lastSyncedTs: cursorTs, lastSeenTs: oldSeenTs });

        const entityId = crypto.randomUUID();
        await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);

        const row = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-1::${userId}` });
        expect(row?.lastSyncedTs).toBe(cursorTs);
        expect(dayjs(row?.lastSeenTs).isAfter(oldSeenTs)).toBe(true);
    });

    it('pull with an existing row refreshes lastSeenTs — a read-only device is still seen', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const oldSeenTs = dayjs().subtract(18, 'day').toISOString();
        await registerDevice('dev-reader', userId, { lastSeenTs: oldSeenTs });

        const res = await pull(cookie, { deviceId: 'dev-reader' });

        expect(res.status).toBe(200);
        const row = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-reader::${userId}` });
        if (!row) throw new Error('expected dev-reader row');
        expect(dayjs().diff(dayjs(row.lastSeenTs), 'second')).toBeLessThan(30);
    });

    it('device-status: registered:false before bootstrap, true after', async () => {
        const cookie = await loginAsAlice();

        const before = await authenticatedRequest(app, { method: 'GET', path: '/sync/device-status?deviceId=dev-probe', sessionCookie: cookie });
        expect(before.status).toBe(200);
        expect(await before.json()).toEqual({ registered: false });

        await bootstrapAsSessionAccount(app, cookie, 'deviceId=dev-probe');

        const after = await authenticatedRequest(app, { method: 'GET', path: '/sync/device-status?deviceId=dev-probe', sessionCookie: cookie });
        expect(await after.json()).toEqual({ registered: true });
    });

    it('device-status without deviceId returns 400', async () => {
        const cookie = await loginAsAlice();
        const res = await authenticatedRequest(app, { method: 'GET', path: '/sync/device-status', sessionCookie: cookie });
        expect(res.status).toBe(400);
    });

    it('unauthenticated device-status returns 401', async () => {
        const res = await app.fetch(new Request('http://localhost:4000/sync/device-status?deviceId=dev-x'));
        expect(res.status).toBe(401);
    });

    it('bootstrap stamps a fresh (non-epoch) lastSeenTs so new rows are not born half-stale', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        const res = await bootstrapAsSessionAccount(app, cookie, 'deviceId=dev-fresh');
        const { serverTs } = (await res.json()) as { serverTs: string };

        const row = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-fresh::${userId}` });
        // serverTs is the held-back cursor boundary; lastSeenTs is the live clock at-or-after it.
        expect(String(row?.lastSeenTs) >= serverTs).toBe(true);
        expect(dayjs().diff(dayjs(String(row?.lastSeenTs)), 'second')).toBeLessThan(30);
        expect(row?.lastSeenTs).not.toBe(dayjs(0).toISOString());
    });
});

// ─── Multi-device round-trip ─────────────────────────────────────────────────

describe('Multi-device round-trip', () => {
    it('two devices of the same user can exchange operations', async () => {
        // Device-1 and device-2 both log in as the same user (Alice)
        const dev1Cookie = await loginAsAlice();
        vi.restoreAllMocks();
        // Second login reuses the same Better Auth user (same email), returning a new session
        const dev2Cookie = await loginAsAlice();
        const userId = await getUserId(dev1Cookie);
        await registerDevice('dev-1', userId);
        await registerDevice('dev-2', userId);

        const itemId = crypto.randomUUID();
        const ts = '2024-01-01T00:00:00.000Z';

        // Device-1 creates an item
        const pushRes = await push(dev1Cookie, 'dev-1', [makeClientOp('item', itemId, 'create', makeItemSnapshot(itemId, ts))]);
        expect(pushRes.status).toBe(200);
        await tick();

        // Device-2 pulls — should receive the create op
        const pullRes1 = await pull(dev2Cookie, { since: dayjs(0).toISOString(), ackedTs: dayjs(0).toISOString(), deviceId: 'dev-2' });
        const {
            ops: opsForDev2,
            serverTs: dev2ServerTs1,
            serverId: dev2ServerId1,
        } = (await pullRes1.json()) as {
            ops: { entityId: string; opType: string }[];
            serverTs: string;
            serverId: string;
        };
        expect(opsForDev2).toHaveLength(1);
        expect(opsForDev2[0]!.entityId).toBe(itemId);
        expect(opsForDev2[0]!.opType).toBe('create');
        await tick();

        // Device-2 pushes an update
        const updateTs = '2024-01-02T00:00:00.000Z';
        await push(dev2Cookie, 'dev-2', [makeClientOp('item', itemId, 'update', makeItemSnapshot(itemId, updateTs, { title: 'Updated by dev-2' }))]);
        await tick();

        // Device-1 pulls — should receive the update op. Explicit-ack: dev-1 acknowledges epoch
        // (it has nothing committed yet) and asks for ops > createOp.ts.
        const dev1LastOp = await db.collection<OperationInterface>('operations').findOne({ entityId: itemId, opType: 'create' });
        // Pass the create op's _id as sinceId so the compound cursor excludes it (dev-1 already has
        // it) and returns only the later update — without it, '' would re-include the create ($gte).
        const pullRes2 = await pull(dev1Cookie, {
            since: dev1LastOp!.ts,
            sinceId: dev1LastOp!._id,
            ackedTs: dayjs(0).toISOString(),
            deviceId: 'dev-1',
        });
        const {
            ops: opsForDev1,
            serverTs: dev1ServerTs1,
            serverId: dev1ServerId1,
        } = (await pullRes2.json()) as {
            ops: { entityId: string; opType: string }[];
            serverTs: string;
            serverId: string;
        };
        expect(opsForDev1).toHaveLength(1);
        expect(opsForDev1[0]!.opType).toBe('update');

        // Verify the item reflects the update
        const item = await db.collection<ItemInterface>('items').findOne({ _id: itemId });
        expect(item?.title).toBe('Updated by dev-2');

        // For purge to fire, each device's compound floor (= recorded ackedTs/ackedId) must reach
        // updateOp's (ts, _id). Each follow-up pull acks the previous response's (serverTs, serverId).
        await tick();
        await pull(dev1Cookie, { since: dev1ServerTs1, sinceId: dev1ServerId1, ackedTs: dev1ServerTs1, ackedId: dev1ServerId1, deviceId: 'dev-1' });
        // dev-2 hasn't yet acked the create op it received in pullRes1 — and now the update is also
        // visible in its query window. Two follow-up pulls bring dev-2's floor up to updateOp:
        // first acks createOp, then updateOp.
        const dev2Second = (await (
            await pull(dev2Cookie, { since: dev2ServerTs1, sinceId: dev2ServerId1, ackedTs: dev2ServerTs1, ackedId: dev2ServerId1, deviceId: 'dev-2' })
        ).json()) as {
            serverTs: string;
            serverId: string;
        };
        await pull(dev2Cookie, {
            since: dev2Second.serverTs,
            sinceId: dev2Second.serverId,
            ackedTs: dev2Second.serverTs,
            ackedId: dev2Second.serverId,
            deviceId: 'dev-2',
        });

        // Both devices have now pulled past all ops → purge fires → operations collection empty
        await waitUntil(async () => (await db.collection<OperationInterface>('operations').countDocuments()) === 0);
        expect(await db.collection<OperationInterface>('operations').countDocuments()).toBe(0);
    });
});

// ─── Stale-run-clock op delivery + cursor holdback ──────────────────────────

describe('Stale-run-clock op delivery (moved-meeting IDB-staleness regression)', () => {
    it('an op recorded with a minutes-old run clock is still delivered to a device whose cursor already advanced', async () => {
        // The original bug: a GCal webhook sync captured ctx.now at run start, made slow provider
        // calls, then recorded the "organizer moved the meeting" op with that stale clock as `ts`.
        // A device that had pushed+pulled anything meanwhile held a cursor past that ts, and the
        // op was permanently invisible — server correct, IndexedDB stale until re-bootstrap.
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-1', userId);

        // The device's cursor sits at "now" — it just pulled its own pushed op.
        const advancedCursorTs = dayjs().toISOString();
        await tick();

        // A server-side sync run whose clock was captured 2 minutes ago records the change.
        const staleRunClock = dayjs().subtract(2, 'minute').toISOString();
        const entityId = crypto.randomUUID();
        const op = await recordOperation(userId, {
            entityType: 'item',
            entityId,
            snapshot: { _id: entityId, user: userId, status: 'inbox', title: 'Moved meeting', createdTs: staleRunClock, updatedTs: staleRunClock },
            opType: 'update',
            now: staleRunClock,
        });
        // Transport ordering is write-time; the entity's LWW clock keeps the run's stamp.
        expect(op.ts >= advancedCursorTs).toBe(true);
        expect(op.snapshot?.updatedTs).toBe(staleRunClock);

        const body = (await (await pull(cookie, { since: advancedCursorTs, ackedTs: advancedCursorTs, deviceId: 'dev-1' })).json()) as {
            ops: { entityId: string }[];
        };
        expect(body.ops.map((o) => o.entityId)).toContain(entityId);
    });

    it('a same-ms successor op past a mid-group cursor is still delivered (monotonic id tie order)', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-1', userId);

        const now = dayjs().toISOString();
        const [entityA, entityB] = [crypto.randomUUID(), crypto.randomUUID()];
        const makeServerSnapshot = (entityId: string) =>
            ({ _id: entityId, user: userId, status: 'inbox', title: 'Tie group', createdTs: now, updatedTs: now }) as const;
        const first = await recordOperation(userId, { entityType: 'item', entityId: entityA, snapshot: makeServerSnapshot(entityA), opType: 'update', now });
        const second = await recordOperation(userId, { entityType: 'item', entityId: entityB, snapshot: makeServerSnapshot(entityB), opType: 'update', now });

        // With random UUID ids a cursor parked exactly on `first` could sort `second` BELOW it
        // when the two share a millisecond — silently skipping it. Monotonic ids order the pair
        // by write order, so the compound cursor always resumes correctly.
        const body = (await (await pull(cookie, { since: first.ts, sinceId: first._id, ackedTs: first.ts, deviceId: 'dev-1' })).json()) as {
            ops: { entityId: string }[];
        };
        expect(body.ops.map((o) => o.entityId)).toContain(entityB);
        expect(second._id > first._id).toBe(true);
    });

    it('pull holds the advertised cursor outside the holdback window and re-delivers fresh ops instead of passing them', async () => {
        setHoldbackSeconds('5');
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-1', userId);

        const entityId = crypto.randomUUID();
        await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);
        await tick();

        const first = (await (await pull(cookie, { since: dayjs(0).toISOString(), ackedTs: dayjs(0).toISOString(), deviceId: 'dev-1' })).json()) as {
            ops: { entityId: string }[];
            serverTs: string;
            serverId: string;
        };
        const storedOp = await db.collection<OperationInterface>('operations').findOne({ entityId });
        if (!storedOp) throw new Error('expected the pushed op to be persisted');

        // The fresh op is returned, but the advertised cursor stays behind it: an op committing
        // late inside the window must never end up behind a cursor the client already holds.
        expect(first.ops.map((o) => o.entityId)).toContain(entityId);
        expect(first.serverTs < String(storedOp.ts)).toBe(true);
        expect(first.serverId).toBe('');

        // Pulling again from the held-back cursor re-delivers the op — idempotent, never lost.
        const second = (await (
            await pull(cookie, { since: first.serverTs, sinceId: first.serverId, ackedTs: first.serverTs, ackedId: first.serverId, deviceId: 'dev-1' })
        ).json()) as { ops: { entityId: string }[] };
        expect(second.ops.map((o) => o.entityId)).toContain(entityId);
    });

    it('empty pull echoes the incoming cursor unchanged (no holdback regression of an already-advanced cursor)', async () => {
        setHoldbackSeconds('5');
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-1', userId);

        const since = dayjs().toISOString();
        const body = (await (await pull(cookie, { since, sinceId: 'abc', ackedTs: since, deviceId: 'dev-1' })).json()) as {
            ops: unknown[];
            serverTs: string;
            serverId: string;
        };
        expect(body.ops).toHaveLength(0);
        expect(body.serverTs).toBe(since);
        expect(body.serverId).toBe('abc');
    });

    it('never advertises a boundary below the incoming cursor even when ops are returned inside the holdback window', async () => {
        // A client already past the held-back boundary (legacy wall-clock bootstrap row, clock
        // skew) would reject a lower boundary via its forward-only guard; re-advertising one on
        // every pull would freeze its acked cursor — and with it the user's purge floor. The
        // server must echo the incoming cursor instead when the held-back high-water sits below it.
        setHoldbackSeconds('5');
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-1', userId);

        // Legacy-style cursor: wall-clock ts (inside the holdback window) with the max-id sentinel.
        const legacySince = dayjs().subtract(1, 'second').toISOString();
        const legacySinceId = '￿';
        await tick();
        // A fresh op lands after the legacy cursor — returned, but the boundary must not regress.
        const entityId = crypto.randomUUID();
        const now = dayjs().toISOString();
        await recordOperation(userId, {
            entityType: 'item',
            entityId,
            snapshot: { _id: entityId, user: userId, status: 'inbox', title: 'Fresh op', createdTs: now, updatedTs: now },
            opType: 'update',
            now,
        });

        const body = (await (await pull(cookie, { since: legacySince, sinceId: legacySinceId, ackedTs: legacySince, deviceId: 'dev-1' })).json()) as {
            ops: { entityId: string }[];
            serverTs: string;
            serverId: string;
        };
        expect(body.ops.map((o) => o.entityId)).toContain(entityId);
        const boundaryIsBelowIncoming = body.serverTs < legacySince || (body.serverTs === legacySince && body.serverId < legacySinceId);
        expect(boundaryIsBelowIncoming).toBe(false);
    });

    it('re-bootstrap keeps a device cursor that is already ahead of the held-back boundary (no rewind)', async () => {
        // Rewinding an established cursor on re-bootstrap would drag the user's purge floor
        // backwards and re-deliver a window the device provably consumed. The snapshot is a
        // superset of anything the device acked, so keeping the higher cursor stays honest.
        setHoldbackSeconds('5');
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        const advancedTs = dayjs().toISOString(); // inside the holdback window → ahead of the boundary
        await registerDevice('dev-boot-again', userId, { lastSyncedTs: advancedTs, lastSyncedId: 'op-xyz' });

        const res = await bootstrapAsSessionAccount(app, cookie, 'deviceId=dev-boot-again');
        const { serverTs, serverId } = (await res.json()) as { serverTs: string; serverId: string };
        expect(serverTs).toBe(advancedTs);
        expect(serverId).toBe('op-xyz');

        const row = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-boot-again::${userId}` });
        expect(row?.lastSyncedTs).toBe(advancedTs);
        expect(row?.lastSyncedId).toBe('op-xyz');
    });

    it('falls back to the default holdback for negative or empty env overrides', async () => {
        // `Number('') === 0` would silently disable the holdback; a negative value would advertise
        // a FUTURE boundary, skipping every op inside it. Both must fall back to the default.
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-1', userId);
        const entityId = crypto.randomUUID();
        await push(cookie, 'dev-1', [makeClientOp('item', entityId, 'create', makeItemSnapshot(entityId, '2024-01-01T00:00:00.000Z'))]);
        await tick();

        for (const badValue of ['-10', '  ']) {
            setHoldbackSeconds(badValue);
            const body = (await (await pull(cookie, { since: dayjs(0).toISOString(), ackedTs: dayjs(0).toISOString(), deviceId: 'dev-1' })).json()) as {
                ops: { entityId: string }[];
                serverTs: string;
            };
            const storedOp = await db.collection<OperationInterface>('operations').findOne({ entityId });
            expect(body.ops.map((o) => o.entityId)).toContain(entityId);
            // Default 5s holdback in effect → boundary held below the fresh op, never at/past it.
            expect(body.serverTs < String(storedOp?.ts)).toBe(true);
        }
    });
});

// ─── Auth middleware deviceUsers upsert ─────────────────────────────────────

describe('Auth middleware deviceUsers upsert', () => {
    // Direct fetch carrying both the session cookie and an explicit X-Device-Id header — the
    // existing pull() helper sets only the query param, but the middleware reads the header.
    async function pullWithDeviceHeader(sessionCookie: string, deviceId: string | undefined): Promise<Response> {
        const headers: Record<string, string> = { Cookie: `${SESSION_COOKIE}=${sessionCookie}` };
        if (deviceId !== undefined) {
            headers['X-Device-Id'] = deviceId;
        }
        return app.fetch(new Request(`http://localhost:4000${namingAccount('/sync/pull', await getUserId(sessionCookie))}`, { headers }));
    }

    it('upserts a deviceUsers row when an authenticated request carries X-Device-Id', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        // The middleware's upsert is fire-and-forget: the request resolves before it lands.
        const res = await pullWithDeviceHeader(cookie, 'dev-via-header');
        expect(res.status).toBe(200);
        const findRow = () => db.collection<DeviceUserInterface>('deviceUsers').findOne({ _id: `dev-via-header:${userId}` });
        await waitUntil(async () => (await findRow()) !== null);

        const row = await findRow();
        expect(row).not.toBeNull();
        expect(row?.deviceId).toBe('dev-via-header');
        expect(row?.userId).toBe(userId);
    });

    it('does not upsert a deviceUsers row when X-Device-Id is missing from the request', async () => {
        const cookie = await loginAsAlice();

        const res = await pullWithDeviceHeader(cookie, undefined);
        expect(res.status).toBe(200);
        await tick();

        expect(await db.collection<DeviceUserInterface>('deviceUsers').countDocuments()).toBe(0);
    });

    it('does not upsert a deviceUsers row for an unauthenticated request even when X-Device-Id is set', async () => {
        // No session cookie — middleware rejects with 401 before reaching the upsert call.
        const res = await app.fetch(
            new Request('http://localhost:4000/sync/pull', {
                headers: { 'X-Device-Id': 'dev-unauth' },
            }),
        );
        expect(res.status).toBe(401);
        await tick();

        expect(await db.collection<DeviceUserInterface>('deviceUsers').countDocuments()).toBe(0);
    });
});

// ─── SSE endpoint smoke test ─────────────────────────────────────────────────

describe('GET /sync/events', () => {
    it('unauthenticated request returns 401', async () => {
        const res = await app.fetch(new Request('http://localhost:4000/sync/events'));
        expect(res.status).toBe(401);
    });

    it('authenticated request returns text/event-stream with initial connected frame', async () => {
        const cookie = await loginAsAlice();

        const res = await authenticatedRequest(app, { method: 'GET', path: '/sync/events', sessionCookie: cookie });

        expect(res.headers.get('Content-Type')).toContain('text/event-stream');

        // Read the initial `: connected\n\n` comment frame that the server enqueues immediately
        const reader = res.body!.getReader();
        const { value } = await reader.read();
        const text = new TextDecoder().decode(value);
        // `retry:` pins the reconnect delay across engines; the comment frame proves liveness.
        expect(text).toBe('retry: 3000\n: connected\n\n');

        // Cancel the stream to avoid leaving an open SSE connection in the test runner
        await reader.cancel();
    });

    // Streams must end on their own well before Cloud Run's 300s request timeout: a stream held to
    // that limit keeps the instance busy, and under --max-instances=1 a busy instance blocks the
    // next revision from starting (a deploy on 2026-09-22 took 59m for exactly this reason).
    it('closes the stream on its own once the lifetime cap elapses', async () => {
        vi.useFakeTimers();
        try {
            const cookie = await loginAsAlice();
            const res = await authenticatedRequest(app, { method: 'GET', path: '/sync/events', sessionCookie: cookie });

            const reader = res.body!.getReader();
            // Initial `: connected` frame, enqueued synchronously on start.
            const first = await reader.read();
            expect(new TextDecoder().decode(first.value)).toBe('retry: 3000\n: connected\n\n');

            // Nothing closes the stream before the cap.
            await vi.advanceTimersByTimeAsync(119_000);
            const beforeCap = await Promise.race([reader.read(), Promise.resolve('still-open' as const)]);
            expect(beforeCap).toBe('still-open');

            // Crossing the cap ends the stream cleanly, which is what lets EventSource reconnect.
            await vi.advanceTimersByTimeAsync(2_000);
            const afterCap = await reader.read();
            expect(afterCap.done).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    // The abort path must cancel the pending lifetime timer. Without the clearTimeout, every
    // short-lived connection would leave a live handle holding its controller closure alive for
    // the full cap -- a slow leak on a single-instance service with many tabs. Neither test above
    // would notice, since both let the timer fire.
    it('cancels the lifetime timer when the client disconnects first', async () => {
        vi.useFakeTimers();
        try {
            const cookie = await loginAsAlice();
            const userId = await getUserId(cookie);
            const disconnect = new AbortController();
            const res = await app.fetch(
                new Request('http://localhost:4000/sync/events', {
                    headers: { Cookie: `${SESSION_COOKIE}=${cookie}` },
                    signal: disconnect.signal,
                }),
            );

            const reader = res.body!.getReader();
            await reader.read();

            // Drive the request's abort signal directly: that is what Cloud Run does when the
            // client socket goes away, and it is the only thing the handler listens for.
            // `reader.cancel()` alone tears down the reader without firing it.
            disconnect.abort();
            await Promise.resolve();

            expect(sseConnectionCountForUser(userId)).toBe(0);
            // The load-bearing assertion: distinguishes "timer cleared" from "timer still pending
            // but its effects happen to be idempotent".
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it('drops the connection from the registry when the lifetime cap closes the stream', async () => {
        vi.useFakeTimers();
        try {
            const cookie = await loginAsAlice();
            const userId = await getUserId(cookie);
            const res = await authenticatedRequest(app, { method: 'GET', path: '/sync/events', sessionCookie: cookie });

            const reader = res.body!.getReader();
            await reader.read();
            expect(sseConnectionCountForUser(userId)).toBe(1);

            await vi.advanceTimersByTimeAsync(121_000);

            // Left registered, notifyUserViaSse would keep enqueueing into a dead controller.
            expect(sseConnectionCountForUser(userId)).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });
});

// ─── Timezone reporting ─────────────────────────────────────────────────────
// The client reports its IANA timezone on bootstrap and pull so server-side routine-item
// generation can stamp expectedBy/ignoreBefore on the USER's calendar day (local-midnight tickler
// boundary) — see lib/userTimezone.ts.

describe('Timezone reporting', () => {
    it('bootstrap with ?timezone= records timezone + timezoneReportedTs on the device row', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        const res = await bootstrapAsSessionAccount(app, cookie, 'deviceId=dev-tz&timezone=Asia%2FJerusalem');
        expect(res.status).toBe(200);

        const state = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-tz::${userId}` });
        expect(state?.timezone).toBe('Asia/Jerusalem');
        // A real instant, not merely "some string" — '' would satisfy a typeof check.
        expect(dayjs(String(state?.timezoneReportedTs)).isValid()).toBe(true);
    });

    it('pull with ?timezone= refreshes the report on the existing row', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-tz', userId);

        const res = await pull(cookie, { deviceId: 'dev-tz', timezone: 'America/New_York' });
        expect(res.status).toBe(200);

        const state = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-tz::${userId}` });
        expect(state?.timezone).toBe('America/New_York');
    });

    it('an invalid timezone report is ignored and never erases a prior good one', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-tz', userId);

        await pull(cookie, { deviceId: 'dev-tz', timezone: 'Asia/Jerusalem' });
        const bad = await pull(cookie, { deviceId: 'dev-tz', timezone: 'Not/AZone' });
        expect(bad.status).toBe(200);

        const state = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-tz::${userId}` });
        expect(state?.timezone).toBe('Asia/Jerusalem');
    });

    it('a pull without ?timezone= keeps the previously reported timezone', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-tz', userId);

        await pull(cookie, { deviceId: 'dev-tz', timezone: 'Asia/Jerusalem' });
        await pull(cookie, { deviceId: 'dev-tz' });

        const state = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-tz::${userId}` });
        expect(state?.timezone).toBe('Asia/Jerusalem');
    });
});

// ─── App version reporting ──────────────────────────────────────────────────
// The client reports the commit hash of the build it is running (the bundle its Service Worker
// served) on bootstrap and pull, so Settings → Connected devices can show which build each device runs.

describe('App version reporting', () => {
    it('bootstrap with ?appVersion= records the version on the device row', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        const res = await bootstrapAsSessionAccount(app, cookie, 'deviceId=dev-ver&appVersion=8b77e17');
        expect(res.status).toBe(200);

        const state = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-ver::${userId}` });
        expect(state?.appVersion).toBe('8b77e17');
    });

    it('pull with ?appVersion= refreshes the version on the existing row', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-ver', userId);

        await pull(cookie, { deviceId: 'dev-ver', appVersion: '8b77e17' });
        const res = await pull(cookie, { deviceId: 'dev-ver', appVersion: '245e5c6' });
        expect(res.status).toBe(200);

        const state = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-ver::${userId}` });
        expect(state?.appVersion).toBe('245e5c6');
    });

    it('a malformed version report is ignored and never erases a prior good one', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-ver', userId);

        await pull(cookie, { deviceId: 'dev-ver', appVersion: '8b77e17' });
        // 'unknown' is what a build made outside a repository checkout stamps; the rest are not commit hashes at all.
        for (const malformed of ['unknown', '<script>', 'abc', 'f'.repeat(41)]) {
            const res = await pull(cookie, { deviceId: 'dev-ver', appVersion: malformed });
            expect(res.status).toBe(200);
        }

        const state = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-ver::${userId}` });
        expect(state?.appVersion).toBe('8b77e17');
    });

    it('a pull without ?appVersion= (a client older than this report) keeps the previously reported version', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-ver', userId);

        await pull(cookie, { deviceId: 'dev-ver', appVersion: '8b77e17' });
        await pull(cookie, { deviceId: 'dev-ver' });

        const state = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-ver::${userId}` });
        expect(state?.appVersion).toBe('8b77e17');
    });
});

// ─── GET /sync/pull — paging ────────────────────────────────────────────────

interface PullPage {
    ops: { _id: string; entityId: string }[];
    serverTs: string;
    serverId: string;
    hasMore?: boolean;
}

/** Seeds ops straight into the collection so a test controls every (ts, _id) — the cursor's total order. */
async function seedOps(userId: string, cursors: { ts: string; id: string }[]) {
    await db.collection<OperationInterface>('operations').insertMany(
        cursors.map(({ ts, id }) => ({
            _id: id,
            user: userId,
            deviceId: 'dev-writer',
            ts,
            entityType: 'item' as const,
            entityId: `item-${id}`,
            opType: 'create' as const,
            snapshot: { _id: `item-${id}`, user: userId, status: 'inbox', title: id, createdTs: ts, updatedTs: ts },
        })),
    );
}

async function pullPage(cookie: string, cursor: { ts: string; id: string }, limit: string) {
    const res = await pull(cookie, { since: cursor.ts, sinceId: cursor.id, ackedTs: cursor.ts, ackedId: cursor.id, deviceId: 'dev-reader', limit });
    expect(res.status).toBe(200);
    return (await res.json()) as PullPage;
}

/** Follows `hasMore` from the epoch the way the client does, collecting every delivered op id. */
async function pullAllPages(cookie: string, limit: string) {
    const delivered: string[] = [];
    const cursor = { ts: dayjs(0).toISOString(), id: '' };
    for (let page = 0; page < 20; page += 1) {
        const body = await pullPage(cookie, cursor, limit);
        delivered.push(...body.ops.map((op) => op._id));
        cursor.ts = body.serverTs;
        cursor.id = body.serverId;
        if (!body.hasMore) {
            return { delivered, pages: page + 1 };
        }
    }
    throw new Error('paging never finished');
}

describe('GET /sync/pull — paging', () => {
    const T1 = '2025-01-01T00:00:00.001Z';
    const T2 = '2025-01-01T00:00:00.002Z';
    const T3 = '2025-01-01T00:00:00.003Z';

    async function signInReader() {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);
        await registerDevice('dev-reader', userId);
        return { cookie, userId };
    }

    it('returns at most `limit` ops, flags hasMore, and points the cursor at the last op returned', async () => {
        const { cookie, userId } = await signInReader();
        await seedOps(userId, [
            { ts: T1, id: 'a' },
            { ts: T2, id: 'b' },
            { ts: T3, id: 'c' },
        ]);

        const body = await pullPage(cookie, { ts: dayjs(0).toISOString(), id: '' }, '2');

        expect(body.ops.map((op) => op._id)).toEqual(['a', 'b']);
        expect(body.hasMore).toBe(true);
        expect({ ts: body.serverTs, id: body.serverId }).toEqual({ ts: T2, id: 'b' });
    });

    it('the last page reports hasMore false', async () => {
        const { cookie, userId } = await signInReader();
        await seedOps(userId, [
            { ts: T1, id: 'a' },
            { ts: T2, id: 'b' },
        ]);

        const body = await pullPage(cookie, { ts: T1, id: 'a' }, '2');

        expect(body.ops.map((op) => op._id)).toEqual(['b']);
        expect(body.hasMore).toBe(false);
    });

    it('delivers every op exactly once across pages, even when one millisecond is split between two pages', async () => {
        const { cookie, userId } = await signInReader();
        const sameMs = '2025-01-01T00:00:00.500Z';
        await seedOps(userId, [
            { ts: '2025-01-01T00:00:00.100Z', id: 'a' },
            { ts: sameMs, id: 'm1' },
            { ts: sameMs, id: 'm2' },
            { ts: sameMs, id: 'm3' },
            { ts: '2025-01-01T00:00:00.900Z', id: 'z' },
        ]);

        // limit 2: pages are [a, m1], [m2, m3], [z] — the 500ms millisecond straddles pages 1 and 2.
        const { delivered, pages } = await pullAllPages(cookie, '2');

        expect(delivered).toEqual(['a', 'm1', 'm2', 'm3', 'z']);
        expect(pages).toBe(3);
    });

    it('a page reaching into the holdback window carries the whole window, holds the cursor back and ends paging', async () => {
        setHoldbackSeconds('5');
        const { cookie, userId } = await signInReader();
        const fresh = dayjs().subtract(1, 'second').toISOString();
        await seedOps(userId, [
            { ts: T1, id: 'a' },
            { ts: fresh, id: 'f1' },
            { ts: fresh, id: 'f2' },
        ]);

        const first = await pullPage(cookie, { ts: dayjs(0).toISOString(), id: '' }, '1');
        expect(first.ops.map((op) => op._id)).toEqual(['a']);
        expect(first.hasMore).toBe(true);
        expect({ ts: first.serverTs, id: first.serverId }).toEqual({ ts: T1, id: 'a' });

        // This page reaches into the holdback window: the cursor is held back (an op could still
        // commit behind it), so paging ends here — continuing from the held-back cursor would fetch
        // this same page again. The page therefore carries every op in the window (a few seconds of
        // writes), or the ones past `limit` would wait for whatever pull happens to come next.
        const second = await pullPage(cookie, { ts: first.serverTs, id: first.serverId }, '1');
        expect(second.ops.map((op) => op._id)).toEqual(['f1', 'f2']);
        expect(second.hasMore).toBe(false);
        expect(second.serverTs < fresh).toBe(true);
        expect(second.serverId).toBe('');
    });

    it('skips quarantined (notApplied) ops before counting the page', async () => {
        const { cookie, userId } = await signInReader();
        await seedOps(userId, [
            { ts: T1, id: 'a' },
            { ts: T2, id: 'q' },
            { ts: T3, id: 'b' },
            { ts: '2025-01-01T00:00:00.004Z', id: 'c' },
        ]);
        await db.collection<OperationInterface>('operations').updateOne({ _id: 'q' }, { $set: { notApplied: true } });

        const body = await pullPage(cookie, { ts: dayjs(0).toISOString(), id: '' }, '2');

        expect(body.ops.map((op) => op._id)).toEqual(['a', 'b']);
        expect(body.hasMore).toBe(true);
    });

    it('purges acknowledged ops only once the last page is served, not between pages', async () => {
        const { cookie, userId } = await signInReader();
        await seedOps(userId, [
            { ts: T1, id: 'a' },
            { ts: T2, id: 'b' },
            { ts: T3, id: 'c' },
        ]);
        const isStored = async (id: string) => (await db.collection<OperationInterface>('operations').findOne({ _id: id })) !== null;

        // Page 2 acknowledges page 1 ('a') but more remain: no purge yet.
        const second = await pullPage(cookie, { ts: T1, id: 'a' }, '1');
        expect(second.hasMore).toBe(true);
        await new Promise<void>((r) => setTimeout(r, 200));
        expect(await isStored('a')).toBe(true);

        // The last page acknowledges 'b' and ends paging: the purge now runs.
        const last = await pullPage(cookie, { ts: T2, id: 'b' }, '1');
        expect(last.hasMore).toBe(false);
        await waitUntil(async () => !(await isStored('a')));
        expect(await isStored('a')).toBe(false);
    });

    it('without `limit` returns everything in one response, as old clients expect', async () => {
        const { cookie, userId } = await signInReader();
        await seedOps(userId, [
            { ts: T1, id: 'a' },
            { ts: T2, id: 'b' },
            { ts: T3, id: 'c' },
        ]);

        const res = await pull(cookie, { since: dayjs(0).toISOString(), deviceId: 'dev-reader' });
        const body = (await res.json()) as PullPage;

        expect(body.ops.map((op) => op._id)).toEqual(['a', 'b', 'c']);
        expect(body.hasMore).toBeUndefined();
    });

    it('caps an oversized limit at the server maximum', async () => {
        const { cookie, userId } = await signInReader();
        const cursors = Array.from({ length: PULL_PAGE_MAX + 1 }, (_, index) => ({
            ts: dayjs('2025-01-01T00:00:00.000Z').add(index, 'ms').toISOString(),
            id: `op-${String(index).padStart(4, '0')}`,
        }));
        await seedOps(userId, cursors);

        const body = await pullPage(cookie, { ts: dayjs(0).toISOString(), id: '' }, String(PULL_PAGE_MAX * 10));

        expect(body.ops).toHaveLength(PULL_PAGE_MAX);
        expect(body.hasMore).toBe(true);
    });

    it.each(['0', '-3', 'abc', '2.5'])('rejects limit=%s with 400', async (limit) => {
        const { cookie } = await signInReader();

        const res = await pull(cookie, { since: dayjs(0).toISOString(), deviceId: 'dev-reader', limit });

        expect(res.status).toBe(400);
    });
});

// ─── Session/user guard ─────────────────────────────────────────────────────

// The client's sync names the account it is syncing. On a multi-account device another pass can
// switch the session cookie mid-sync (between `setActive` and the client's own active-account
// pointer); a pull then answered as the other account wrote its ops under the wrong user and
// recorded the wrong device row's acknowledgement. The server now refuses before reading anything.
describe('expectUserId guard', () => {
    it('refuses a pull whose session belongs to another account, without touching the device row', async () => {
        const aliceCookie = await loginAsAlice();
        const bobCookie = await loginAsBob();
        const bobId = await getUserId(bobCookie);
        const aliceId = await getUserId(aliceCookie);
        await registerDevice('dev-guard', aliceId);
        const rowBefore = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-guard::${aliceId}` });

        const res = await pull(aliceCookie, { deviceId: 'dev-guard', expectUserId: bobId, ackedTs: '2030-01-01T00:00:00.000Z', ackedId: 'x' });

        expect(res.status).toBe(412);
        expect(await res.json()).toEqual({ error: 'session_user_mismatch' });
        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-guard::${aliceId}` })).toEqual(rowBefore);
    });

    it('serves the pull when the session belongs to the expected account', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        const res = await pull(cookie, { expectUserId: userId });

        expect(res.status).toBe(200);
    });

    // One request per account, no cookie switching: the client can then refresh every account at once.
    it('serves the expected account when it is another account signed in on this device', async () => {
        const aliceCookie = await loginAsAlice();
        const bobCookie = await loginAsBob();
        const [aliceId, bobId] = [await getUserId(aliceCookie), await getUserId(bobCookie)];
        await registerDevice('dev-two-accounts', aliceId, { lastSyncedTs: '2024-01-01T00:00:00.000Z' });
        await registerDevice('dev-two-accounts', bobId, { lastSyncedTs: '2024-01-01T00:00:00.000Z' });
        const bobItemId = 'item-of-bob';
        await push(bobCookie, 'dev-elsewhere', [makeClientOp('item', bobItemId, 'create', makeItemSnapshot(bobItemId, dayjs().toISOString()))]);
        vi.spyOn(auth.api, 'listDeviceSessions').mockResolvedValueOnce([{ user: { id: aliceId } }, { user: { id: bobId } }] as never);

        const res = await pull(aliceCookie, { deviceId: 'dev-two-accounts', expectUserId: bobId, ackedTs: '2025-01-01T00:00:00.000Z', ackedId: 'x' });

        expect(res.status).toBe(200);
        const body = (await res.json()) as { ops: OperationInterface[] };
        expect(body.ops.map((op) => op.entityId)).toEqual([bobItemId]);
        const rowOf = (userId: string) => db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: `dev-two-accounts::${userId}` });
        expect((await rowOf(bobId))?.lastSyncedTs).toBe('2025-01-01T00:00:00.000Z');
        expect((await rowOf(aliceId))?.lastSyncedTs).toBe('2024-01-01T00:00:00.000Z');
    });

    // A request that names no account is answered as whichever account the cookie points at — on a
    // multi-account device, possibly not the one the caller is syncing. An empty value is refused
    // the same way: answering it 412 would loop the caller forever.
    describe.each([
        { naming: 'no expectUserId at all', accountQuery: '' },
        { naming: 'an empty expectUserId', accountQuery: '&expectUserId=' },
    ])('a request with $naming', ({ accountQuery }) => {
        const deviceRows = () => db.collection<DeviceSyncStateInterface>('deviceSyncState').find({}).toArray();

        it('is refused by /sync/pull before any read, and the device row is neither advanced nor touched', async () => {
            const cookie = await loginAsAlice();
            const userId = await getUserId(cookie);
            await registerDevice('dev-unnamed', userId, { lastSyncedTs: '2024-01-01T00:00:00.000Z' });
            const rowsBefore = await deviceRows();
            const opsRead = vi.spyOn(operationsDAO, 'findOpsAfter');

            const res = await authenticatedRequest(app, {
                method: 'GET',
                path: `/sync/pull?deviceId=dev-unnamed&ackedTs=2030-01-01T00:00:00.000Z&ackedId=x${accountQuery}`,
                sessionCookie: cookie,
            });

            expect(res.status).toBe(400);
            expect(await res.json()).toEqual({ error: 'expectUserId is required' });
            expect(opsRead).not.toHaveBeenCalled();
            expect(await deviceRows()).toEqual(rowsBefore);
        });

        it('is refused by /sync/pull without creating a device row for an unknown device', async () => {
            const cookie = await loginAsAlice();

            const res = await authenticatedRequest(app, { method: 'GET', path: `/sync/pull?deviceId=dev-never-seen${accountQuery}`, sessionCookie: cookie });

            expect(res.status).toBe(400);
            expect(await deviceRows()).toEqual([]);
        });

        it('is refused by /sync/bootstrap before any read, without registering the device', async () => {
            const cookie = await loginAsAlice();
            const itemsRead = vi.spyOn(itemsDAO, 'findArray');

            const res = await authenticatedRequest(app, {
                method: 'GET',
                path: `/sync/bootstrap?deviceId=dev-unnamed-boot${accountQuery}`,
                sessionCookie: cookie,
            });

            expect(res.status).toBe(400);
            expect(await res.json()).toEqual({ error: 'expectUserId is required' });
            expect(itemsRead).not.toHaveBeenCalled();
            expect(await deviceRows()).toEqual([]);
        });

        it('is refused by /sync/bootstrap without moving the cursor of a device that is already registered', async () => {
            const cookie = await loginAsAlice();
            await registerDevice('dev-registered', await getUserId(cookie), { lastSyncedTs: '2024-01-01T00:00:00.000Z' });
            const rowsBefore = await deviceRows();

            const res = await authenticatedRequest(app, {
                method: 'GET',
                path: `/sync/bootstrap?deviceId=dev-registered${accountQuery}`,
                sessionCookie: cookie,
            });

            expect(res.status).toBe(400);
            expect(await deviceRows()).toEqual(rowsBefore);
        });
    });

    it('serves a bootstrap that names the session account', async () => {
        const cookie = await loginAsAlice();
        const userId = await getUserId(cookie);

        const res = await authenticatedRequest(app, {
            method: 'GET',
            path: `/sync/bootstrap?deviceId=dev-named-boot&expectUserId=${userId}`,
            sessionCookie: cookie,
        });

        expect(res.status).toBe(200);
        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments({ _id: `dev-named-boot::${userId}` })).toBe(1);
    });

    it('refuses a bootstrap whose session belongs to another account, without registering the device', async () => {
        const aliceCookie = await loginAsAlice();
        const bobId = await getUserId(await loginAsBob());
        const aliceId = await getUserId(aliceCookie);

        const res = await authenticatedRequest(app, {
            method: 'GET',
            path: `/sync/bootstrap?deviceId=dev-guard-boot&expectUserId=${encodeURIComponent(bobId)}`,
            sessionCookie: aliceCookie,
        });

        expect(res.status).toBe(412);
        expect(await res.json()).toEqual({ error: 'session_user_mismatch' });
        expect(await db.collection<DeviceSyncStateInterface>('deviceSyncState').countDocuments({ _id: `dev-guard-boot::${aliceId}` })).toBe(0);
    });
});
