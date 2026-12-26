import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __queueOpWithoutRowForTests as queueSyncOp } from '../db/localWrite';
import { waitForPendingFlush } from '../db/syncHelpers';
import { subscribeToSyncFreshness } from '../lib/syncFreshness';
import type { MyDB, StoredItem, StoredRsvpOpPayload } from '../types/MyDB';
import { openTestDB } from './openTestDB';

// Mock sync API calls so they don't attempt to reach the server during tests
vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));

const USER_ID = 'user-1';

function makeItem(id: string): StoredItem {
    return {
        _id: id,
        userId: USER_ID,
        status: 'inbox',
        title: 'Test item',
        createdTs: '2025-01-01T00:00:00.000Z',
        updatedTs: '2025-01-01T00:00:00.000Z',
    };
}

let db: IDBPDatabase<MyDB>;

beforeEach(async () => {
    db = await openTestDB();
    // queueSyncOp now derives the op's owning userId from the active account when one isn't passed
    // explicitly. Seeding an account + activeAccount keeps the existing coalescing tests focused on
    // the merge logic instead of the ownership inference path (which has its own dedicated tests).
    await db.put('accounts', { id: USER_ID, email: 'a@example.com', name: 'A', image: null, provider: 'google', addedAt: 1 });
    await db.put('activeAccount', { userId: USER_ID }, 'active');
});

afterEach(async () => {
    // Wait for any fire-and-forget flush from queueSyncOp to finish before closing the DB.
    // Without this, the flush's IDB operations will throw InvalidStateError from fake-indexeddb.
    await waitForPendingFlush();
    db.close();
});

describe('queueSyncOp coalescing', () => {
    it('create then update collapses into a single create carrying the latest snapshot', async () => {
        const id = 'item-a';
        const original = makeItem(id);
        const updated = { ...original, title: 'Updated title' };

        await queueSyncOp(db, { opType: 'create', entityType: 'item', entityId: id, snapshot: original });
        await queueSyncOp(db, { opType: 'update', entityType: 'item', entityId: id, snapshot: updated });

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(1);
        expect(ops[0]?.opType).toBe('create');
        expect((ops[0]?.snapshot as StoredItem | null)?.title).toBe('Updated title');
    });

    it('create then delete drops everything (item never reached the server)', async () => {
        const id = 'item-b';

        await queueSyncOp(db, { opType: 'create', entityType: 'item', entityId: id, snapshot: makeItem(id) });
        await queueSyncOp(db, { opType: 'delete', entityType: 'item', entityId: id, snapshot: null });

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(0);
    });

    it('update then delete collapses into a single delete op', async () => {
        const id = 'item-c';

        await queueSyncOp(db, { opType: 'update', entityType: 'item', entityId: id, snapshot: makeItem(id) });
        await queueSyncOp(db, { opType: 'delete', entityType: 'item', entityId: id, snapshot: null });

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(1);
        expect(ops[0]?.opType).toBe('delete');
        expect(ops[0]?.entityId).toBe(id);
    });

    it('two update ops on the same entity are NOT coalesced — each op carries its own snapshot', async () => {
        const id = 'item-d';
        const v1 = makeItem(id);
        const v2 = { ...v1, title: 'v2' };

        await queueSyncOp(db, { opType: 'update', entityType: 'item', entityId: id, snapshot: v1 });
        await queueSyncOp(db, { opType: 'update', entityType: 'item', entityId: id, snapshot: v2 });

        // update+update coalescing is intentionally skipped: both snapshots are kept
        // so the server always sees the intermediate state if needed.
        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(2);
        expect(ops.every((op) => op.opType === 'update')).toBe(true);
    });

    it('ops on different entities are not coalesced', async () => {
        const itemA = makeItem('item-e');
        const itemB = makeItem('item-f');

        await queueSyncOp(db, { opType: 'create', entityType: 'item', entityId: itemA._id, snapshot: itemA });
        await queueSyncOp(db, { opType: 'create', entityType: 'item', entityId: itemB._id, snapshot: itemB });

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(2);
    });
});

// Pinned before the queue rules moved into the atomic local-write helper (db/localWrite.ts).
describe('queueSyncOp — what a collapse keeps and announces', () => {
    const queuedAtOf = async () => (await db.getAll('syncOperations')).map((op) => op.queuedAt);

    function countQueueAnnouncements() {
        const listener = vi.fn();
        const unsubscribe = subscribeToSyncFreshness(listener);
        return { listener, unsubscribe };
    }

    it('an update folded into a pending create keeps the create at its place in the queue: same queuedAt, still ahead of later ops', async () => {
        await queueSyncOp(db, { opType: 'create', entityType: 'item', entityId: 'item-first', snapshot: makeItem('item-first') });
        const [createdAt] = await queuedAtOf();
        // A later millisecond, so the order below is decided by queuedAt and not by a tie.
        await new Promise((resolve) => setTimeout(resolve, 2));
        await queueSyncOp(db, { opType: 'create', entityType: 'item', entityId: 'item-second', snapshot: makeItem('item-second') });

        await queueSyncOp(db, { opType: 'update', entityType: 'item', entityId: 'item-first', snapshot: { ...makeItem('item-first'), title: 'Edited' } });

        const ops = (await db.getAll('syncOperations')).toSorted((a, b) => a.queuedAt.localeCompare(b.queuedAt));
        expect(ops.map((op) => `${op.opType}:${op.entityId}`)).toEqual(['create:item-first', 'create:item-second']);
        expect(ops[0]?.queuedAt).toBe(createdAt);
        expect((ops[0]?.snapshot as StoredItem | null)?.title).toBe('Edited');
    });

    it('announces a queued op, but not an update that folded into a create nor a delete that annihilated one', async () => {
        const { listener, unsubscribe } = countQueueAnnouncements();

        await queueSyncOp(db, { opType: 'create', entityType: 'item', entityId: 'item-a', snapshot: makeItem('item-a') });
        const afterCreate = listener.mock.calls.length;
        await queueSyncOp(db, { opType: 'update', entityType: 'item', entityId: 'item-a', snapshot: { ...makeItem('item-a'), title: 'Edited' } });
        const afterFoldedUpdate = listener.mock.calls.length;
        await queueSyncOp(db, { opType: 'delete', entityType: 'item', entityId: 'item-a', snapshot: null });
        const afterAnnihilation = listener.mock.calls.length;
        unsubscribe();

        // No device id in this file's database, so no flush runs and only the queueing itself can announce.
        expect(afterCreate).toBe(1);
        expect(afterFoldedUpdate).toBe(afterCreate);
        expect(afterAnnihilation).toBe(afterCreate);
        expect(await db.getAll('syncOperations')).toEqual([]);
    });

    it('a delete replaces several queued updates of its entity and leaves other entities alone', async () => {
        await queueSyncOp(db, { opType: 'update', entityType: 'item', entityId: 'item-a', snapshot: makeItem('item-a') });
        await queueSyncOp(db, { opType: 'update', entityType: 'item', entityId: 'item-b', snapshot: makeItem('item-b') });
        await queueSyncOp(db, { opType: 'update', entityType: 'item', entityId: 'item-a', snapshot: { ...makeItem('item-a'), title: 'Again' } });

        await queueSyncOp(db, { opType: 'delete', entityType: 'item', entityId: 'item-a', snapshot: null });

        const ops = await db.getAll('syncOperations');
        expect(ops.map((op) => `${op.opType}:${op.entityId}`).toSorted()).toEqual(['delete:item-a', 'update:item-b']);
    });
});

describe('queueSyncOp — gcalMeta + rsvp sidecars (Phase 4)', () => {
    function makeRsvpPayload(itemId: string, responseStatus: StoredRsvpOpPayload['responseStatus']): StoredRsvpOpPayload {
        return {
            itemId,
            calendarEventId: 'gcal-ev-1',
            calendarIntegrationId: 'int-1',
            responseStatus,
        };
    }

    it('stores gcalMeta on the queued op when provided', async () => {
        const item = makeItem('item-g');
        // Caller hands the SendUpdatesDialog choice in via the new optional field. Pre-fix the
        // destructure at the top of queueSyncOp silently dropped this, so verify it lands.
        await queueSyncOp(db, {
            opType: 'update',
            entityType: 'item',
            entityId: item._id,
            snapshot: item,
            gcalMeta: { sendUpdates: 'all' },
        });

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(1);
        const [op] = ops;
        if (!op) throw new Error('expected one op');
        expect(op.gcalMeta).toEqual({ sendUpdates: 'all' });
    });

    it('stores rsvp payload on the queued op when opType is rsvp', async () => {
        const itemId = 'item-h';
        const rsvp = makeRsvpPayload(itemId, 'accepted');
        await queueSyncOp(db, {
            opType: 'rsvp',
            entityType: 'item',
            entityId: itemId,
            snapshot: null,
            rsvp,
        });

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(1);
        const [op] = ops;
        if (!op) throw new Error('expected one op');
        expect(op.opType).toBe('rsvp');
        expect(op.snapshot).toBeNull();
        expect(op.rsvp).toEqual(rsvp);
    });

    it('does NOT coalesce two rsvp ops on the same entity — every RSVP replays in order', async () => {
        // Per plan: organizer gets the full sequence so the email log mirrors the user's clicks.
        const itemId = 'item-i';
        await queueSyncOp(db, {
            opType: 'rsvp',
            entityType: 'item',
            entityId: itemId,
            snapshot: null,
            rsvp: makeRsvpPayload(itemId, 'accepted'),
        });
        await queueSyncOp(db, {
            opType: 'rsvp',
            entityType: 'item',
            entityId: itemId,
            snapshot: null,
            rsvp: makeRsvpPayload(itemId, 'declined'),
        });

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(2);
        expect(ops.every((op) => op.opType === 'rsvp')).toBe(true);
        const statuses = ops.map((op) => op.rsvp?.responseStatus);
        expect(statuses).toEqual(['accepted', 'declined']);
    });

    it('keeps an update op and a rsvp op on the same entity as independent streams', async () => {
        // The create→update collapse must NOT touch the rsvp op (it lives in its own stream).
        const item = makeItem('item-j');
        await queueSyncOp(db, { opType: 'update', entityType: 'item', entityId: item._id, snapshot: item });
        await queueSyncOp(db, {
            opType: 'rsvp',
            entityType: 'item',
            entityId: item._id,
            snapshot: null,
            rsvp: makeRsvpPayload(item._id, 'tentative'),
        });

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(2);
        const opTypes = ops.map((op) => op.opType).sort();
        expect(opTypes).toEqual(['rsvp', 'update']);
    });

    it('rsvp ops are not collapsed by a subsequent delete on the same entity', async () => {
        // Delete clears the create/update/delete stream but must leave the rsvp stream alone.
        // The rsvp op outliving the local delete is still safe — server-side replay short-circuits
        // when the item is no longer a calendar item ('terminal' failure, surfaced in the panel).
        const item = makeItem('item-k');
        await queueSyncOp(db, {
            opType: 'rsvp',
            entityType: 'item',
            entityId: item._id,
            snapshot: null,
            rsvp: makeRsvpPayload(item._id, 'accepted'),
        });
        await queueSyncOp(db, { opType: 'delete', entityType: 'item', entityId: item._id, snapshot: null });

        const ops = await db.getAll('syncOperations');
        expect(ops).toHaveLength(2);
        const opTypes = ops.map((op) => op.opType).sort();
        expect(opTypes).toEqual(['delete', 'rsvp']);
    });
});
