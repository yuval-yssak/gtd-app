/**
 * `rev` (the account-wide revision the commit door assigns) across every path a row or a snapshot
 * takes — the companion of `notesAnchorFloor.test.ts`. This build writes no `rev` yet: the door has
 * no caller. It is the build later ones may be rolled back to, so what it has to promise is that a
 * row which gained a `rev` under a later build is refused nowhere and reaches no device.
 */
import { randomUUID } from 'node:crypto';
import dayjs from 'dayjs';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { issueApiToken } from '../auth/apiTokens.js';
import { __resetDefaultStoreForTests } from '../auth/rateLimitMiddleware.js';
import { recordOperation } from '../lib/operationHelpers.js';
import { opForDevice, rowForDevice } from '../lib/serverOnlyFields.js';
import { auth, closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { syncRoutes } from '../routes/sync.js';
import { v1ItemsRoutes } from '../routes/v1/items.js';
import {
    ClaudeAskSnapshotSchema,
    ItemBriefSnapshotSchema,
    ItemSnapshotSchema,
    PersonSnapshotSchema,
    ReviewInboxSnapshotSchema,
    RoutineSnapshotSchema,
    WorkContextSnapshotSchema,
} from '../schemas/operations/index.js';
import type { ItemInterface, OperationInterface } from '../types/entities.js';
import { authenticatedRequest, namingAccount, oauthLogin, SESSION_COOKIE } from './helpers.js';

const app = new Hono()
    .on(['GET', 'POST'], '/auth/*', (c) => auth.handler(c.req.raw))
    .route('/sync', syncRoutes)
    .route('/v1', v1ItemsRoutes);

const TS = '2026-02-01T00:00:00.000Z';
const REV = 41;
const USER = 'rev-floor-user';

/** One schema-valid row per synced collection, as a later build would store it: with a revision. */
const REVISIONED_ROWS = {
    items: { _id: 'i1', user: USER, status: 'inbox', title: 'Item', createdTs: TS, updatedTs: TS, rev: REV },
    routines: {
        _id: 'r1',
        user: USER,
        title: 'Routine',
        routineType: 'nextAction',
        rrule: 'FREQ=DAILY',
        template: {},
        active: true,
        createdTs: TS,
        updatedTs: TS,
        rev: REV,
    },
    people: { _id: 'p1', user: USER, name: 'Ada', createdTs: TS, updatedTs: TS, rev: REV },
    workContexts: { _id: 'w1', user: USER, name: 'Phone', createdTs: TS, updatedTs: TS, rev: REV },
    reviewInboxes: { _id: 'ri1', user: USER, name: 'Mail', order: 1, createdTs: TS, updatedTs: TS, rev: REV },
    itemBriefs: {
        _id: 'i1',
        user: USER,
        itemId: 'i1',
        text: 'Brief',
        origin: 'user',
        sourceHash: 'h',
        generatedTs: TS,
        createdTs: TS,
        updatedTs: TS,
        rev: REV,
    },
    claudeAsks: {
        _id: 'a1',
        user: USER,
        itemId: 'i1',
        prompt: 'Do it',
        sessionId: 's',
        sessionUrl: 'https://claude.ai/code/s',
        createdTs: TS,
        updatedTs: TS,
        rev: REV,
    },
} as const;

const SNAPSHOT_SCHEMAS = {
    items: ItemSnapshotSchema,
    routines: RoutineSnapshotSchema,
    people: PersonSnapshotSchema,
    workContexts: WorkContextSnapshotSchema,
    reviewInboxes: ReviewInboxSnapshotSchema,
    itemBriefs: ItemBriefSnapshotSchema,
    claudeAsks: ClaudeAskSnapshotSchema,
};

type SyncedCollection = keyof typeof REVISIONED_ROWS;
const COLLECTIONS = Object.keys(REVISIONED_ROWS) as SyncedCollection[];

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
    const collections = ['user', 'session', 'account', 'verification', 'operations', 'apiTokens', 'deviceSyncState', 'deviceUsers', ...COLLECTIONS];
    await Promise.all(collections.map((name) => db.collection(name).deleteMany({})));
    __resetDefaultStoreForTests();
    process.env.SYNC_CURSOR_HOLDBACK_SECONDS = '0';
});

async function newCaller(): Promise<Caller> {
    const { sessionCookie } = await oauthLogin(app, 'google');
    if (!sessionCookie) throw new Error('expected a session cookie');
    const res = await app.fetch(new Request('http://localhost:4000/auth/get-session', { headers: { Cookie: `${SESSION_COOKIE}=${sessionCookie}` } }));
    const { user } = (await res.json()) as { user: { id: string } };
    const { plaintext } = await issueApiToken(user.id, 'rev-floor-test', ['items.read', 'items.write']);
    return { userId: user.id, sessionCookie, token: plaintext };
}

/** The seven revisioned rows, stored under `userId`. */
async function storeRevisionedRows(userId: string) {
    await Promise.all(COLLECTIONS.map((name) => db.collection<{ _id: string; user: string }>(name).insertOne({ ...REVISIONED_ROWS[name], user: userId })));
}

const sessionGet = (caller: Caller, path: string) =>
    authenticatedRequest(app, { method: 'GET', path: namingAccount(path, caller.userId), sessionCookie: caller.sessionCookie });

describe('a snapshot that carries rev', () => {
    it.each(COLLECTIONS)('passes the strict op schema of %s, as a stored row read back by the server does', (name) => {
        const { rev: _withoutIt, ...plain } = REVISIONED_ROWS[name];
        expect(SNAPSHOT_SCHEMAS[name].safeParse(plain).success).toBe(true);
        expect(SNAPSHOT_SCHEMAS[name].safeParse(REVISIONED_ROWS[name]).success).toBe(true);
    });

    it('is accepted by /sync/push, and the value a device sent is not stored', async () => {
        const caller = await newCaller();
        const item = { ...REVISIONED_ROWS.items, _id: randomUUID(), user: caller.userId, updatedTs: dayjs().toISOString() };
        const op = { entityType: 'item', entityId: item._id, opType: 'create', queuedAt: dayjs().toISOString(), snapshot: item };

        const res = await authenticatedRequest(app, {
            method: 'POST',
            path: '/sync/push',
            sessionCookie: caller.sessionCookie,
            body: { deviceId: 'rev-device', ops: [op] },
        });

        expect(res.status).toBe(200);
        const stored = await db.collection<ItemInterface>('items').findOne({ _id: item._id });
        expect(stored).toMatchObject({ title: 'Item' });
        expect(stored).not.toHaveProperty('rev');
    });
});

describe('rows and op snapshots stored with rev', () => {
    it('bootstrap hands out the rows of every synced collection without it', async () => {
        const caller = await newCaller();
        await storeRevisionedRows(caller.userId);

        const res = await sessionGet(caller, '/sync/bootstrap');
        const body = (await res.json()) as Record<SyncedCollection, object[]>;

        expect(res.status).toBe(200);
        expect(COLLECTIONS.map((name) => [name, body[name].length])).toEqual(COLLECTIONS.map((name) => [name, 1]));
        expect(COLLECTIONS.filter((name) => body[name].some((row) => 'rev' in row))).toEqual([]);
    });

    it('pull hands out the op snapshots without it', async () => {
        const caller = await newCaller();
        const snapshot = { ...REVISIONED_ROWS.people, user: caller.userId };
        await recordOperation(caller.userId, { entityType: 'person', entityId: snapshot._id, snapshot, opType: 'update', now: TS });

        const res = await sessionGet(caller, '/sync/pull?since=1970-01-01T00:00:00.000Z');
        const { ops } = (await res.json()) as { ops: OperationInterface[] };

        expect(ops).toHaveLength(1);
        expect(ops[0]?.snapshot).toMatchObject({ name: 'Ada' });
        expect(ops[0]?.snapshot).not.toHaveProperty('rev');
    });

    it('an item edit through /v1 succeeds on a row that has one', async () => {
        const caller = await newCaller();
        const stored = { ...REVISIONED_ROWS.items, _id: randomUUID(), user: caller.userId };
        await db.collection<{ _id: string }>('items').insertOne(stored);

        const res = await app.fetch(
            new Request(`http://localhost:4000/v1/items/${stored._id}`, {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${caller.token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ title: 'Renamed through the API' }),
            }),
        );

        expect(res.status).toBe(200);
        expect(await res.json()).not.toHaveProperty('rev');
        expect(await db.collection<ItemInterface>('items').findOne({ _id: stored._id })).toMatchObject({ title: 'Renamed through the API' });
    });
});

describe('what a device may hold', () => {
    it('is a row without rev, whatever the collection', () => {
        expect(COLLECTIONS.filter((name) => 'rev' in rowForDevice(REVISIONED_ROWS[name]))).toEqual([]);
        expect(rowForDevice(REVISIONED_ROWS.people)).toMatchObject({ name: 'Ada', updatedTs: TS });
    });

    it('is an op whose snapshot and pre-detach row have none', () => {
        const forDevice = opForDevice({ snapshot: REVISIONED_ROWS.items as ItemInterface, detachedCalendar: REVISIONED_ROWS.items as ItemInterface });
        expect(forDevice.snapshot).not.toHaveProperty('rev');
        expect(forDevice.detachedCalendar).not.toHaveProperty('rev');
    });
});
