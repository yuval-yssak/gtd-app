// The replica check's server half (docs/plans/sync-convergence.md § 4.6, Phase 1): the fingerprint a
// device compares itself against, the ids behind a differing bucket, the rows a repair needs, and
// the report of what was repaired.
import dayjs from 'dayjs';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bucketOf, type DigestEntry, digestOf } from '../lib/replicaDigest.js';
import { auth, closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import {
    DIGEST_ROWS_BUCKETS_MAX,
    DRIFT_LOG_ENTRY_MAX_BYTES,
    type DriftReportRow,
    REPORT_ROWS_MAX,
    ROW_REFS_MAX,
    syncReplicaRoutes,
} from '../routes/syncReplica.js';
import { type DeviceSyncStateInterface, deviceSyncStateId, type ItemBriefInterface, type ItemInterface, type RoutineInterface } from '../types/entities.js';
import { authenticatedRequest, oauthLogin, sessionUserId } from './helpers.js';

const app = new Hono().on(['GET', 'POST'], '/auth/*', (c) => auth.handler(c.req.raw)).route('/sync', syncReplicaRoutes);

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    await closeDataAccess();
});

const CLEARED = [
    'user',
    'session',
    'account',
    'verification',
    'items',
    'routines',
    'people',
    'workContexts',
    'reviewInboxes',
    'itemBriefs',
    'claudeAsks',
    'deviceSyncState',
];

beforeEach(async () => {
    await Promise.all(CLEARED.map((name) => db.collection(name).deleteMany({})));
    vi.restoreAllMocks();
});

// ─── Fixtures ───────────────────────────────────────────────────────────────

async function login(who: 'alice' | 'bob' = 'alice') {
    const { sessionCookie } =
        who === 'alice' ? await oauthLogin(app, 'google') : await oauthLogin(app, 'github', { email: 'bob@example.com', login: 'bob-gh' });
    if (!sessionCookie) throw new Error('login returned no session cookie');
    return { sessionCookie, userId: await sessionUserId(app, sessionCookie) };
}

const TS = '2026-12-01T10:00:00.000Z';

function itemRow(user: string, _id: string, overrides: Partial<ItemInterface> = {}): ItemInterface {
    return { _id, user, status: 'inbox', title: `Private title of ${_id}`, createdTs: TS, updatedTs: TS, ...overrides };
}

async function seedItems(rows: ItemInterface[]) {
    await db.collection<ItemInterface>('items').insertMany(rows);
}

async function seedRoutine(user: string, _id: string, updatedTs = TS) {
    // Cast: only the fields the check reads matter here.
    await db.collection<RoutineInterface>('routines').insertOne({ _id, user, title: 'Private routine', createdTs: TS, updatedTs } as RoutineInterface);
}

async function seedBrief(user: string, itemId: string, updatedTs = TS) {
    await db.collection<ItemBriefInterface>('itemBriefs').insertOne({
        _id: itemId,
        user,
        itemId,
        text: 'Private brief',
        origin: 'user',
        sourceHash: 'h',
        generatedTs: TS,
        createdTs: TS,
        updatedTs,
    } as ItemBriefInterface);
}

async function registerDevice(deviceId: string, userId: string, extra: Partial<DeviceSyncStateInterface> = {}) {
    await db.collection<DeviceSyncStateInterface>('deviceSyncState').insertOne({
        _id: deviceSyncStateId(deviceId, userId),
        deviceId,
        user: userId,
        lastSyncedTs: dayjs(0).toISOString(),
        lastSyncedId: '',
        lastSeenTs: TS,
        ...extra,
    });
}

const deviceRow = (deviceId: string, userId: string) =>
    db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: deviceSyncStateId(deviceId, userId) });

interface DigestQuery {
    expectUserId?: string | null;
    types?: string | null;
    deviceId?: string;
    localDigest?: string;
}

function getDigest(sessionCookie: string, userId: string, query: DigestQuery = {}) {
    const params = new URLSearchParams();
    const expectUserId = query.expectUserId === undefined ? userId : query.expectUserId;
    const types = query.types === undefined ? 'item,routine,person,workContext,reviewInbox,itemBrief,claudeAsk' : query.types;
    if (expectUserId !== null) params.set('expectUserId', expectUserId);
    if (types !== null) params.set('types', types);
    if (query.deviceId) params.set('deviceId', query.deviceId);
    if (query.localDigest) params.set('localDigest', query.localDigest);
    return authenticatedRequest(app, { method: 'GET', path: `/sync/digest?${params}`, sessionCookie });
}

const post = (sessionCookie: string, path: string, body: unknown) => authenticatedRequest(app, { method: 'POST', path, sessionCookie, body });

const entry = (entityType: string, entityId: string, version = TS): DigestEntry => ({ entityType, entityId, version });

const ALL_TYPES = ['item', 'routine', 'person', 'workContext', 'reviewInbox', 'itemBrief', 'claudeAsk'];

// ─── GET /sync/digest ───────────────────────────────────────────────────────

describe('GET /sync/digest', () => {
    it('answers the fingerprint of every row the account owns, and of no one else’s', async () => {
        const alice = await login();
        const bob = await login('bob');
        await seedItems([
            itemRow(alice.userId, 'item-1'),
            itemRow(alice.userId, 'item-2', { updatedTs: '2026-12-02T00:00:00.000Z' }),
            itemRow(bob.userId, 'item-of-bob'),
        ]);
        await seedRoutine(alice.userId, 'routine-1');
        await seedBrief(alice.userId, 'item-1');

        const res = await getDigest(alice.sessionCookie, alice.userId);

        expect(res.status).toBe(200);
        const expected = digestOf([
            entry('item', 'item-1'),
            entry('item', 'item-2', '2026-12-02T00:00:00.000Z'),
            entry('routine', 'routine-1'),
            entry('itemBrief', 'item-1'),
        ]);
        expect(await res.json()).toEqual({ ...expected, types: ALL_TYPES, matched: false });
    });

    it('covers only the entity types the device asked for, and says which of them it knows', async () => {
        const { sessionCookie, userId } = await login();
        await seedItems([itemRow(userId, 'item-1')]);
        await seedRoutine(userId, 'routine-1');

        const res = await getDigest(sessionCookie, userId, { types: 'item,entityFromTheFuture' });

        expect(await res.json()).toEqual({ ...digestOf([entry('item', 'item-1')]), types: ['item'], matched: false });
    });

    it('a row without updatedTs is fingerprinted with an empty version instead of failing', async () => {
        const { sessionCookie, userId } = await login();
        // Cast: rows this old predate the field; the collection has no schema.
        await db.collection('people').insertOne({ _id: 'person-legacy', user: userId, name: 'Private name' } as never);

        const res = await getDigest(sessionCookie, userId, { types: 'person' });

        expect(((await res.json()) as { buckets: unknown }).buckets).toEqual(digestOf([entry('person', 'person-legacy', '')]).buckets);
    });

    it('carries no row content', async () => {
        const { sessionCookie, userId } = await login();
        await seedItems([itemRow(userId, 'item-1')]);

        const body = await (await getDigest(sessionCookie, userId)).text();

        expect(body).not.toContain('Private');
    });

    it.each([
        ['no expectUserId', { expectUserId: null }, 400],
        ['an empty expectUserId', { expectUserId: '' }, 400],
        ['no types', { types: null }, 400],
        ['an empty types list', { types: '' }, 400],
        ['more types than any build has', { types: Array.from({ length: 33 }, (_, index) => `t${index}`).join(',') }, 400],
        ['a local digest that is not a fingerprint', { localDigest: 'DROP TABLE' }, 400],
    ] as const)('refuses a request with %s', async (_name, query, status) => {
        const { sessionCookie, userId } = await login();

        expect((await getDigest(sessionCookie, userId, query)).status).toBe(status);
    });

    it('refuses an account that is not signed in on this device, before reading anything', async () => {
        const alice = await login();
        const bob = await login('bob');
        await registerDevice('dev-1', bob.userId);

        const res = await getDigest(alice.sessionCookie, alice.userId, { expectUserId: bob.userId, deviceId: 'dev-1', localDigest: digestOf([]).digest });

        expect(res.status).toBe(412);
        expect(await res.json()).toEqual({ error: 'session_user_mismatch' });
        expect((await deviceRow('dev-1', bob.userId))?.lastVerifiedTs).toBeUndefined();
    });

    it('serves another account signed in on this device, like a pull', async () => {
        const alice = await login();
        const bob = await login('bob');
        await seedItems([itemRow(bob.userId, 'item-of-bob')]);
        vi.spyOn(auth.api, 'listDeviceSessions').mockResolvedValueOnce([{ user: { id: alice.userId } }, { user: { id: bob.userId } }] as never);

        const res = await getDigest(alice.sessionCookie, alice.userId, { expectUserId: bob.userId, types: 'item' });

        expect(res.status).toBe(200);
        expect(((await res.json()) as { rowCount: number }).rowCount).toBe(1);
    });

    it('refuses a device id longer than any device has, before reading anything', async () => {
        const { sessionCookie, userId } = await login();

        const res = await getDigest(sessionCookie, userId, { deviceId: 'd'.repeat(129) });

        expect(res.status).toBe(400);
    });

    it('is refused without a session', async () => {
        const res = await app.fetch(new Request('http://localhost:4000/sync/digest?expectUserId=x&types=item'));

        expect(res.status).toBe(401);
    });

    describe('recording that a device matched', () => {
        it('stamps lastVerifiedTs on the device row when the device’s own digest equals the server’s', async () => {
            const { sessionCookie, userId } = await login();
            await seedItems([itemRow(userId, 'item-1')]);
            await registerDevice('dev-1', userId);
            const localDigest = digestOf([entry('item', 'item-1')]).digest;

            const res = await getDigest(sessionCookie, userId, { deviceId: 'dev-1', localDigest });

            expect(((await res.json()) as { matched: boolean }).matched).toBe(true);
            const row = await deviceRow('dev-1', userId);
            expect(dayjs(row?.lastVerifiedTs).isAfter(dayjs().subtract(1, 'minute'))).toBe(true);
            expect(row?.rowsRepaired).toBeUndefined();
        });

        it('leaves the device row alone when the digests differ', async () => {
            const { sessionCookie, userId } = await login();
            await seedItems([itemRow(userId, 'item-1')]);
            await registerDevice('dev-1', userId);

            const res = await getDigest(sessionCookie, userId, { deviceId: 'dev-1', localDigest: digestOf([]).digest });

            expect(((await res.json()) as { matched: boolean }).matched).toBe(false);
            expect((await deviceRow('dev-1', userId))?.lastVerifiedTs).toBeUndefined();
        });

        it('never creates a device row: bootstrap is the only door', async () => {
            const { sessionCookie, userId } = await login();

            await getDigest(sessionCookie, userId, { deviceId: 'dev-unregistered', localDigest: digestOf([]).digest });

            expect(await deviceRow('dev-unregistered', userId)).toBeNull();
        });
    });
});

// ─── POST /sync/digest/rows ─────────────────────────────────────────────────

describe('POST /sync/digest/rows', () => {
    const listRows = (sessionCookie: string, body: unknown) => post(sessionCookie, '/sync/digest/rows', body);

    it('lists id and version of the rows in the named buckets, and nothing else about them', async () => {
        const { sessionCookie, userId } = await login();
        await seedItems([itemRow(userId, 'item-1'), itemRow(userId, 'item-2')]);
        await seedBrief(userId, 'item-1', '2026-12-03T00:00:00.000Z');

        const res = await listRows(sessionCookie, { expectUserId: userId, types: ALL_TYPES, buckets: [bucketOf('item-1')] });

        expect(res.status).toBe(200);
        const { rows } = (await res.json()) as { rows: DigestEntry[] };
        expect(rows).toHaveLength(2);
        expect(rows).toEqual(expect.arrayContaining([entry('item', 'item-1'), entry('itemBrief', 'item-1', '2026-12-03T00:00:00.000Z')]));
    });

    it('lists nothing of another account', async () => {
        const alice = await login();
        const bob = await login('bob');
        await seedItems([itemRow(bob.userId, 'item-1')]);

        const res = await listRows(alice.sessionCookie, { expectUserId: alice.userId, types: ['item'], buckets: [bucketOf('item-1')] });

        expect(await res.json()).toEqual({ rows: [] });
    });

    it.each([
        ['no buckets', { buckets: [] }],
        ['more buckets than one request may name', { buckets: Array.from({ length: DIGEST_ROWS_BUCKETS_MAX + 1 }, (_, index) => index) }],
        ['a bucket that does not exist', { buckets: [256] }],
        ['a negative bucket', { buckets: [-1] }],
        ['a fractional bucket', { buckets: [1.5] }],
        ['buckets that are not numbers', { buckets: ['1'] }],
        ['buckets that are not a list', { buckets: 'all' }],
        ['no types', { types: undefined }],
        ['types that are not strings', { types: [1] }],
        ['no account named', { expectUserId: undefined }],
    ])('refuses %s', async (_name, override) => {
        const { sessionCookie, userId } = await login();

        const res = await listRows(sessionCookie, { expectUserId: userId, types: ['item'], buckets: [1], ...override });

        expect(res.status).toBe(400);
    });

    it('refuses a body that is not JSON', async () => {
        const { sessionCookie } = await login();

        expect((await listRows(sessionCookie, 'not json')).status).toBe(400);
    });

    it('refuses an account that is not signed in on this device', async () => {
        const alice = await login();
        const bob = await login('bob');

        const res = await listRows(alice.sessionCookie, { expectUserId: bob.userId, types: ['item'], buckets: [1] });

        expect(res.status).toBe(412);
    });
});

// ─── POST /sync/rows ────────────────────────────────────────────────────────

describe('POST /sync/rows', () => {
    const fetchRows = (sessionCookie: string, body: unknown) => post(sessionCookie, '/sync/rows', body);

    it('answers the current rows and names the ones that are not there', async () => {
        const { sessionCookie, userId } = await login();
        await seedItems([itemRow(userId, 'item-1')]);
        await seedRoutine(userId, 'routine-1');

        const res = await fetchRows(sessionCookie, {
            expectUserId: userId,
            refs: [
                { entityType: 'item', entityId: 'item-1' },
                { entityType: 'item', entityId: 'item-gone' },
                { entityType: 'routine', entityId: 'routine-1' },
            ],
        });

        expect(res.status).toBe(200);
        const body = (await res.json()) as { rows: { entityType: string; row: { _id: string } }[]; absent: unknown[] };
        expect(body.rows.map(({ entityType, row }) => `${entityType}:${row._id}`).sort()).toEqual(['item:item-1', 'routine:routine-1']);
        expect(body.absent).toEqual([{ entityType: 'item', entityId: 'item-gone' }]);
    });

    it('answers a row exactly as bootstrap would: whole, minus the fields no device may hold', async () => {
        const { sessionCookie, userId } = await login();
        const stored = itemRow(userId, 'item-1', { notes: 'Private notes', notesEditedTs: TS, lastPushedToGCalTs: TS });
        await seedItems([stored]);

        const res = await fetchRows(sessionCookie, { expectUserId: userId, refs: [{ entityType: 'item', entityId: 'item-1' }] });

        const { notesEditedTs: _hidden, ...asDeviceHoldsIt } = stored;
        expect(((await res.json()) as { rows: { row: unknown }[] }).rows.map(({ row }) => row)).toEqual([asDeviceHoldsIt]);
    });

    it('reports another account’s row as absent, never its content', async () => {
        const alice = await login();
        const bob = await login('bob');
        await seedItems([itemRow(bob.userId, 'item-of-bob')]);

        const res = await fetchRows(alice.sessionCookie, { expectUserId: alice.userId, refs: [{ entityType: 'item', entityId: 'item-of-bob' }] });

        expect(await res.json()).toEqual({ rows: [], absent: [{ entityType: 'item', entityId: 'item-of-bob' }] });
    });

    it.each([
        ['no refs', { refs: [] }],
        [
            'more refs than one request may name',
            { refs: Array.from({ length: ROW_REFS_MAX + 1 }, (_, index) => ({ entityType: 'item', entityId: `i${index}` })) },
        ],
        ['an entity type it does not know', { refs: [{ entityType: 'entityFromTheFuture', entityId: 'x' }] }],
        ['an empty id', { refs: [{ entityType: 'item', entityId: '' }] }],
        ['an id longer than any id', { refs: [{ entityType: 'item', entityId: 'x'.repeat(257) }] }],
        ['an id that is not a string', { refs: [{ entityType: 'item', entityId: { $ne: '' } }] }],
        ['refs that are not a list', { refs: { entityType: 'item', entityId: 'x' } }],
        ['no account named', { expectUserId: '' }],
    ])('refuses %s', async (_name, override) => {
        const { sessionCookie, userId } = await login();

        const res = await fetchRows(sessionCookie, { expectUserId: userId, refs: [{ entityType: 'item', entityId: 'x' }], ...override });

        expect(res.status).toBe(400);
    });

    it('refuses an account that is not signed in on this device', async () => {
        const alice = await login();
        const bob = await login('bob');
        await seedItems([itemRow(bob.userId, 'item-of-bob')]);

        const res = await fetchRows(alice.sessionCookie, { expectUserId: bob.userId, refs: [{ entityType: 'item', entityId: 'item-of-bob' }] });

        expect(res.status).toBe(412);
    });
});

// ─── POST /sync/digest/report ───────────────────────────────────────────────

describe('POST /sync/digest/report', () => {
    const report = (sessionCookie: string, body: unknown) => post(sessionCookie, '/sync/digest/report', body);

    const repairedRow = (entityId: string, overrides: Partial<DriftReportRow> = {}): DriftReportRow => ({
        entityType: 'item',
        entityId,
        kind: 'stale',
        localVersion: '2026-11-10T08:30:47.000Z',
        serverVersion: '2026-11-10T12:37:04.000Z',
        result: 'repaired',
        ...overrides,
    });

    interface DriftLine {
        severity: 'ERROR' | 'INFO';
        message: string;
        rows?: unknown[];
        rowsNotLogged?: number;
        counts?: Record<string, number>;
        deviceId?: string;
        reportsNotLogged?: number;
    }

    /** What Cloud Logging would read off one console call: a single line that is a JSON object, or nothing. */
    function renderedEntry(call: unknown[]): DriftLine[] {
        const [line, ...rest] = call;
        if (typeof line !== 'string' || !line.startsWith('{"severity"')) {
            return [];
        }
        // One argument, one line: anything else is split into several log entries, or not parsed at all.
        expect(rest).toEqual([]);
        expect(line).not.toContain('\n');
        const parsed = JSON.parse(line) as DriftLine;
        return parsed.message.startsWith('[sync-drift]') ? [parsed] : [];
    }

    /** The `[sync-drift]` entries a report logged, as rendered, by severity. */
    function driftLines(spies: { error: ReturnType<typeof vi.spyOn>; log: ReturnType<typeof vi.spyOn> }) {
        const entries = [...spies.error.mock.calls, ...spies.log.mock.calls].flatMap(renderedEntry);
        return {
            errors: entries.filter((entry) => entry.severity === 'ERROR'),
            logs: entries.filter((entry) => entry.severity === 'INFO'),
        };
    }

    const spyOnConsole = () => ({ error: vi.spyOn(console, 'error').mockImplementation(() => {}), log: vi.spyOn(console, 'log').mockImplementation(() => {}) });

    it('logs the repair as one error entry with ids, versions and the build — and adds it to the device’s count', async () => {
        const { sessionCookie, userId } = await login();
        await registerDevice('dev-1', userId, { lastVerifiedTs: TS });
        const spies = spyOnConsole();

        const res = await report(sessionCookie, {
            expectUserId: userId,
            deviceId: 'dev-1',
            appVersion: 'abc1234',
            outcome: 'healed',
            rows: [repairedRow('item-1'), repairedRow('item-2', { kind: 'extra', serverVersion: undefined })],
        });

        expect(res.status).toBe(200);
        const { errors, logs } = driftLines(spies);
        expect(logs).toEqual([]);
        expect(errors).toEqual([
            {
                severity: 'ERROR',
                message: '[sync-drift] a device held rows that differed from the server',
                userId,
                deviceId: 'dev-1',
                appVersion: 'abc1234',
                outcome: 'healed',
                isBeforeFirstMatch: false,
                counts: { stale: 1, ahead: 0, missing: 0, extra: 1 },
                repaired: 2,
                rowsOmitted: 0,
                rowsNotCompared: 0,
                reportsNotLogged: 0,
                rows: [
                    repairedRow('item-1'),
                    { entityType: 'item', entityId: 'item-2', kind: 'extra', localVersion: '2026-11-10T08:30:47.000Z', result: 'repaired' },
                ],
            },
        ]);
        const row = await deviceRow('dev-1', userId);
        expect(row?.rowsRepaired).toBe(2);
        expect(dayjs(row?.lastRepairTs).isAfter(dayjs().subtract(1, 'minute'))).toBe(true);
        expect(dayjs(row?.lastVerifiedTs).isAfter(dayjs().subtract(1, 'minute'))).toBe(true);
    });

    // console.error with an object prints 100 array elements and one line per row: the 101st row
    // would be lost, and every line a separate log entry. The entry is one line, whatever its size.
    it('logs a full report whole, on one line, inside the size one log entry may have', async () => {
        const { sessionCookie, userId } = await login();
        await registerDevice('dev-1', userId, { lastVerifiedTs: TS });
        const spies = spyOnConsole();
        const rows = Array.from({ length: REPORT_ROWS_MAX }, (_, index) => repairedRow(`item-${index}`));

        await report(sessionCookie, { expectUserId: userId, deviceId: 'dev-1', outcome: 'healed', rows });

        const [entry] = driftLines(spies).errors;
        if (!entry) throw new Error('expected one drift entry');
        expect(entry.rows).toHaveLength(REPORT_ROWS_MAX);
        expect(entry.rowsNotLogged).toBeUndefined();
        expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThanOrEqual(DRIFT_LOG_ENTRY_MAX_BYTES);
    });

    it('cuts the rows, and says how many, when the longest ids allowed would overflow one entry', async () => {
        const { sessionCookie, userId } = await login();
        await registerDevice('dev-1', userId, { lastVerifiedTs: TS });
        const spies = spyOnConsole();
        const longId = (index: number) => `${index}-`.padEnd(256, 'x');
        const rows = Array.from({ length: REPORT_ROWS_MAX }, (_, index) => repairedRow(longId(index), { localVersion: 'v'.repeat(64) }));

        await report(sessionCookie, { expectUserId: userId, deviceId: 'dev-1', outcome: 'healed', rows });

        const [call] = spies.error.mock.calls.filter(([line]) => typeof line === 'string' && line.includes('[sync-drift]'));
        const [entry] = driftLines(spies).errors;
        if (!entry || !call) throw new Error('expected one drift entry');
        expect(Buffer.byteLength(String(call[0]))).toBeLessThanOrEqual(DRIFT_LOG_ENTRY_MAX_BYTES);
        const logged = entry.rows ?? [];
        expect(logged.length).toBeGreaterThan(0);
        expect(entry.rowsNotLogged).toBe(REPORT_ROWS_MAX - logged.length);
        expect(entry.counts).toEqual({ stale: REPORT_ROWS_MAX, ahead: 0, missing: 0, extra: 0 });
    });

    it('adds to the count on every report', async () => {
        const { sessionCookie, userId } = await login();
        await registerDevice('dev-1', userId, { lastVerifiedTs: TS, rowsRepaired: 5 });
        spyOnConsole();

        await report(sessionCookie, { expectUserId: userId, deviceId: 'dev-1', outcome: 'healed', rows: [repairedRow('item-1')] });

        expect((await deviceRow('dev-1', userId))?.rowsRepaired).toBe(6);
    });

    // Expected drift: a device meeting the check brings whatever it collected before the check
    // existed. Until it has matched once this is logged for the record, not as an error to act on.
    describe('a device that has never matched', () => {
        const healed = (sessionCookie: string, userId: string) =>
            report(sessionCookie, { expectUserId: userId, deviceId: 'dev-1', outcome: 'unresolved', rows: [repairedRow('item-1')] });

        it('its first report is information, not an error', async () => {
            const { sessionCookie, userId } = await login();
            await registerDevice('dev-1', userId);
            const spies = spyOnConsole();

            await healed(sessionCookie, userId);

            const { errors, logs } = driftLines(spies);
            expect(errors).toEqual([]);
            expect(logs).toMatchObject([
                { severity: 'INFO', message: '[sync-drift] a device that has not matched yet found rows that differed', isBeforeFirstMatch: true, repaired: 1 },
            ]);
        });

        // A badly drifted device is repaired over several checks: each of them is still the first clean-up.
        it('so is every later report, until it has matched', async () => {
            const { sessionCookie, userId } = await login();
            const firstReport = dayjs().subtract(2, 'day').toISOString();
            await registerDevice('dev-1', userId, { firstCheckReportTs: firstReport, lastCheckReportTs: dayjs().subtract(1, 'hour').toISOString() });
            const spies = spyOnConsole();

            await healed(sessionCookie, userId);

            expect(driftLines(spies)).toMatchObject({ errors: [], logs: [{ isBeforeFirstMatch: true }] });
            expect((await deviceRow('dev-1', userId))?.firstCheckReportTs).toBe(firstReport);
        });

        it('remembers when it first reported', async () => {
            const { sessionCookie, userId } = await login();
            await registerDevice('dev-1', userId);
            spyOnConsole();

            await healed(sessionCookie, userId);

            expect(dayjs((await deviceRow('dev-1', userId))?.firstCheckReportTs).isAfter(dayjs().subtract(1, 'minute'))).toBe(true);
        });

        it('is an error once it has gone a week without ever matching', async () => {
            const { sessionCookie, userId } = await login();
            await registerDevice('dev-1', userId, { firstCheckReportTs: dayjs().subtract(8, 'day').toISOString() });
            const spies = spyOnConsole();

            await healed(sessionCookie, userId);

            expect(driftLines(spies)).toMatchObject({ errors: [{ isBeforeFirstMatch: false }], logs: [] });
        });

        it('is an error at once when a repair does not stick', async () => {
            const { sessionCookie, userId } = await login();
            await registerDevice('dev-1', userId);
            const spies = spyOnConsole();

            await report(sessionCookie, {
                expectUserId: userId,
                deviceId: 'dev-1',
                outcome: 'unresolved',
                rows: [repairedRow('item-1', { result: 'notSticking' })],
            });

            expect(driftLines(spies).errors).toHaveLength(1);
        });
    });

    describe('a device that reports again and again', () => {
        const drift = (sessionCookie: string, userId: string, entityId: string) =>
            report(sessionCookie, { expectUserId: userId, deviceId: 'dev-1', outcome: 'healed', rows: [repairedRow(entityId)] });

        it('is logged once a minute: the reports in between are answered, counted and not logged', async () => {
            const { sessionCookie, userId } = await login();
            await registerDevice('dev-1', userId, { lastVerifiedTs: TS });
            const spies = spyOnConsole();

            const answers = [
                await drift(sessionCookie, userId, 'item-1'),
                await drift(sessionCookie, userId, 'item-2'),
                await drift(sessionCookie, userId, 'item-3'),
            ];

            expect(answers.map((res) => res.status)).toEqual([200, 200, 200]);
            expect(driftLines(spies).errors).toHaveLength(1);
            const row = await deviceRow('dev-1', userId);
            expect(row?.driftReportsNotLogged).toBe(2);
            // The repairs themselves are still counted.
            expect(row?.rowsRepaired).toBe(3);
        });

        it('the next logged report says how many went unlogged, and starts the count again', async () => {
            const { sessionCookie, userId } = await login();
            const earlier = dayjs().subtract(2, 'minute').toISOString();
            await registerDevice('dev-1', userId, { lastVerifiedTs: TS, lastDriftLogTs: earlier, driftReportsNotLogged: 4 });
            const spies = spyOnConsole();

            await drift(sessionCookie, userId, 'item-1');

            expect(driftLines(spies).errors).toMatchObject([{ reportsNotLogged: 4 }]);
            expect((await deviceRow('dev-1', userId))?.driftReportsNotLogged).toBe(0);
        });

        it('ten at the same moment: one is logged and the other nine are counted, none lost', async () => {
            const { sessionCookie, userId } = await login();
            await registerDevice('dev-1', userId, { lastVerifiedTs: TS });
            const spies = spyOnConsole();

            const answers = await Promise.all(Array.from({ length: 10 }, () => drift(sessionCookie, userId, 'item-1')));

            expect(answers.map((res) => res.status)).toEqual(Array.from({ length: 10 }, () => 200));
            expect(driftLines(spies).errors).toHaveLength(1);
            expect((await deviceRow('dev-1', userId))?.driftReportsNotLogged).toBe(9);
        });

        // "The same row repaired three times and left" is the one report that must not be lost
        // behind an ordinary one: it has its own line a minute.
        describe('a repair that does not stick', () => {
            const notSticking = (sessionCookie: string, userId: string) =>
                report(sessionCookie, {
                    expectUserId: userId,
                    deviceId: 'dev-1',
                    outcome: 'unresolved',
                    rows: [repairedRow('item-9', { result: 'notSticking' })],
                });

            it('is logged although an ordinary report was logged a moment ago', async () => {
                const { sessionCookie, userId } = await login();
                await registerDevice('dev-1', userId, { lastVerifiedTs: TS });
                const spies = spyOnConsole();

                await drift(sessionCookie, userId, 'item-1');
                await notSticking(sessionCookie, userId);

                expect(driftLines(spies).errors).toMatchObject([{ outcome: 'healed' }, { outcome: 'unresolved' }]);
            });

            it('is itself logged once a minute, and does not take the ordinary report’s line', async () => {
                const { sessionCookie, userId } = await login();
                await registerDevice('dev-1', userId, { lastVerifiedTs: TS });
                const spies = spyOnConsole();

                await notSticking(sessionCookie, userId);
                await notSticking(sessionCookie, userId);
                await drift(sessionCookie, userId, 'item-1');

                // The second one was counted, and the next line of the device says so.
                expect(driftLines(spies).errors).toMatchObject([{ outcome: 'unresolved' }, { outcome: 'healed', reportsNotLogged: 1 }]);
            });
        });

        // An ordinary report and a not-sticking one claim different lines, so both are logged at the
        // same moment — and each must not report the same unlogged reports as the other.
        it('an ordinary and a not-sticking report at the same moment share out the unlogged count: none counted twice', async () => {
            const { sessionCookie, userId } = await login();
            const deviceIds = Array.from({ length: 12 }, (_, index) => `dev-race-${index}`);
            await Promise.all(deviceIds.map((deviceId) => registerDevice(deviceId, userId, { lastVerifiedTs: TS, driftReportsNotLogged: 5 })));
            const spies = spyOnConsole();
            const reportOf = (deviceId: string, outcome: 'healed' | 'unresolved') =>
                report(sessionCookie, {
                    expectUserId: userId,
                    deviceId,
                    outcome,
                    rows: [repairedRow('item-1', outcome === 'healed' ? {} : { result: 'notSticking' })],
                });

            await Promise.all(deviceIds.flatMap((deviceId) => [reportOf(deviceId, 'healed'), reportOf(deviceId, 'unresolved')]));

            const printedFor = (deviceId: string) =>
                driftLines(spies)
                    .errors.filter((line) => line.deviceId === deviceId)
                    .reduce((sum, line) => sum + (line.reportsNotLogged ?? 0), 0);
            expect(deviceIds.map(printedFor)).toEqual(deviceIds.map(() => 5));
            const stored = await Promise.all(deviceIds.map(async (deviceId) => (await deviceRow(deviceId, userId))?.driftReportsNotLogged));
            expect(stored).toEqual(deviceIds.map(() => 0));
        });

        // A clean check stamps the device row moments before the report of the same check arrives.
        it('a match recorded a moment ago does not silence the report that follows it', async () => {
            const { sessionCookie, userId } = await login();
            await registerDevice('dev-1', userId, { lastVerifiedTs: dayjs().toISOString(), lastCheckReportTs: dayjs().toISOString() });
            const spies = spyOnConsole();

            await drift(sessionCookie, userId, 'item-1');

            expect(driftLines(spies).errors).toHaveLength(1);
        });
    });

    it('a device the server does not know is logged as information: there is no row to judge it by', async () => {
        const { sessionCookie, userId } = await login();
        const spies = spyOnConsole();

        await report(sessionCookie, { expectUserId: userId, deviceId: 'dev-unregistered', outcome: 'healed', rows: [repairedRow('item-1')] });

        expect(driftLines(spies)).toMatchObject({ errors: [], logs: [{ message: '[sync-drift] an unregistered device reported rows that differed' }] });
    });

    // Nothing limits how often a device id the server has never seen can report: its line stays small.
    it('a device the server does not know is logged with its counts and without its rows', async () => {
        const { sessionCookie, userId } = await login();
        const spies = spyOnConsole();
        const rows = Array.from({ length: REPORT_ROWS_MAX }, (_, index) => repairedRow(`item-${index}`));

        await report(sessionCookie, { expectUserId: userId, deviceId: 'dev-unregistered', outcome: 'healed', rows });

        const [entry] = driftLines(spies).logs;
        if (!entry) throw new Error('expected one drift entry');
        expect(entry.rows).toBeUndefined();
        expect(entry).toMatchObject({ counts: { stale: REPORT_ROWS_MAX }, repaired: REPORT_ROWS_MAX, rowsNotLogged: REPORT_ROWS_MAX });
        expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThan(1024);
    });

    describe('a device healed of what it found, with rows it could not compare', () => {
        it('is not recorded as verified', async () => {
            const { sessionCookie, userId } = await login();
            await registerDevice('dev-1', userId, { lastVerifiedTs: TS });
            const spies = spyOnConsole();

            await report(sessionCookie, { expectUserId: userId, deviceId: 'dev-1', outcome: 'healed', rows: [repairedRow('item-1')], rowsNotCompared: 2 });

            const row = await deviceRow('dev-1', userId);
            expect(row?.lastVerifiedTs).toBe(TS);
            expect(row?.rowsRepaired).toBe(1);
            expect(driftLines(spies).errors).toMatchObject([{ rowsNotCompared: 2 }]);
        });
    });

    // The check never runs on a device with unsent changes. A queue that has not drained for a day
    // is a device drifting unseen; the client says so, and the server records it once a day.
    describe('a device that cannot be checked', () => {
        const blocked = (sessionCookie: string, userId: string) =>
            report(sessionCookie, { expectUserId: userId, deviceId: 'dev-1', outcome: 'blocked', rows: [], oldestUnsentAt: '2026-12-20T08:00:00.000Z' });

        it('is an error naming the device and since when, and the device is not recorded as verified', async () => {
            const { sessionCookie, userId } = await login();
            await registerDevice('dev-1', userId);
            const spies = spyOnConsole();

            const res = await blocked(sessionCookie, userId);

            expect(res.status).toBe(200);
            expect(driftLines(spies).errors).toEqual([
                {
                    severity: 'ERROR',
                    message: '[sync-drift] a device cannot be checked: its unsent changes have not drained',
                    userId,
                    deviceId: 'dev-1',
                    oldestUnsentAt: '2026-12-20T08:00:00.000Z',
                },
            ]);
            expect((await deviceRow('dev-1', userId))?.lastVerifiedTs).toBeUndefined();
        });

        it('is logged once a day per device, however often it says so', async () => {
            const { sessionCookie, userId } = await login();
            await registerDevice('dev-1', userId);
            const spies = spyOnConsole();

            await blocked(sessionCookie, userId);
            await blocked(sessionCookie, userId);

            expect(driftLines(spies).errors).toHaveLength(1);
        });

        it('stamps nothing a check would: no report time, and no start of the never-matched week', async () => {
            const { sessionCookie, userId } = await login();
            await registerDevice('dev-1', userId);
            spyOnConsole();

            await blocked(sessionCookie, userId);

            const row = await deviceRow('dev-1', userId);
            expect(row?.lastCheckReportTs).toBeUndefined();
            expect(row?.firstCheckReportTs).toBeUndefined();
        });

        it('from a device the server does not know is information', async () => {
            const { sessionCookie, userId } = await login();
            const spies = spyOnConsole();

            await blocked(sessionCookie, userId);

            expect(driftLines(spies)).toMatchObject({
                errors: [],
                logs: [{ message: '[sync-drift] an unregistered device cannot be checked: its unsent changes have not drained', deviceId: 'dev-1' }],
            });
        });

        it('is logged again the next day', async () => {
            const { sessionCookie, userId } = await login();
            await registerDevice('dev-1', userId, { lastBlockedReportTs: dayjs().subtract(25, 'hour').toISOString() });
            const spies = spyOnConsole();

            await blocked(sessionCookie, userId);

            expect(driftLines(spies).errors).toHaveLength(1);
        });
    });

    it('an unresolved check does not count as verified, and only repaired rows are counted', async () => {
        const { sessionCookie, userId } = await login();
        await registerDevice('dev-1', userId, { lastVerifiedTs: TS });
        spyOnConsole();

        await report(sessionCookie, {
            expectUserId: userId,
            deviceId: 'dev-1',
            outcome: 'unresolved',
            rows: [repairedRow('item-1'), repairedRow('item-2', { result: 'unsentOp' })],
        });

        const row = await deviceRow('dev-1', userId);
        expect(row?.lastVerifiedTs).toBe(TS);
        expect(row?.rowsRepaired).toBe(1);
    });

    it('a clean report stamps lastVerifiedTs and logs nothing', async () => {
        const { sessionCookie, userId } = await login();
        await registerDevice('dev-1', userId);
        const spies = spyOnConsole();

        const res = await report(sessionCookie, { expectUserId: userId, deviceId: 'dev-1', outcome: 'matched', rows: [] });

        expect(res.status).toBe(200);
        expect(driftLines(spies)).toEqual({ errors: [], logs: [] });
        const row = await deviceRow('dev-1', userId);
        expect(dayjs(row?.lastVerifiedTs).isAfter(dayjs().subtract(1, 'minute'))).toBe(true);
        expect(row?.rowsRepaired).toBeUndefined();
    });

    it('logs only the fields it knows: content a client put on a row never reaches the log', async () => {
        const { sessionCookie, userId } = await login();
        await registerDevice('dev-1', userId, { lastVerifiedTs: TS });
        const spies = spyOnConsole();

        await report(sessionCookie, {
            expectUserId: userId,
            deviceId: 'dev-1',
            appVersion: 'not a hash <script>',
            outcome: 'healed',
            rows: [{ ...repairedRow('item-1'), title: 'Private title', snapshot: { notes: 'Private notes' } }],
        });

        const logged = JSON.stringify(driftLines(spies).errors);
        expect(logged).not.toContain('Private');
        expect(logged).not.toContain('script');
    });

    it('never creates a device row', async () => {
        const { sessionCookie, userId } = await login();
        spyOnConsole();

        const res = await report(sessionCookie, { expectUserId: userId, deviceId: 'dev-unregistered', outcome: 'healed', rows: [repairedRow('item-1')] });

        expect(res.status).toBe(200);
        expect(await deviceRow('dev-unregistered', userId)).toBeNull();
    });

    it.each([
        ['an outcome it does not know', { outcome: 'fine' }],
        ['more rows than one report may carry', { rows: Array.from({ length: REPORT_ROWS_MAX + 1 }, (_, index) => repairedRow(`i${index}`)) }],
        ['a row of a kind it does not know', { rows: [repairedRow('i', { kind: 'odd' as never })] }],
        ['a row with a result it does not know', { rows: [repairedRow('i', { result: 'odd' as never })] }],
        ['a version that is not a string', { rows: [{ ...repairedRow('i'), localVersion: 5 }] }],
        ['a version longer than any timestamp', { rows: [repairedRow('i', { localVersion: 'x'.repeat(65) })] }],
        ['rows that are not a list', { rows: 'none' }],
        ['a clean outcome that still names rows', { outcome: 'matched', rows: [repairedRow('i')] }],
        ['a blocked device that still names rows', { outcome: 'blocked', rows: [repairedRow('i')] }],
        ['a negative count of rows not compared', { rowsNotCompared: -1 }],
        ['a blocked device whose oldest unsent change is not a time', { outcome: 'blocked', rows: [], oldestUnsentAt: 'a while ago' }],
        ['a device id longer than any device has', { deviceId: 'd'.repeat(129) }],
        ['a negative omitted count', { rowsOmitted: -1 }],
        ['no device', { deviceId: '' }],
        ['no account named', { expectUserId: undefined }],
    ])('refuses %s', async (_name, override) => {
        const { sessionCookie, userId } = await login();
        spyOnConsole();

        const res = await report(sessionCookie, { expectUserId: userId, deviceId: 'dev-1', outcome: 'healed', rows: [repairedRow('item-1')], ...override });

        expect(res.status).toBe(400);
    });

    it('refuses an account that is not signed in on this device, and logs nothing', async () => {
        const alice = await login();
        const bob = await login('bob');
        const spies = spyOnConsole();

        const res = await report(alice.sessionCookie, { expectUserId: bob.userId, deviceId: 'dev-1', outcome: 'healed', rows: [repairedRow('item-1')] });

        expect(res.status).toBe(412);
        expect(driftLines(spies)).toEqual({ errors: [], logs: [] });
    });
});
