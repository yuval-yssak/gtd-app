// The client half of the convergence suite (docs/plans/sync-convergence.md § 6): a device whose
// IndexedDB was damaged at random — while edits are made and other devices write — ends up equal
// to the server, and never loses an edit the server has not received. Random but seeded: every run
// prints its seed, and SYNC_CONVERGENCE_SEED=<seed> replays it.
import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));

import { pushSyncOps } from '#api/syncClient';
import { commitLocalChange, rowUpdated } from '../db/localWrite';
import { readReplacedRows, wipeReplicaCheckData } from '../db/replicaCheckStore';
import { waitForPendingFlush } from '../db/syncHelpers';
import { __resetUnconfirmedDeletesForTests } from '../db/unconfirmedDeletes';
import { isReplicaMatch, verifyReplica } from '../db/verifyReplica';
import { _resetSyncFreshnessForTests } from '../lib/syncFreshness';
import type { MyDB } from '../types/MyDB';
import { FakeReplicaServer, type ServerRow } from './fakeReplicaServer';
import { openTestDB } from './openTestDB';

const USER = 'user-1';
const T0 = '2026-11-10T08:30:47.000Z';
// biome-ignore lint/complexity/useLiteralKeys: process.env is an index signature (noPropertyAccessFromIndexSignature)
const REPLAYED_SEED = process.env['SYNC_CONVERGENCE_SEED'];
const BASE_SEED = Number(REPLAYED_SEED ?? Math.floor(Math.random() * 2 ** 31));
const SEEDS = REPLAYED_SEED ? [BASE_SEED] : Array.from({ length: 20 }, (_, index) => BASE_SEED + index);
const ROWS = 60;
const ROUNDS = 5;

/** mulberry32 — the same seed replays the same run. Its state is the one thing here that must mutate. */
function randomFrom(seed: number) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        const mixed = Math.imul(state ^ (state >>> 15), state | 1);
        const remixed = mixed ^ (mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61));
        return ((remixed ^ (remixed >>> 14)) >>> 0) / 2 ** 32;
    };
}

type Random = () => number;
const pick = <T>(random: Random, from: readonly T[]) => from[Math.floor(random() * from.length)] as T;
const STORES = ['items', 'people', 'workContexts'] as const;
type Store = (typeof STORES)[number];
const TYPE_OF = { items: 'item', people: 'person', workContexts: 'workContext' } as const;

/** A timestamp `steps` seconds after T0: distinct steps give distinct versions. */
const at = (steps: number) => new Date(Date.parse(T0) + steps * 1000).toISOString(); // test-only arithmetic on a fixed instant

let db: IDBPDatabase<MyDB>;
let server: FakeReplicaServer;

const serverRow = (store: Store, id: string, step: number, text: string): ServerRow =>
    store === 'items'
        ? { _id: id, user: USER, status: 'inbox', title: text, createdTs: T0, updatedTs: at(step) }
        : { _id: id, user: USER, name: text, createdTs: T0, updatedTs: at(step) };

/** The row a device holds for a server row: `user` becomes `userId`. */
function asLocal({ user, ...rest }: ServerRow) {
    return { ...rest, userId: user };
}

async function localRows() {
    const rows = await Promise.all(STORES.map(async (store) => (await db.getAll(store)).map((row) => [`${store}:${row._id}`, row] as const)));
    return Object.fromEntries(rows.flat().sort(([a], [b]) => a.localeCompare(b)));
}

function serverRows() {
    const storeOf = (entityType: string) => STORES.find((store) => TYPE_OF[store] === entityType);
    const rows = server.rowsOf(USER).map(({ entityType, row }) => [`${storeOf(entityType)}:${row._id}`, asLocal(row)] as const);
    return Object.fromEntries(rows.sort(([a], [b]) => a.localeCompare(b)));
}

interface World {
    random: Random;
    /** Ever-growing, so no two writes share a version. */
    clock: { step: number };
    ids: Record<Store, string[]>;
}

async function seedInSync(world: World) {
    for (const index of Array.from({ length: ROWS }, (_, i) => i)) {
        const store = pick(world.random, STORES);
        const id = `${store}-${index}-${Math.floor(world.random() * 1e9).toString(36)}`;
        const row = serverRow(store, id, index, `v0 of ${id}`);
        server.store(TYPE_OF[store], row);
        await db.put(store, asLocal(row) as never);
        world.ids[store].push(id);
    }
}

const tick = (world: World) => {
    world.clock.step += 1;
    return world.clock.step + ROWS;
};

/** The ways a sync bug leaves a device differing from the server — each written with NO op. */
const CORRUPTIONS = {
    /** The device missed an update. */
    stale: async (world: World, store: Store, id: string) => {
        server.store(TYPE_OF[store], serverRow(store, id, tick(world), `server moved on for ${id}`));
    },
    /** The device missed a delete. */
    extra: async (_world: World, store: Store, id: string) => {
        server.remove(TYPE_OF[store], id);
    },
    /** The device lost a row. */
    missing: async (_world: World, store: Store, id: string) => {
        await db.delete(store, id);
    },
    /** The device holds an edit whose op was lost: a newer timestamp the server never saw. */
    ahead: async (world: World, store: Store, id: string) => {
        await db.put(store, asLocal(serverRow(store, id, tick(world), `orphaned local edit of ${id}`)) as never);
    },
    /** A row the server never had. */
    ghost: async (world: World, store: Store) => {
        const id = `${store}-ghost-${tick(world)}`;
        await db.put(store, asLocal(serverRow(store, id, tick(world), 'ghost')) as never);
    },
};
type Corruption = keyof typeof CORRUPTIONS;

interface Damage {
    kinds: string[];
    /** The rows that were damaged: where an edit made mid-check is most dangerous. */
    touched: Array<{ store: Store; id: string }>;
}

async function corrupt(world: World): Promise<Damage> {
    const kinds: string[] = [];
    const touched: Damage['touched'] = [];
    for (const _n of Array.from({ length: 1 + Math.floor(world.random() * 8) })) {
        const kind = pick(world.random, Object.keys(CORRUPTIONS) as Corruption[]);
        const store = pick(world.random, STORES);
        // Only rows both sides still hold, so each corruption is the kind it says it is.
        const both = world.ids[store].filter((id) => server.rowsOf(USER).some(({ row }) => row._id === id));
        const id = pick(world.random, both);
        if (id && (await db.get(store, id))) {
            await CORRUPTIONS[kind](world, store, id);
            kinds.push(kind);
            touched.push({ store, id });
        }
    }
    return { kinds, touched };
}

/** The moments of a check at which an edit can land: before each kind of request, and just before the repair is written. */
const MOMENTS = ['digest', 'versions', 'rows', 'pull', 'repair'] as const;

interface MidCheckEdit {
    store: Store;
    row: ReturnType<typeof asLocal>;
    moment: (typeof MOMENTS)[number];
    occurrence: number;
}

/**
 * Arranges for `edit` to be committed at its moment; the returned flag says whether the check got
 * that far. 'repair' is the narrowest window: after the check's last read of the queue, with the
 * copies being written and the repair transaction next. The edit is then committed the way another
 * tab would — its own transaction, row and op together, opened before the repair's.
 */
function scheduleEdit(world: { server: FakeReplicaServer; db: IDBPDatabase<MyDB> }, edit: MidCheckEdit) {
    const made = { isMade: false };
    const change = rowUpdated(TYPE_OF[edit.store], edit.row as never);
    if (edit.moment !== 'repair') {
        world.server.before(
            edit.moment,
            async () => void (await commitLocalChange(world.db, change).then(() => Object.assign(made, { isMade: true }))),
            edit.occurrence,
        );
        return made;
    }
    const add = IDBObjectStore.prototype.add;
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) {
        if (this.name === 'replacedRows' && !made.isMade) {
            made.isMade = true;
            const tx = world.db.transaction(['syncOperations', edit.store], 'readwrite');
            void tx.objectStore(edit.store).put(edit.row as never);
            void tx
                .objectStore('syncOperations')
                .add({ userId: USER, entityType: TYPE_OF[edit.store], entityId: edit.row._id, opType: 'update', snapshot: edit.row, queuedAt: T0 } as never);
        }
        return add.apply(this, args);
    });
    return made;
}

const editsMadeInAllRuns = { count: 0 };

beforeEach(async () => {
    db = await openTestDB();
    await wipeReplicaCheckData();
    await db.put('deviceMeta', { _id: 'local', deviceId: 'device-test', flushingTs: null });
    await db.put('syncCursors', { userId: USER, lastSyncedTs: '2026-12-01T00:00:00.000Z', lastSyncedId: 'op-9' });
    await db.put('accounts', { id: USER, email: 'u@example.com', name: 'U', image: null, provider: 'google', addedAt: 1 });
    await db.put('activeAccount', { userId: USER }, 'active');
    server = new FakeReplicaServer();
    server.install();
    // Offline for pushes: an edit made mid-check stays queued, which is the case under test.
    vi.mocked(pushSyncOps).mockRejectedValue(new TypeError('fetch failed'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
    await waitForPendingFlush();
    __resetUnconfirmedDeletesForTests();
    _resetSyncFreshnessForTests();
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

describe('convergence: a randomly damaged device', () => {
    it.each(SEEDS)('seed %i: equals the server after one check, round after round, and the kept copies hold what was replaced', async (seed) => {
        console.log('[sync-convergence] client seed', { seed });
        const world: World = { random: randomFrom(seed), clock: { step: 0 }, ids: { items: [], people: [], workContexts: [] } };
        await seedInSync(world);

        for (const round of Array.from({ length: ROUNDS }, (_, i) => i)) {
            const { kinds } = await corrupt(world);
            const before = await localRows();

            const result = await verifyReplica(db, USER, { settleMs: 0 });

            const where = `seed ${seed}, round ${round}, corruption ${kinds.join('+') || 'none'}`;
            expect(isReplicaMatch(result), `${where}: outcome ${result.outcome}`).toBe(true);
            expect(await localRows(), where).toEqual(serverRows());
            // Whatever the repair took away can be had back: every replaced row was copied first.
            const kept = (await readReplacedRows(USER)).map((copy) => JSON.stringify(copy.row));
            const after = await localRows();
            const replaced = Object.entries(before).filter(([key, row]) => JSON.stringify(after[key]) !== JSON.stringify(row));
            for (const [key, row] of replaced) {
                expect(kept, `${where}: the copy of ${key}`).toContain(JSON.stringify(row));
            }
        }
    });

    // The unforgivable failure. An edit is made at a random moment of the check — between its
    // looks, during its pull, while it fetches rows — on a row that may itself be damaged.
    it.each(SEEDS)('seed %i: an edit made at any moment of a check is never lost, and the device converges once it is sent', async (seed) => {
        console.log('[sync-convergence] client seed (edit mid-check)', { seed });
        const world: World = { random: randomFrom(seed), clock: { step: 0 }, ids: { items: [], people: [], workContexts: [] } };
        await seedInSync(world);

        const editsMade = { count: 0 };
        for (const round of Array.from({ length: ROUNDS }, (_, i) => i)) {
            const { kinds, touched } = await corrupt(world);
            // Mostly a damaged row — the one the check is about to overwrite — sometimes any row.
            const target =
                world.random() < 0.7 && touched.length > 0 ? pick(world.random, touched) : { store: 'items' as const, id: pick(world.random, world.ids.items) };
            const row = asLocal(serverRow(target.store, target.id, tick(world), `typed in round ${round}`));
            const edit: MidCheckEdit = { store: target.store, row, moment: pick(world.random, MOMENTS), occurrence: 1 + Math.floor(world.random() * 2) };
            const where = `seed ${seed}, round ${round}, corruption ${kinds.join('+') || 'none'}, edit of ${target.id} before ${edit.moment} #${edit.occurrence}`;
            const made = scheduleEdit({ server, db }, edit);

            const result = await verifyReplica(db, USER, { settleMs: 0 });

            if (made.isMade) {
                editsMade.count += 1;
                expect(await db.get(target.store, target.id), `${where}: the edited row`).toEqual(row);
                expect(
                    (await db.getAll('syncOperations')).map((op) => op.entityId),
                    `${where}: its op`,
                ).toContain(target.id);
                // A device with an unsent edit is never called matched.
                expect(isReplicaMatch(result), `${where}: outcome ${result.outcome}`).toBe(false);
            }
            // The check may have ended before that moment came; the edit is then simply not made this round.
            server.forgetInterceptors();
            vi.mocked(IDBObjectStore.prototype.add).mockRestore?.();
            if (made.isMade) {
                server.store(TYPE_OF[target.store], { ...serverRow(target.store, target.id, 0, `typed in round ${round}`), updatedTs: row.updatedTs });
            }
            await waitForPendingFlush();
            await db.clear('syncOperations');

            const settled = await verifyReplica(db, USER, { settleMs: 0 });

            expect(isReplicaMatch(settled), `${where}: after the edit was sent, outcome ${settled.outcome}`).toBe(true);
            expect(await localRows(), `${where}: after the edit was sent`).toEqual(serverRows());
        }
        editsMadeInAllRuns.count += editsMade.count;
    });

    // Guards the test above against passing because its edits never happened.
    it('made its mid-check edits: on average more than one per seed', () => {
        expect(editsMadeInAllRuns.count).toBeGreaterThan(SEEDS.length);
    });
});
