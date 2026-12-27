// The replica check, race by race (docs/plans/sync-convergence.md § 5 Phase 1, item 4). Its one
// unforgivable failure is erasing an edit the server has not received; its second is calling a
// healthy device drifted, or repairing the same row for ever. Each has its tests below.
import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));

import dayjs from 'dayjs';
import { fetchReplicaDigest, pushSyncOps, ReplicaCheckUnsupportedError, SessionUserMismatchError, SyncAuthError } from '#api/syncClient';
import { removeAccountAndData } from '../db/accountHelpers';
import { commitLocalChange, rowRemoved, rowUpdated } from '../db/localWrite';
import { readReplacedRows, wipeReplicaCheckData } from '../db/replicaCheckStore';
import { __resetUnconfirmedDeletesForTests, rememberPushedDeletes } from '../db/unconfirmedDeletes';
import { ledgerAfter, REPAIR_LEDGER_WINDOW_HOURS, REPAIRS_PER_ROW_MAX, verifyReplica } from '../db/verifyReplica';
import { bucketOf } from '../lib/replicaDigest';
import { _resetSyncFreshnessForTests } from '../lib/syncFreshness';
import type { MyDB, StoredItem, StoredPerson } from '../types/MyDB';
import { FakeReplicaServer, type ServerRow } from './fakeReplicaServer';
import { openTestDB } from './openTestDB';

const USER = 'user-1';
const OTHER_USER = 'user-2';
const T1 = '2026-11-10T08:30:47.000Z';
const T2 = '2026-11-10T12:37:04.000Z';
const CURSOR = { userId: USER, lastSyncedTs: '2026-12-01T00:00:00.000Z', lastSyncedId: 'op-9' };

let db: IDBPDatabase<MyDB>;
let server: FakeReplicaServer;

function localItem(id: string, overrides: Partial<StoredItem> = {}): StoredItem {
    return { _id: id, userId: USER, status: 'inbox', title: `Title of ${id}`, createdTs: T1, updatedTs: T1, ...overrides };
}

function serverItem(id: string, overrides: Partial<ServerRow> = {}): ServerRow {
    return { _id: id, user: USER, status: 'inbox', title: `Title of ${id}`, createdTs: T1, updatedTs: T1, ...overrides };
}

/** The same row on both sides: the healthy starting point every test damages. */
async function inSync(id: string, updatedTs = T1) {
    await db.put('items', localItem(id, { updatedTs }));
    server.store('item', serverItem(id, { updatedTs }));
}

async function addAccount(userId: string) {
    await db.put('accounts', { id: userId, email: `${userId}@example.com`, name: userId, image: null, provider: 'google', addedAt: 1 });
}

/** Storage is full for the check's own database: no copy of a row can be written. */
function failCopyWrites() {
    const add = IDBObjectStore.prototype.add;
    return vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) {
        if (this.name === 'replacedRows') {
            throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        return add.apply(this, args);
    });
}

/** Runs `callback` at the moment the check writes its copies — after its last look, before the repair transaction. */
function whenCopiesAreWritten(callback: () => void) {
    const add = IDBObjectStore.prototype.add;
    const state = { hasRun: false };
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) {
        if (this.name === 'replacedRows' && !state.hasRun) {
            state.hasRun = true;
            callback();
        }
        return add.apply(this, args);
    });
}

/**
 * Writes `edited` and its queued op — what a local edit commits — in the first transaction after
 * the one that repairs the row: after the repair, before the check's last look reads the device.
 */
function editAsSoonAsRepaired(edited: StoredItem) {
    const put = IDBObjectStore.prototype.put;
    const state = { hasRun: false };
    const commitEdit = () => {
        const tx = db.transaction(['items', 'syncOperations'], 'readwrite');
        void tx.objectStore('items').put(edited);
        void tx.objectStore('syncOperations').add({ userId: USER, entityType: 'item', entityId: edited._id, opType: 'update', queuedAt: T2, snapshot: edited });
    };
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
        if (this.name === 'items' && !state.hasRun) {
            state.hasRun = true;
            this.transaction.addEventListener('complete', commitEdit);
        }
        return put.apply(this, args);
    });
}

const check = (userId = USER) => verifyReplica(db, userId, { settleMs: 0 });

const queuedOps = () => db.getAll('syncOperations');

beforeEach(async () => {
    db = await openTestDB();
    await wipeReplicaCheckData();
    await db.put('deviceMeta', { _id: 'local', deviceId: 'device-test', flushingTs: null });
    await db.put('syncCursors', CURSOR);
    await addAccount(USER);
    await db.put('activeAccount', { userId: USER }, 'active');
    server = new FakeReplicaServer();
    server.install();
    // The device is cut off from pushing: an edit made in a test stays queued, as it does offline.
    vi.mocked(pushSyncOps).mockRejectedValue(new TypeError('fetch failed'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    __resetUnconfirmedDeletesForTests();
    _resetSyncFreshnessForTests();
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

describe('a device that holds what the server holds', () => {
    it('is verified with one request, and nothing is listed, fetched, reported or written', async () => {
        await inSync('item-1');
        await inSync('item-2', T2);

        expect(await check()).toEqual({ outcome: 'verified' });

        expect(server.requests).toEqual({ digest: 1, versions: [], rows: [], pulls: 0 });
        expect(server.reports).toEqual([]);
        expect(server.verifiedUserIds).toEqual([USER]);
        expect(await readReplacedRows(USER)).toEqual([]);
    });

    it('an empty account is verified too', async () => {
        expect(await check()).toEqual({ outcome: 'verified' });
    });
});

describe('the four ways a device was found to differ', () => {
    it('a stale row is replaced by the server’s', async () => {
        await db.put('items', localItem('item-1', { title: 'What the device still shows' }));
        server.store('item', serverItem('item-1', { title: 'What the server has', updatedTs: T2 }));

        const result = await check();

        expect(result).toMatchObject({ outcome: 'repaired', repaired: 1 });
        expect(await db.get('items', 'item-1')).toEqual(localItem('item-1', { title: 'What the server has', updatedTs: T2 }));
    });

    it('a row the device lost is restored', async () => {
        server.store('item', serverItem('item-1'));

        expect(await check()).toMatchObject({ outcome: 'repaired', repaired: 1 });

        expect(await db.get('items', 'item-1')).toEqual(localItem('item-1'));
    });

    it('a row the server no longer has is removed', async () => {
        await db.put('items', localItem('item-ghost'));

        expect(await check()).toMatchObject({ outcome: 'repaired', repaired: 1 });

        expect(await db.get('items', 'item-ghost')).toBeUndefined();
    });

    // The device whose clock ran fast: its row carries a timestamp the server clamped, so every
    // later op loses last-write-wins against it. Only the check can bring it back.
    it('a row stamped ahead of the server’s is replaced by the server’s', async () => {
        const ahead = dayjs(T2).add(3, 'hour').toISOString();
        await db.put('items', localItem('item-1', { title: 'Stamped by a fast clock', updatedTs: ahead }));
        server.store('item', serverItem('item-1', { title: 'What the server stored', updatedTs: T2 }));

        const result = await check();

        expect(result).toMatchObject({
            outcome: 'repaired',
            rows: [{ entityId: 'item-1', kind: 'ahead', localVersion: ahead, serverVersion: T2, result: 'repaired' }],
        });
        expect(await db.get('items', 'item-1')).toEqual(localItem('item-1', { title: 'What the server stored', updatedTs: T2 }));
    });

    it('rows of every entity type are repaired, each in its own store', async () => {
        await db.put('people', { _id: 'person-1', userId: USER, name: 'Stale name', createdTs: T1, updatedTs: T1 } as StoredPerson);
        server.store('person', { _id: 'person-1', user: USER, name: 'Current name', createdTs: T1, updatedTs: T2 });
        server.store('workContext', { _id: 'context-1', user: USER, name: 'At the desk', createdTs: T1, updatedTs: T1 });

        expect(await check()).toMatchObject({ outcome: 'repaired', repaired: 2 });

        expect(await db.get('people', 'person-1')).toMatchObject({ name: 'Current name', userId: USER });
        expect(await db.get('workContexts', 'context-1')).toMatchObject({ name: 'At the desk', userId: USER });
    });

    it('rows that did not differ are not rewritten', async () => {
        await inSync('item-fine');
        await db.put('items', localItem('item-ghost'));
        const put = vi.spyOn(IDBObjectStore.prototype, 'put');

        await check();

        expect(put.mock.calls.filter(([row]) => (row as { _id?: string })._id === 'item-fine')).toEqual([]);
    });
});

describe('what a repair leaves behind', () => {
    it('the copy the device held is kept, whole, before it is replaced or removed', async () => {
        const stale = localItem('item-1', { title: 'The text only this device had' });
        const ghost = localItem('item-ghost');
        await db.put('items', stale);
        await db.put('items', ghost);
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        server.store('item', serverItem('item-lost'));

        await check();

        const kept = await readReplacedRows(USER);
        expect(
            kept
                .map(({ entityId, reason, row, serverVersion }) => ({ entityId, reason, row, serverVersion }))
                .sort((a, b) => a.entityId.localeCompare(b.entityId)),
        ).toEqual([
            { entityId: 'item-1', reason: 'stale', row: stale, serverVersion: T2 },
            { entityId: 'item-ghost', reason: 'extra', row: ghost, serverVersion: undefined },
        ]);
    });

    it('the server is told with ids and versions only — never what a row says', async () => {
        await db.put('items', localItem('item-1', { title: 'Private title on the device', notes: 'Private notes' }));
        server.store('item', serverItem('item-1', { title: 'Private title on the server', updatedTs: T2 }));

        await check();

        expect(server.reports).toEqual([
            {
                expectUserId: USER,
                outcome: 'healed',
                rows: [{ entityType: 'item', entityId: 'item-1', kind: 'stale', localVersion: T1, serverVersion: T2, result: 'repaired' }],
                rowsOmitted: 0,
            },
        ]);
        expect(JSON.stringify(server.reports)).not.toContain('Private');
    });

    it('the pull cursor is where it was: healing reads rows, it does not move the log position', async () => {
        await db.put('items', localItem('item-ghost'));
        server.store('item', serverItem('item-lost'));

        await check();

        expect(await db.get('syncCursors', USER)).toEqual(CURSOR);
    });

    it('queues nothing: a repair is server state coming in, not an edit to send back', async () => {
        await db.put('items', localItem('item-ghost'));
        server.store('item', serverItem('item-lost'));

        await check();

        expect(await queuedOps()).toEqual([]);
    });
});

describe('an edit the server has not received is never touched', () => {
    it('an account with unsent changes is not checked at all', async () => {
        await db.put('items', localItem('item-1'));
        await commitLocalChange(db, rowUpdated('item', localItem('item-1', { title: 'Edited offline', updatedTs: T2 })));

        expect(await check()).toMatchObject({ outcome: 'skipped', reason: 'unsentChanges', unsentSince: expect.any(String) });

        expect(fetchReplicaDigest).not.toHaveBeenCalled();
    });

    it('a row edited after the check began keeps the edit, and the edit stays queued', async () => {
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { title: 'Server version', updatedTs: T2 }));
        const edited = localItem('item-1', { title: 'Typed while the check ran', updatedTs: '2026-12-26T09:00:00.000Z' });
        server.before('rows', () => commitLocalChange(db, rowUpdated('item', edited)));

        const result = await check();

        expect(result).toEqual({ outcome: 'pending' });
        expect(await db.get('items', 'item-1')).toEqual(edited);
        expect((await queuedOps()).map((op) => op.entityId)).toEqual(['item-1']);
        expect(server.reports).toEqual([]);
    });

    // The edit and its op are one transaction; the repair reads the queue inside its own. Whatever
    // the order, the repair sees the op or the edit lands on top of the repair — never under it.
    it('an edit queued between the last look and the repair is seen inside the repair transaction', async () => {
        await db.put('items', localItem('item-1'));
        await db.put('items', localItem('item-2'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        server.store('item', serverItem('item-2', { updatedTs: T2 }));
        // Same content and timestamp as the row the check looked at: only the queue tells.
        server.before('rows', () => commitLocalChange(db, rowUpdated('item', localItem('item-1'))));

        const result = await check();

        expect(await db.get('items', 'item-1')).toEqual(localItem('item-1'));
        expect(await db.get('items', 'item-2')).toEqual(localItem('item-2', { updatedTs: T2 }));
        // item-1 has an unsent edit: it is not drift, and it was not compared either.
        expect(result).toMatchObject({ outcome: 'repaired', repaired: 1, notCompared: 1 });
        expect(server.reports.flatMap((report) => report.rows.map((row) => row.entityId))).toEqual(['item-2']);
    });

    it('a local delete waiting to be sent is not undone by restoring the row', async () => {
        await inSync('item-1');
        await inSync('item-2');
        await db.delete('items', 'item-2');
        server.before('rows', () => commitLocalChange(db, rowRemoved('item', 'item-1', USER)));
        // item-2 is what makes the check reach the repair step.

        await check();

        expect(await db.get('items', 'item-1')).toBeUndefined();
        expect((await queuedOps()).map((op) => `${op.opType}:${op.entityId}`)).toEqual(['delete:item-1']);
    });

    it('a row another tab’s pull replaced meanwhile is left as that pull wrote it', async () => {
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { title: 'Second version', updatedTs: T2 }));
        const newer = localItem('item-1', { title: 'Third version, pulled by another tab', updatedTs: '2026-12-26T09:00:00.000Z' });
        server.before('rows', () => db.put('items', newer).then(() => undefined));

        expect(await check()).toEqual({ outcome: 'pending' });

        expect(await db.get('items', 'item-1')).toEqual(newer);
        // The copy taken for a repair that then did not happen is not kept.
        expect(await readReplacedRows(USER)).toEqual([]);
    });

    // Same `updatedTs`, different content: the pull path rewrites a newer local row when it merges
    // a server-owned field into it. Comparing timestamps alone would overwrite that.
    it('a row rewritten at the same updatedTs is not the row the check looked at', async () => {
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        const rewritten = localItem('item-1', { calendarEventId: 'evt-merged-in' });
        server.before('rows', () => db.put('items', rewritten).then(() => undefined));

        await check();

        expect(await db.get('items', 'item-1')).toEqual(rewritten);
    });

    it('a row this device just deleted is not restored while the server’s own delete is still on its way back', async () => {
        server.store('item', serverItem('item-1'));
        // The delete was pushed and acknowledged after the rows were fetched; the fetched copy is the pre-delete row.
        server.before('rows', () =>
            rememberPushedDeletes([{ userId: USER, entityType: 'item', entityId: 'item-1', opType: 'delete', queuedAt: T2, snapshot: null }]),
        );

        expect(await check()).toEqual({ outcome: 'pending' });

        expect(await db.get('items', 'item-1')).toBeUndefined();
    });
});

describe('the look after the repairs', () => {
    async function oneStaleRow() {
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
    }

    // The third look runs seconds after the check began; the user keeps working meanwhile.
    it('an edit made while the repair ran is not drift: the device is repaired, not left unresolved', async () => {
        await oneStaleRow();
        await inSync('item-2');
        const edited = localItem('item-2', { title: 'Typed while the check repaired item-1', updatedTs: '2026-12-26T09:00:00.000Z' });
        server.before('rows', () => commitLocalChange(db, rowUpdated('item', edited)));

        const result = await check();

        expect(result).toMatchObject({ outcome: 'repaired', repaired: 1, notCompared: 1 });
        expect(await db.get('items', 'item-2')).toEqual(edited);
        expect(server.reports.map(({ outcome, rowsNotCompared }) => ({ outcome, rowsNotCompared }))).toEqual([{ outcome: 'healed', rowsNotCompared: 1 }]);
    });

    it('…but the device is not called verified for a row that was not compared', async () => {
        await oneStaleRow();
        await inSync('item-2');
        server.before('rows', () => commitLocalChange(db, rowUpdated('item', localItem('item-2', { updatedTs: '2026-12-26T09:00:00.000Z' }))));

        await check();

        expect(server.verifiedUserIds).toEqual([]);
    });

    it('a row another device changed while the repair ran is not drift either', async () => {
        await oneStaleRow();
        await inSync('item-2');
        server.before('digest', () => server.writeFromElsewhere('item', serverItem('item-2', { updatedTs: '2026-12-26T09:00:00.000Z' })), 3);

        expect(await check()).toMatchObject({ outcome: 'repaired', repaired: 1, notCompared: 1 });
    });

    it('a repair with nothing else moving reports a full match', async () => {
        await oneStaleRow();

        const result = await check();

        expect(result).toMatchObject({ outcome: 'repaired', repaired: 1 });
        expect(result).not.toHaveProperty('notCompared');
        expect(server.reports.map(({ outcome, rowsNotCompared }) => ({ outcome, rowsNotCompared }))).toEqual([
            { outcome: 'healed', rowsNotCompared: undefined },
        ]);
        expect(server.verifiedUserIds).toContain(USER);
    });

    // Repaired, and then edited before the look after: the row differs again, from the same server
    // version the check confirmed — but because of an edit that is on its way, not because the
    // repair failed.
    it('a row repaired and then edited before the last look is unsent work, not drift left behind', async () => {
        await oneStaleRow();
        const editedAfterRepair = localItem('item-1', { title: 'Typed right after the repair', updatedTs: '2026-12-26T09:00:00.000Z' });
        editAsSoonAsRepaired(editedAfterRepair);

        const result = await check();

        expect(result).toMatchObject({ outcome: 'repaired', repaired: 1, notCompared: 1 });
        expect(await db.get('items', 'item-1')).toEqual(editedAfterRepair);
    });

    // Another tab's pull rewrote the row between the second look and the repair: the check left it
    // alone as still moving. It still differs from the version confirmed, with nothing queued —
    // and is exactly as "left" as when the check decided not to touch it.
    it('a row the check left alone as still moving is not counted against it at the last look', async () => {
        await oneStaleRow();
        await db.put('items', localItem('item-2'));
        server.store('item', serverItem('item-2', { updatedTs: T2 }));
        const rewrittenElsewhere = localItem('item-2', { title: 'Rewritten by another tab', updatedTs: '2026-12-26T09:00:00.000Z' });
        server.before('rows', () => db.put('items', rewrittenElsewhere).then(() => undefined));

        const result = await check();

        expect(result).toMatchObject({ outcome: 'repaired', repaired: 1, notCompared: 1 });
        expect(await db.get('items', 'item-2')).toEqual(rewrittenElsewhere);
    });

    it('a row that still differs as it did, with nothing unsent, is unresolved — whatever else is moving', async () => {
        const onlyCopy = localItem('item-1', { title: 'Kept because its copy could not be written' });
        await db.put('items', onlyCopy);
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        await inSync('item-2');
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        failCopyWrites();
        server.before('rows', () => commitLocalChange(db, rowUpdated('item', localItem('item-2', { updatedTs: '2026-12-26T09:00:00.000Z' }))));

        expect(await check()).toMatchObject({ outcome: 'unresolved', repaired: 0 });
    });
});

describe('changes in flight are not drift', () => {
    it('a difference the fresh pull delivers is not reported and not repaired by the check', async () => {
        await inSync('item-1');
        // Another device's edit: the server's row is ahead of the device until the pull lands.
        server.writeFromElsewhere('item', serverItem('item-1', { title: 'Edited elsewhere', updatedTs: T2 }));

        expect(await check()).toEqual({ outcome: 'verified' });

        expect(server.requests.pulls).toBe(1);
        expect(server.requests.rows).toEqual([]);
        expect(server.reports).toEqual([]);
        expect(await readReplacedRows(USER)).toEqual([]);
        expect(await db.get('items', 'item-1')).toMatchObject({ title: 'Edited elsewhere' });
    });

    // The server stores the row first and logs the op after: between the two the fingerprint shows
    // a version no pull can deliver. It moves again → still in flight → hands off.
    it('a row whose server version moved between the two looks is left for the next check', async () => {
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        server.before('pull', () => server.store('item', serverItem('item-1', { title: 'Moved again', updatedTs: '2026-12-26T09:00:00.000Z' })));

        expect(await check()).toEqual({ outcome: 'pending' });

        expect(await db.get('items', 'item-1')).toEqual(localItem('item-1'));
        expect(server.requests.rows).toEqual([]);
        expect(server.reports).toEqual([]);
    });

    it('a row that only started to differ at the second look is left for the next check', async () => {
        await inSync('item-1');
        await db.put('items', localItem('item-ghost'));
        server.before('pull', () => server.store('item', serverItem('item-1', { updatedTs: T2 })));

        const result = await check();

        // Seen once, so not confirmed: it is still "in flight" at the last look, and the next check decides.
        expect(result).toMatchObject({ outcome: 'repaired', repaired: 1, notCompared: 1 });
        expect(await db.get('items', 'item-1')).toEqual(localItem('item-1'));
        expect(server.requests.rows).toEqual([[{ entityType: 'item', entityId: 'item-ghost' }]]);
    });

    it('a row the server changed again after the last look is not replaced by a version nobody confirmed', async () => {
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        server.before('rows', () => server.store('item', serverItem('item-1', { title: 'Moved again', updatedTs: '2026-12-26T09:00:00.000Z' })));

        expect(await check()).toEqual({ outcome: 'pending' });

        expect(await db.get('items', 'item-1')).toEqual(localItem('item-1'));
    });
});

describe('rows only this device has', () => {
    it('one created after the check began is not removed', async () => {
        await db.put('items', localItem('item-ghost'));
        const created = localItem('item-new', { title: 'Captured while the check ran' });
        // Written without its op on purpose: even then the check has no proof it predates the request.
        server.before('pull', () => db.put('items', created).then(() => undefined));

        await check();

        expect(await db.get('items', 'item-new')).toEqual(created);
        expect(await db.get('items', 'item-ghost')).toBeUndefined();
    });

    it('one the server turns out to have after all is not removed', async () => {
        await db.put('items', localItem('item-1'));
        server.before('rows', () => server.store('item', serverItem('item-1')));

        expect(await check()).toEqual({ outcome: 'pending' });

        expect(await db.get('items', 'item-1')).toEqual(localItem('item-1'));
    });

    // Known gap 2 of the plan: this device's delete was acknowledged, and another tab or the
    // Service Worker then applied an older pulled op and put the row back. Nothing would ever
    // remove it again — except this.
    it('a row put back after this device’s delete was acknowledged is removed', async () => {
        await inSync('item-kept');
        await db.put('items', localItem('item-deleted', { title: 'Restored by a stale pull in another tab' }));

        expect(await check()).toMatchObject({ outcome: 'repaired', rows: [{ entityId: 'item-deleted', kind: 'extra', result: 'repaired' }] });

        expect(await db.get('items', 'item-deleted')).toBeUndefined();
        expect(await db.get('items', 'item-kept')).toBeDefined();
    });
});

describe('when the copy cannot be kept', () => {
    it('a full disk leaves the device’s row exactly as it is — the only copy of it is not destroyed', async () => {
        const onlyCopy = localItem('item-1', { title: 'Text that exists nowhere else' });
        await db.put('items', onlyCopy);
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        failCopyWrites();

        const result = await check();

        expect(await db.get('items', 'item-1')).toEqual(onlyCopy);
        expect(result).toMatchObject({ outcome: 'unresolved', repaired: 0, rows: [{ entityId: 'item-1', result: 'backupFailed' }] });
        expect(server.reports.map((report) => report.outcome)).toEqual(['unresolved']);
    });

    it('rows that need no copy are still repaired next to one whose copy failed', async () => {
        const onlyCopy = localItem('item-1', { title: 'Text that exists nowhere else' });
        await db.put('items', onlyCopy);
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        server.store('item', serverItem('item-lost'));
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        failCopyWrites();

        const result = await check();

        expect(result).toMatchObject({ outcome: 'unresolved', repaired: 1 });
        expect(await db.get('items', 'item-1')).toEqual(onlyCopy);
        expect(await db.get('items', 'item-lost')).toEqual(localItem('item-lost'));
    });

    it('a row the device lacks needs no copy, and is still restored', async () => {
        server.store('item', serverItem('item-lost'));
        failCopyWrites();

        expect(await check()).toMatchObject({ outcome: 'repaired', repaired: 1 });
    });
});

describe('a repair that does not stick', () => {
    const repairedOften = (now: string) => [
        {
            entityType: 'item',
            entityId: 'item-1',
            repairedAt: Array.from({ length: REPAIRS_PER_ROW_MAX }, (_, index) =>
                dayjs(now)
                    .subtract(index + 1, 'hour')
                    .toISOString(),
            ),
        },
    ];

    it('is not repeated: the row is reported and left, and the device does not count as verified', async () => {
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));

        const result = await verifyReplica(db, USER, { settleMs: 0, ledger: repairedOften(dayjs().toISOString()) });

        expect(result).toMatchObject({ outcome: 'unresolved', repaired: 0, rows: [{ entityId: 'item-1', result: 'notSticking' }] });
        expect(await db.get('items', 'item-1')).toEqual(localItem('item-1'));
        expect(server.requests.rows).toEqual([]);
    });

    it('other rows are still repaired', async () => {
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        server.store('item', serverItem('item-lost'));

        const result = await verifyReplica(db, USER, { settleMs: 0, ledger: repairedOften(dayjs().toISOString()) });

        expect(result).toMatchObject({ outcome: 'unresolved', repaired: 1 });
        expect(await db.get('items', 'item-lost')).toBeDefined();
    });

    it('repairs older than the window no longer count', async () => {
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        const longAgo = dayjs()
            .subtract(REPAIR_LEDGER_WINDOW_HOURS + 1, 'hour')
            .toISOString();

        const result = await verifyReplica(db, USER, { settleMs: 0, ledger: repairedOften(longAgo) });

        expect(result).toMatchObject({ outcome: 'repaired', repaired: 1 });
    });

    it('one check repairs once and looks once more — it never loops', async () => {
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        // Whatever the device stores, the server has moved on by the time of the final look.
        server.before('digest', () => server.store('item', serverItem('item-1', { updatedTs: '2026-12-26T09:00:00.000Z' })), 3);

        const result = await check();

        // The server moving on is a change in flight, not a repair that failed: the next check sees to it.
        expect(result).toMatchObject({ outcome: 'repaired', repaired: 1, notCompared: 1 });
        expect(server.requests.digest).toBe(3);
        expect(server.requests.rows).toHaveLength(1);
    });

    describe('ledgerAfter', () => {
        const now = '2026-12-26T10:00:00.000Z';
        const row = { entityType: 'item', entityId: 'item-1' };

        it('starts an entry for a row repaired for the first time', () => {
            expect(ledgerAfter([], [row], now)).toEqual([{ ...row, repairedAt: [now] }]);
        });

        it('adds to the entry of a row repaired before', () => {
            const earlier = '2026-12-26T09:00:00.000Z';
            expect(ledgerAfter([{ ...row, repairedAt: [earlier] }], [row], now)).toEqual([{ ...row, repairedAt: [earlier, now] }]);
        });

        it('forgets repairs older than the window, and rows with none left', () => {
            const old = dayjs(now).subtract(REPAIR_LEDGER_WINDOW_HOURS, 'hour').subtract(1, 'minute').toISOString();
            expect(
                ledgerAfter(
                    [
                        { ...row, repairedAt: [old] },
                        { entityType: 'item', entityId: 'item-2', repairedAt: [old] },
                    ],
                    [row],
                    now,
                ),
            ).toEqual([{ ...row, repairedAt: [now] }]);
        });
    });
});

describe('servers and sessions that cannot answer', () => {
    async function driftedDevice() {
        await db.put('items', localItem('item-ghost'));
        return localItem('item-ghost');
    }

    it.each([
        ['a server without the routes', new ReplicaCheckUnsupportedError('GET /sync/digest')],
        ['a dead session', new SyncAuthError('GET /sync/digest')],
        ['an account not signed in on this device', new SessionUserMismatchError('GET /sync/digest')],
        ['no network', new TypeError('fetch failed')],
    ])('%s: the check fails as that, and changes nothing', async (_name, failure) => {
        const ghost = await driftedDevice();
        vi.mocked(fetchReplicaDigest).mockRejectedValue(failure);

        await expect(check()).rejects.toBe(failure);

        expect(await db.get('items', 'item-ghost')).toEqual(ghost);
        expect(server.reports).toEqual([]);
    });

    it('a failure half-way (rows cannot be fetched) changes nothing', async () => {
        const ghost = await driftedDevice();
        server.before('rows', () => {
            throw new TypeError('fetch failed');
        });

        await expect(check()).rejects.toThrow('fetch failed');

        expect(await db.get('items', 'item-ghost')).toEqual(ghost);
    });

    it('a report that cannot be sent does not undo or fail the repair', async () => {
        await driftedDevice();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        server.before('report', () => {
            throw new TypeError('fetch failed');
        });

        expect(await check()).toMatchObject({ outcome: 'repaired', repaired: 1 });
    });
});

describe('a server and a client of different ages', () => {
    // A server from before an entity type exists lists none of its rows: they are not "extra".
    it('rows of a type the server does not serve are neither compared nor removed', async () => {
        await inSync('item-1');
        const person = { _id: 'person-1', userId: USER, name: 'Known to this build only', createdTs: T1, updatedTs: T1 } as StoredPerson;
        await db.put('people', person);
        server.servedTypes = ['item'];

        expect(await check()).toEqual({ outcome: 'verified' });

        expect(await db.get('people', 'person-1')).toEqual(person);
        expect(server.requests.rows).toEqual([]);
        // The digests could not be equal (the device's covers more types), so the device says it matched.
        expect(server.reports).toEqual([{ expectUserId: USER, outcome: 'matched', rows: [], rowsOmitted: 0 }]);
    });

    it('a server that serves none of this build’s types proves nothing: the check is unsupported', async () => {
        server.servedTypes = [];

        await expect(check()).rejects.toBeInstanceOf(ReplicaCheckUnsupportedError);
    });

    // The request names the types this build knows, so a newer server's extra type never reaches it.
    it('asks only for the types this build can store', async () => {
        await check();

        expect(vi.mocked(fetchReplicaDigest).mock.calls[0]?.[1].types).toEqual([
            'item',
            'routine',
            'person',
            'workContext',
            'reviewInbox',
            'itemBrief',
            'claudeAsk',
        ]);
    });
});

describe('several accounts on one device', () => {
    beforeEach(() => addAccount(OTHER_USER));

    it('checks the named account and leaves every other account’s rows alone', async () => {
        const theirs = localItem('item-theirs', { userId: OTHER_USER });
        await db.put('items', theirs);
        await db.put('items', localItem('item-ghost'));

        await check(USER);

        expect(await db.get('items', 'item-theirs')).toEqual(theirs);
        expect(await db.get('items', 'item-ghost')).toBeUndefined();
    });

    it('another account’s unsent changes do not stop this account’s check', async () => {
        await db.put('items', localItem('item-theirs', { userId: OTHER_USER }));
        await commitLocalChange(db, rowUpdated('item', localItem('item-theirs', { userId: OTHER_USER, updatedTs: T2 })));

        expect(await check(USER)).toEqual({ outcome: 'verified' });
    });

    // A move between accounts that only half arrived: the server says the row is this account's,
    // the device still holds it under the other one.
    it('a row held under the wrong account is replaced by the server’s, and the old copy kept', async () => {
        const underOther = localItem('item-moved', { userId: OTHER_USER });
        await db.put('items', underOther);
        server.store('item', serverItem('item-moved', { updatedTs: T2 }));

        expect(await check(USER)).toMatchObject({ outcome: 'repaired', repaired: 1 });

        expect(await db.get('items', 'item-moved')).toEqual(localItem('item-moved', { updatedTs: T2 }));
        expect((await readReplacedRows(USER)).map((kept) => kept.row)).toEqual([underOther]);
    });

    it('…but not while that row has an unsent edit under the other account', async () => {
        const underOther = localItem('item-moved', { userId: OTHER_USER });
        await db.put('items', underOther);
        await commitLocalChange(db, rowUpdated('item', underOther));
        server.store('item', serverItem('item-moved', { updatedTs: T2 }));

        expect(await check(USER)).toEqual({ outcome: 'pending' });

        expect(await db.get('items', 'item-moved')).toEqual(underOther);
    });

    it('an account that is not on this device is not checked', async () => {
        expect(await check('user-gone')).toEqual({ outcome: 'skipped', reason: 'accountRemoved' });
    });

    it('an account signed out while its check ran gets nothing written back', async () => {
        server.store('item', serverItem('item-lost'));
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        server.before('rows', () => removeAccountAndData(USER, db));

        await check(USER);

        expect(await db.getAllFromIndex('items', 'userId', USER)).toEqual([]);
        expect(await readReplacedRows(USER)).toEqual([]);
    });
});

describe('an account that leaves the device while its stale row is being repaired', () => {
    async function staleRow() {
        await db.put('items', localItem('item-1', { title: 'The text of an account that signed out' }));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
    }

    it('signed out before the copies are taken: no copy is written', async () => {
        await staleRow();
        const add = vi.spyOn(IDBObjectStore.prototype, 'add');
        server.before('rows', () => removeAccountAndData(USER, db));

        await check();

        expect(add.mock.contexts.filter((store) => (store as IDBObjectStore).name === 'replacedRows')).toEqual([]);
        expect(await readReplacedRows(USER)).toEqual([]);
    });

    // The sign-out's own wipe of the copies ran before they were written: nothing else would remove them.
    it('gone by the time of the repair: the copies just written are deleted again', async () => {
        await staleRow();
        whenCopiesAreWritten(() => void db.delete('accounts', USER));

        await check();

        expect(await db.get('items', 'item-1')).toMatchObject({ updatedTs: T1 });
        expect(await readReplacedRows(USER)).toEqual([]);
    });
});

describe('a badly drifted device', () => {
    const idInBucket = (bucket: number, used: Set<string>) => {
        const id = Array.from({ length: 5000 }, (_, index) => `item-${bucket}-${index}`).find(
            (candidate) => bucketOf(candidate) === bucket && !used.has(candidate),
        );
        if (!id) throw new Error(`no id found for bucket ${bucket}`);
        return id;
    };

    it('asks for versions and rows in requests the server accepts, and repairs them all', async () => {
        const ids = Array.from({ length: 256 }, (_, bucket) => idInBucket(bucket, new Set()));
        const extra = Array.from({ length: 200 }, (_, index) => `item-extra-${index}`);
        for (const id of [...ids, ...extra]) server.store('item', serverItem(id));

        const result = await check();

        expect(result).toMatchObject({ outcome: 'repaired', repaired: 456 });
        expect(server.requests.versions.map((buckets) => buckets.length)).toEqual([64, 64, 64, 64, 64, 64, 64, 64]);
        expect(server.requests.rows.map((refs) => refs.length)).toEqual([200, 200, 56]);
        expect(await db.count('items')).toBe(456);
        // The report carries what fits, and says how much it left out.
        expect(server.reports.map(({ rows, rowsOmitted }) => [rows.length, rowsOmitted])).toEqual([[200, 256]]);
    });
});
