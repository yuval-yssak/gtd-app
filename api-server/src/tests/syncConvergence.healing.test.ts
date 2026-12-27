// Convergence with healing on (docs/plans/sync-convergence.md § 6): whatever a device's replica has
// become — stale rows, rows it lost, rows the server no longer has, timestamps from the future, all
// while other devices keep writing — one check through the real routes ends with the device equal
// to the server. Corruption is random but seeded: a failure prints the seed, and
// SYNC_CONVERGENCE_SEED=<seed> replays it.
import dayjs from 'dayjs';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type BucketHashes, bucketOf, type DigestEntry, differingBuckets, digestOf } from '../lib/replicaDigest.js';
import { auth, closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { syncRoutes } from '../routes/sync.js';
import { DIGEST_ROWS_BUCKETS_MAX, ROW_REFS_MAX, syncReplicaRoutes } from '../routes/syncReplica.js';
import { type DeviceSyncStateInterface, deviceSyncStateId, type EntityType, type OperationInterface } from '../types/entities.js';
import { authenticatedRequest, bootstrapAsSessionAccount, namingAccount, oauthLogin, sessionUserId } from './helpers.js';

const app = new Hono()
    .on(['GET', 'POST'], '/auth/*', (c) => auth.handler(c.req.raw))
    .route('/sync', syncRoutes)
    .route('/sync', syncReplicaRoutes);

const CLEARED = ['user', 'session', 'account', 'verification', 'items', 'people', 'workContexts', 'operations', 'deviceSyncState', 'deviceUsers'];

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    delete process.env.SYNC_CURSOR_HOLDBACK_SECONDS;
    await closeDataAccess();
});

beforeEach(async () => {
    await Promise.all(CLEARED.map((name) => db.collection(name).deleteMany({})));
    // The holdback has its own tests; here a pull must see every op at once.
    process.env.SYNC_CURSOR_HOLDBACK_SECONDS = '0';
});

// ─── Seeded randomness ──────────────────────────────────────────────────────

const BASE_SEED = Number(process.env.SYNC_CONVERGENCE_SEED ?? Math.floor(Math.random() * 2 ** 31));
const SEEDS = process.env.SYNC_CONVERGENCE_SEED ? [BASE_SEED] : Array.from({ length: 12 }, (_, index) => BASE_SEED + index);

/** mulberry32 — a small deterministic generator; the same seed replays the same run. */
function randomFrom(seed: number) {
    let state = seed >>> 0;
    const next = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        const mixed = Math.imul(state ^ (state >>> 15), state | 1);
        const remixed = mixed ^ (mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61));
        return ((remixed ^ (remixed >>> 14)) >>> 0) / 2 ** 32;
    };
    return {
        below: (limit: number) => Math.floor(next() * limit),
        pick<T>(values: readonly T[]): T {
            const value = values[Math.floor(next() * values.length)];
            if (value === undefined) throw new Error('cannot pick from an empty list');
            return value;
        },
    };
}

type Random = ReturnType<typeof randomFrom>;

// ─── The server side: other devices writing ─────────────────────────────────

type Row = { _id: string; updatedTs: string } & Record<string, unknown>;
const TYPES = ['item', 'person', 'workContext'] as const satisfies readonly EntityType[];
type ModelType = (typeof TYPES)[number];

const key = (entityType: string, entityId: string) => `${entityType}:${entityId}`;

function snapshotOf(entityType: ModelType, entityId: string, label: string, updatedTs: string): Row {
    const createdTs = '2026-01-01T00:00:00.000Z';
    if (entityType === 'item') {
        return { _id: entityId, status: 'inbox', title: label, createdTs, updatedTs };
    }
    return { _id: entityId, name: label, createdTs, updatedTs };
}

async function pushFromElsewhere(
    sessionCookie: string,
    ops: { entityType: ModelType; entityId: string; opType: 'create' | 'update' | 'delete'; snapshot: Row | null }[],
) {
    const body = { deviceId: 'dev-elsewhere', ops: ops.map((op) => ({ ...op, queuedAt: dayjs().toISOString() })) };
    const res = await authenticatedRequest(app, { method: 'POST', path: '/sync/push', sessionCookie, body });
    expect(res.status).toBe(200);
}

/** Random creates, edits and deletes from another device. Returns the ids that exist afterwards. */
async function writeFromElsewhere(sessionCookie: string, random: Random, existing: Map<string, ModelType>, label: string) {
    const steps = 3 + random.below(6);
    for (const step of Array.from({ length: steps }, (_, index) => index)) {
        const action = existing.size === 0 ? 'create' : random.pick(['create', 'create', 'update', 'update', 'delete'] as const);
        const now = dayjs().toISOString();
        if (action === 'create') {
            const entityType = random.pick(TYPES);
            const entityId = `${entityType}-${label}-${step}-${random.below(1e6)}`;
            await pushFromElsewhere(sessionCookie, [
                { entityType, entityId, opType: 'create', snapshot: snapshotOf(entityType, entityId, `${label} created`, now) },
            ]);
            existing.set(entityId, entityType);
            continue;
        }
        const entityId = random.pick([...existing.keys()]);
        const entityType = existing.get(entityId);
        if (!entityType) throw new Error('picked an id that does not exist');
        if (action === 'delete') {
            await pushFromElsewhere(sessionCookie, [{ entityType, entityId, opType: 'delete', snapshot: null }]);
            existing.delete(entityId);
            continue;
        }
        await pushFromElsewhere(sessionCookie, [
            { entityType, entityId, opType: 'update', snapshot: snapshotOf(entityType, entityId, `${label} edited ${step}`, now) },
        ]);
    }
}

// ─── The device ─────────────────────────────────────────────────────────────

/**
 * A device with no unsent edits, driven through the real routes: it bootstraps, pulls with the
 * client's LWW rule, and runs the replica check the way `client/src/db/verifyReplica.ts` does
 * (the unsent-edit guards live in the client suite; this device has nothing to protect).
 */
class HealingDevice {
    readonly rows = new Map<string, { entityType: string; row: Row }>();
    readonly userId: string;
    readonly deviceId = 'dev-healing';
    private readonly sessionCookie: string;
    private cursor = { ts: '', id: '' };
    repaired = 0;

    constructor(sessionCookie: string, userId: string) {
        this.sessionCookie = sessionCookie;
        this.userId = userId;
    }

    private get(path: string) {
        return authenticatedRequest(app, { method: 'GET', path: namingAccount(path, this.userId), sessionCookie: this.sessionCookie });
    }

    private async post<T>(path: string, body: object): Promise<T> {
        const res = await authenticatedRequest(app, { method: 'POST', path, sessionCookie: this.sessionCookie, body: { expectUserId: this.userId, ...body } });
        expect(res.status).toBe(200);
        return (await res.json()) as T;
    }

    async bootstrap() {
        const res = await bootstrapAsSessionAccount(app, this.sessionCookie, `deviceId=${this.deviceId}`);
        const body = (await res.json()) as { items: Row[]; people: Row[]; workContexts: Row[]; serverTs: string; serverId?: string };
        for (const [entityType, rows] of [
            ['item', body.items],
            ['person', body.people],
            ['workContext', body.workContexts],
        ] as const) {
            for (const row of rows) this.rows.set(key(entityType, row._id), { entityType, row });
        }
        this.cursor = { ts: body.serverTs, id: body.serverId ?? '' };
    }

    async pull() {
        const res = await this.get(
            `/sync/pull?deviceId=${this.deviceId}&since=${encodeURIComponent(this.cursor.ts)}&sinceId=${encodeURIComponent(this.cursor.id)}`,
        );
        expect(res.status).toBe(200);
        const { ops, serverTs, serverId } = (await res.json()) as { ops: OperationInterface[]; serverTs: string; serverId: string };
        for (const op of ops) this.apply(op);
        this.cursor = { ts: serverTs, id: serverId };
    }

    private apply(op: OperationInterface) {
        const rowKey = key(op.entityType, op.entityId);
        const snapshot = op.snapshot as Row | null;
        if (!snapshot) {
            this.rows.delete(rowKey);
            return;
        }
        const local = this.rows.get(rowKey);
        if (!local || snapshot.updatedTs >= local.row.updatedTs) {
            // The client stores rows under `userId`; the model keeps the server's shape.
            this.rows.set(rowKey, { entityType: op.entityType, row: snapshot });
        }
    }

    private entries(): DigestEntry[] {
        return [...this.rows.values()].map(({ entityType, row }) => ({ entityType, entityId: row._id, version: row.updatedTs ?? '' }));
    }

    private async serverBuckets(): Promise<BucketHashes> {
        const local = digestOf(this.entries());
        const res = await this.get(`/sync/digest?types=${TYPES.join(',')}&deviceId=${this.deviceId}&localDigest=${local.digest}`);
        expect(res.status).toBe(200);
        return ((await res.json()) as { buckets: BucketHashes }).buckets;
    }

    /** True when the device's fingerprint equals the server's. */
    async matches(): Promise<boolean> {
        return differingBuckets(digestOf(this.entries()).buckets, await this.serverBuckets()).length === 0;
    }

    private async serverVersionsIn(buckets: number[]): Promise<DigestEntry[]> {
        const pages = Array.from({ length: Math.ceil(buckets.length / DIGEST_ROWS_BUCKETS_MAX) }, (_, page) =>
            buckets.slice(page * DIGEST_ROWS_BUCKETS_MAX, (page + 1) * DIGEST_ROWS_BUCKETS_MAX),
        );
        const answers = await Promise.all(pages.map((page) => this.post<{ rows: DigestEntry[] }>('/sync/digest/rows', { types: TYPES, buckets: page })));
        return answers.flatMap((answer) => answer.rows);
    }

    /** One check: pull, compare, fetch what differs, replace it. */
    async verifyAndHeal() {
        await this.pull();
        const local = digestOf(this.entries());
        const buckets = differingBuckets(local.buckets, await this.serverBuckets());
        if (buckets.length === 0) {
            return;
        }
        const wanted = new Set(buckets);
        const serverVersions = new Map((await this.serverVersionsIn(buckets)).map((entry) => [key(entry.entityType, entry.entityId), entry]));
        const localInBuckets = this.entries().filter((entry) => wanted.has(bucketOf(entry.entityId)));
        const differing = [
            ...localInBuckets.filter((entry) => serverVersions.get(key(entry.entityType, entry.entityId))?.version !== entry.version),
            ...[...serverVersions.values()].filter((entry) => !this.rows.has(key(entry.entityType, entry.entityId))),
        ];
        const refs = differing.map(({ entityType, entityId }) => ({ entityType, entityId }));
        for (const page of Array.from({ length: Math.ceil(refs.length / ROW_REFS_MAX) }, (_, index) =>
            refs.slice(index * ROW_REFS_MAX, (index + 1) * ROW_REFS_MAX),
        )) {
            const answer = await this.post<{ rows: { entityType: string; row: Row }[]; absent: { entityType: string; entityId: string }[] }>('/sync/rows', {
                refs: page,
            });
            for (const { entityType, row } of answer.rows) this.rows.set(key(entityType, row._id), { entityType, row });
            for (const { entityType, entityId } of answer.absent) this.rows.delete(key(entityType, entityId));
            this.repaired += page.length;
        }
    }
}

// ─── Corruption ─────────────────────────────────────────────────────────────

const CORRUPTIONS = ['stale', 'ahead', 'missing', 'extra'] as const;

/** Damages the device's replica in one of the ways production devices were found damaged, or could be. */
function corrupt(device: HealingDevice, random: Random, round: number): string {
    const kind = device.rows.size === 0 ? 'extra' : random.pick(CORRUPTIONS);
    if (kind === 'extra') {
        const entityType = random.pick(TYPES);
        const entityId = `${entityType}-ghost-${round}-${random.below(1e6)}`;
        device.rows.set(key(entityType, entityId), { entityType, row: snapshotOf(entityType, entityId, 'never on the server', '2026-06-01T00:00:00.000Z') });
        return kind;
    }
    const rowKey = random.pick([...device.rows.keys()]);
    const held = device.rows.get(rowKey);
    if (!held) throw new Error('picked a row the device does not hold');
    if (kind === 'missing') {
        device.rows.delete(rowKey);
        return kind;
    }
    const updatedTs =
        kind === 'stale'
            ? dayjs(held.row.updatedTs)
                  .subtract(1 + random.below(1e7), 'millisecond')
                  .toISOString()
            : dayjs()
                  .add(1 + random.below(400), 'day')
                  .toISOString();
    device.rows.set(rowKey, { entityType: held.entityType, row: { ...held.row, title: `corrupted (${kind})`, name: `corrupted (${kind})`, updatedTs } });
    return kind;
}

// ─── What "equal" means ─────────────────────────────────────────────────────

const COLLECTION_OF: Record<ModelType, string> = { item: 'items', person: 'people', workContext: 'workContexts' };

/** The server's rows as a device may hold them: everything but the owner field and the server's own bookkeeping. */
async function serverRows(userId: string): Promise<Map<string, object>> {
    const perType = await Promise.all(
        TYPES.map(async (entityType) => {
            const rows = await db.collection<Row>(COLLECTION_OF[entityType]).find({ user: userId }).toArray();
            return rows.map((row) => [key(entityType, row._id), comparable(row)] as const);
        }),
    );
    return new Map(perType.flat());
}

function comparable(row: object): object {
    const { briefStale: _briefStale, notesEditedTs: _notesEditedTs, contentHash: _contentHash, ...replicated } = row as Record<string, unknown>;
    return replicated;
}

const deviceRows = (device: HealingDevice) => new Map([...device.rows].map(([rowKey, { row }]) => [rowKey, comparable(row)]));

const cursorOf = async (device: HealingDevice) => {
    const row = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: deviceSyncStateId(device.deviceId, device.userId) });
    return { lastSyncedTs: row?.lastSyncedTs, lastSyncedId: row?.lastSyncedId };
};

async function signInWithDevice() {
    const { sessionCookie } = await oauthLogin(app, 'google');
    if (!sessionCookie) throw new Error('login returned no session cookie');
    const device = new HealingDevice(sessionCookie, await sessionUserId(app, sessionCookie));
    return { sessionCookie, device };
}

// ─── The suite ──────────────────────────────────────────────────────────────

describe('convergence with healing on', () => {
    it.each(SEEDS)('seed %i: a corrupted device equals the server after one check, round after round', async (seed) => {
        console.log('[sync-convergence] seed', { seed });
        const random = randomFrom(seed);
        const { sessionCookie, device } = await signInWithDevice();
        const existing = new Map<string, ModelType>();
        await writeFromElsewhere(sessionCookie, random, existing, 'before');
        await device.bootstrap();

        for (const round of Array.from({ length: 6 }, (_, index) => index)) {
            await writeFromElsewhere(sessionCookie, random, existing, `round${round}`);
            if (random.below(2) === 0) await device.pull();
            const kinds = Array.from({ length: 1 + random.below(4) }, () => corrupt(device, random, round));
            await writeFromElsewhere(sessionCookie, random, existing, `late${round}`);

            await device.verifyAndHeal();

            expect(deviceRows(device), `seed ${seed}, round ${round}, corruption ${kinds.join('+')}`).toEqual(await serverRows(device.userId));
            expect(await device.matches(), `seed ${seed}, round ${round}: fingerprint after the repair`).toBe(true);
        }
    });

    it('a pull alone never repairs a corrupted device — the check is what does', async () => {
        const { sessionCookie, device } = await signInWithDevice();
        const random = randomFrom(1);
        await writeFromElsewhere(sessionCookie, random, new Map(), 'before');
        await device.bootstrap();
        device.rows.set(key('item', 'item-ghost'), {
            entityType: 'item',
            row: snapshotOf('item', 'item-ghost', 'never on the server', '2026-06-01T00:00:00.000Z'),
        });

        await device.pull();

        expect(await device.matches()).toBe(false);
        expect(deviceRows(device)).not.toEqual(await serverRows(device.userId));
    });

    it('healing reads the fingerprint and rows only: the pull cursor on the server does not move', async () => {
        const { sessionCookie, device } = await signInWithDevice();
        const random = randomFrom(2);
        await writeFromElsewhere(sessionCookie, random, new Map(), 'before');
        await device.bootstrap();
        await device.pull();
        const before = await cursorOf(device);
        corrupt(device, random, 0);
        corrupt(device, random, 1);
        const pull = device.pull.bind(device);
        device.pull = async () => {};

        await device.verifyAndHeal();

        device.pull = pull;
        expect(device.repaired).toBeGreaterThan(0);
        expect(await cursorOf(device)).toEqual(before);
    });

    it('a healthy device is told so and nothing is fetched', async () => {
        const { sessionCookie, device } = await signInWithDevice();
        await writeFromElsewhere(sessionCookie, randomFrom(3), new Map(), 'before');
        await device.bootstrap();

        await device.verifyAndHeal();

        expect(device.repaired).toBe(0);
        const row = await db.collection<DeviceSyncStateInterface>('deviceSyncState').findOne({ _id: deviceSyncStateId(device.deviceId, device.userId) });
        expect(row?.lastVerifiedTs).toBeDefined();
    });
});
