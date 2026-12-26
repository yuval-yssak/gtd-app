/**
 * `notesEditedTs` (the time `notes` last changed locally) across every path a row or a snapshot
 * takes. This file exists under the same name in the rollback-floor build, which accepts the field
 * and drops it everywhere; this build maintains it. What both promise: no path refuses a row or a
 * snapshot that carries it, no value handed in from outside is kept, and no device receives it.
 */
import { randomUUID } from 'node:crypto';
import dayjs from 'dayjs';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { issueApiToken } from '../auth/apiTokens.js';
import { __resetDefaultStoreForTests } from '../auth/rateLimitMiddleware.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import operationsDAO from '../dataAccess/operationsDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import { writeStamped } from '../lib/monotonicStamp.js';
import { recordOperation } from '../lib/operationHelpers.js';
import { applyAndPublishOwnerMove } from '../lib/ownerMove.js';
import { auth, closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { syncRoutes } from '../routes/sync.js';
import { v1ItemsRoutes } from '../routes/v1/items.js';
import { v1RoutinesRoutes } from '../routes/v1/routines.js';
import type { ItemInterface, OperationInterface, RoutineInterface } from '../types/entities.js';
import { authenticatedRequest, namingAccount, oauthLogin, SESSION_COOKIE } from './helpers.js';

const app = new Hono()
    .on(['GET', 'POST'], '/auth/*', (c) => auth.handler(c.req.raw))
    .route('/sync', syncRoutes)
    .route('/v1', v1ItemsRoutes)
    .route('/v1', v1RoutinesRoutes);

const ANCHOR = '2026-01-01T00:00:00.000Z';
const STORED_TS = '2026-02-01T00:00:00.000Z';
const DEVICE_ID = 'floor-device';

/** Spelled out so the file reads the same as its rollback-floor twin, whose interfaces lack the field. */
type WithAnchor<T> = T & { notesEditedTs?: string };

interface Caller {
    userId: string;
    sessionCookie: string;
    token: string;
}

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    delete process.env.SYNC_CURSOR_HOLDBACK_SECONDS;
    await closeDataAccess();
});

beforeEach(async () => {
    const collections = ['user', 'session', 'account', 'verification', 'items', 'routines', 'operations', 'apiTokens', 'deviceSyncState', 'deviceUsers'];
    await Promise.all(collections.map((name) => db.collection(name).deleteMany({})));
    __resetDefaultStoreForTests();
    process.env.SYNC_CURSOR_HOLDBACK_SECONDS = '0';
});

async function newCaller(): Promise<Caller> {
    const { sessionCookie } = await oauthLogin(app, 'google');
    if (!sessionCookie) throw new Error('expected a session cookie');
    const res = await app.fetch(new Request('http://localhost:4000/auth/get-session', { headers: { Cookie: `${SESSION_COOKIE}=${sessionCookie}` } }));
    const { user } = (await res.json()) as { user: { id: string } };
    const { plaintext } = await issueApiToken(user.id, 'floor-test', ['items.read', 'items.write', 'routines.read', 'routines.write']);
    return { userId: user.id, sessionCookie, token: plaintext };
}

function anchoredItem(userId: string): WithAnchor<ItemInterface> {
    return {
        _id: randomUUID(),
        user: userId,
        status: 'inbox',
        title: 'Anchored',
        notes: 'old notes',
        createdTs: STORED_TS,
        updatedTs: STORED_TS,
        notesEditedTs: ANCHOR,
    };
}

function anchoredRoutine(userId: string): WithAnchor<RoutineInterface> {
    return {
        _id: randomUUID(),
        user: userId,
        title: 'Anchored routine',
        routineType: 'nextAction',
        rrule: 'FREQ=DAILY',
        template: { notes: 'old notes' },
        active: true,
        createdTs: STORED_TS,
        updatedTs: STORED_TS,
        notesEditedTs: ANCHOR,
    };
}

const storedItem = (id: string) => db.collection<WithAnchor<ItemInterface>>('items').findOne({ _id: id });
const storedRoutine = (id: string) => db.collection<WithAnchor<RoutineInterface>>('routines').findOne({ _id: id });
const opSnapshots = async () => (await operationsDAO.findArray({})).map((op) => op.snapshot as WithAnchor<ItemInterface> | null);

function pushOps(caller: Caller, ops: { entityType: 'item' | 'routine'; row: { _id?: string } }[], opType: 'create' | 'update' = 'update') {
    const body = {
        deviceId: DEVICE_ID,
        ops: ops.map(({ entityType, row }) => ({ entityType, entityId: row._id, opType, queuedAt: dayjs().toISOString(), snapshot: row })),
    };
    return authenticatedRequest(app, { method: 'POST', path: '/sync/push', sessionCookie: caller.sessionCookie, body });
}

function v1Patch(caller: Caller, path: string, body: unknown) {
    return app.fetch(
        new Request(`http://localhost:4000/v1/${path}`, {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${caller.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        }),
    );
}

describe('a pushed snapshot that carries notesEditedTs', () => {
    it('is accepted for an item and a routine, and the value is neither stored nor logged', async () => {
        const caller = await newCaller();
        const item = { ...anchoredItem(caller.userId), updatedTs: dayjs().toISOString() };
        const routine = { ...anchoredRoutine(caller.userId), updatedTs: dayjs().toISOString() };

        const pushed = [
            { entityType: 'item' as const, row: item },
            { entityType: 'routine' as const, row: routine },
        ];
        const res = await pushOps(caller, pushed, 'create');

        expect(res.status).toBe(200);
        expect(await storedItem(item._id ?? '')).toMatchObject({ title: 'Anchored' });
        expect(await storedItem(item._id ?? '')).not.toHaveProperty('notesEditedTs');
        expect(await storedRoutine(routine._id)).not.toHaveProperty('notesEditedTs');
        expect((await opSnapshots()).filter((snapshot) => snapshot && 'notesEditedTs' in snapshot)).toEqual([]);
    });

    it('moves the stored anchor to the time of a pushed notes edit, whatever value the snapshot carried', async () => {
        const caller = await newCaller();
        const stored = anchoredItem(caller.userId);
        await itemsDAO.insertOne(stored);
        const edited = { ...stored, notes: 'edited on a device', updatedTs: dayjs().toISOString(), notesEditedTs: '2020-01-01T00:00:00.000Z' };

        const res = await pushOps(caller, [{ entityType: 'item', row: edited }]);

        expect(res.status).toBe(200);
        const row = await storedItem(stored._id ?? '');
        expect(row).toMatchObject({ notes: 'edited on a device' });
        expect(row?.notesEditedTs).toBe(row?.updatedTs);
    });
});

describe('rows and op snapshots stored with notesEditedTs', () => {
    it('bootstrap hands out the rows without it', async () => {
        const caller = await newCaller();
        await itemsDAO.insertOne(anchoredItem(caller.userId));
        await routinesDAO.insertOne(anchoredRoutine(caller.userId));

        const res = await authenticatedRequest(app, {
            method: 'GET',
            path: namingAccount('/sync/bootstrap', caller.userId),
            sessionCookie: caller.sessionCookie,
        });
        const body = (await res.json()) as { items: object[]; routines: object[] };

        expect(res.status).toBe(200);
        expect(body.items).toHaveLength(1);
        expect(body.routines).toHaveLength(1);
        expect([...body.items, ...body.routines].filter((row) => 'notesEditedTs' in row)).toEqual([]);
    });

    it('pull hands out the op snapshots without it', async () => {
        const caller = await newCaller();
        const item = anchoredItem(caller.userId);
        await recordOperation(caller.userId, { entityType: 'item', entityId: item._id ?? '', snapshot: item, opType: 'update', now: STORED_TS });

        const res = await authenticatedRequest(app, {
            method: 'GET',
            path: namingAccount('/sync/pull?since=1970-01-01T00:00:00.000Z', caller.userId),
            sessionCookie: caller.sessionCookie,
        });
        const { ops } = (await res.json()) as { ops: OperationInterface[] };

        expect(ops).toHaveLength(1);
        expect(ops[0]?.snapshot).toMatchObject({ title: 'Anchored' });
        expect(ops[0]?.snapshot).not.toHaveProperty('notesEditedTs');
    });

    it('pull hands out the pre-detach row a logged op carries without it', async () => {
        const caller = await newCaller();
        const item = anchoredItem(caller.userId);
        const logged = await recordOperation(caller.userId, { entityType: 'item', entityId: item._id ?? '', snapshot: item, opType: 'update', now: STORED_TS });
        await operationsDAO.updateOne({ _id: logged._id }, { $set: { detachedCalendar: item } });

        const res = await authenticatedRequest(app, {
            method: 'GET',
            path: namingAccount('/sync/pull?since=1970-01-01T00:00:00.000Z', caller.userId),
            sessionCookie: caller.sessionCookie,
        });
        const { ops } = (await res.json()) as { ops: OperationInterface[] };

        expect(ops[0]?.detachedCalendar).toMatchObject({ title: 'Anchored' });
        expect(ops[0]?.detachedCalendar).not.toHaveProperty('notesEditedTs');
    });

    it('an item notes edit through /v1 succeeds and moves the anchor to the edit', async () => {
        const caller = await newCaller();
        const stored = anchoredItem(caller.userId);
        await itemsDAO.insertOne(stored);

        const res = await v1Patch(caller, `items/${stored._id}`, { notes: 'edited through the API' });

        expect(res.status).toBe(200);
        const row = await storedItem(stored._id ?? '');
        expect(row).toMatchObject({ notes: 'edited through the API' });
        expect(row?.notesEditedTs).toBe(row?.updatedTs);
    });

    it('a routine edit through /v1 that leaves the notes alone succeeds and keeps the anchor', async () => {
        const caller = await newCaller();
        const stored = anchoredRoutine(caller.userId);
        await routinesDAO.insertOne(stored);

        const res = await v1Patch(caller, `routines/${stored._id}`, { title: 'Renamed through the API' });

        expect(res.status).toBe(200);
        expect(await storedRoutine(stored._id)).toMatchObject({ title: 'Renamed through the API', notesEditedTs: ANCHOR });
    });

    it('a stamped server write keeps the anchor: notes that came from Google are not a local edit', async () => {
        const caller = await newCaller();
        const stored = anchoredItem(caller.userId);
        await itemsDAO.insertOne(stored);

        const written = await writeStamped(itemsDAO, {
            filter: { _id: stored._id ?? '', user: caller.userId },
            set: { notes: 'notes from Google' },
            clock: dayjs().toISOString(),
        });

        expect(written).toMatchObject({ notes: 'notes from Google', notesEditedTs: ANCHOR });
    });

    it.each([
        ['changes the notes', 'after'],
        ['leaves the notes alone', 'before'],
    ])('a move to another account that %s leaves no anchor: under its new owner the row is new', async (_case, notes) => {
        const entityId = randomUUID();
        const stored: WithAnchor<ItemInterface> = {
            _id: entityId,
            user: 'move-source',
            status: 'inbox',
            title: 'Moved',
            notes: 'before',
            createdTs: ANCHOR,
            updatedTs: STORED_TS,
            notesEditedTs: ANCHOR,
        };
        await itemsDAO.insertOne(stored);
        const now = dayjs().toISOString();

        await applyAndPublishOwnerMove(itemsDAO, {
            entityType: 'item',
            entityId,
            fromUserId: 'move-source',
            toUserId: 'move-target',
            preMoveSnapshot: stored,
            newSnapshot: { ...stored, user: 'move-target', notes, updatedTs: now },
            deviceId: DEVICE_ID,
            now,
        });

        const moved = await itemsDAO.findOne({ _id: entityId });
        expect(moved).toMatchObject({ user: 'move-target', notes, updatedTs: now });
        expect(moved).not.toHaveProperty('notesEditedTs');
    });
});
