import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));

import dayjs from 'dayjs';
import { pushSyncOps } from '#api/syncClient';
import { flushQueueForSessionUser } from '../db/backgroundSync';
import type { MyDB } from '../types/MyDB';
import { openTestDB } from './openTestDB';

// The Service Worker's background flush must scope itself to the user the COOKIE authenticates as,
// never to IDB's `activeAccount` — the local-first account switch writes only IDB, so the two can
// legitimately diverge until a foreground tab runs reconcileActiveSessionCookie. These tests pin
// that invariant at the seam the SW uses (the session-user resolver is injected).

let db: IDBPDatabase<MyDB>;

async function queueOpFor(userId: string, entityId: string): Promise<void> {
    await db.add('syncOperations', {
        userId,
        opType: 'delete',
        entityType: 'item',
        entityId,
        queuedAt: dayjs().toISOString(),
        snapshot: null,
    });
}

beforeEach(async () => {
    db = await openTestDB();
    await db.put('deviceMeta', { _id: 'local', deviceId: 'dev-test', flushingTs: null });
});

afterEach(() => {
    vi.clearAllMocks();
    db.close();
});

describe('flushQueueForSessionUser', () => {
    it('flushes only the session user’s ops even when IDB activeAccount points elsewhere (offline-switch drift)', async () => {
        // Offline switch happened: IDB says user-b is active, but the cookie still authenticates
        // as user-a. A queued delete for user-a must flush; user-b's op must NOT ride along.
        await db.put('activeAccount', { userId: 'user-b' }, 'active');
        await queueOpFor('user-a', 'a-item');
        await queueOpFor('user-b', 'b-item');

        const flushed = await flushQueueForSessionUser(db, async () => 'user-a');

        expect(flushed).toBe('user-a');
        const calls = vi.mocked(pushSyncOps).mock.calls;
        expect(calls).toHaveLength(1);
        const [call] = calls;
        if (!call) throw new Error('expected one push');
        const [, ops] = call;
        expect(ops.map((op) => op.entityId)).toEqual(['a-item']);
        // user-b's op stays queued for the post-reconcile foreground flush.
        const remaining = await db.getAll('syncOperations');
        expect(remaining.map((op) => op.entityId)).toEqual(['b-item']);
    });

    it('skips entirely when no session is reachable (offline / signed out)', async () => {
        await queueOpFor('user-a', 'a-item');

        const flushed = await flushQueueForSessionUser(db, async () => null);

        expect(flushed).toBeNull();
        expect(pushSyncOps).not.toHaveBeenCalled();
        expect(await db.getAll('syncOperations')).toHaveLength(1);
    });
});
