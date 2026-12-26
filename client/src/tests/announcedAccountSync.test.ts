import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));
vi.mock('#api/accountApi', async () => await import('../api/accountApi.mock.ts'));
vi.mock('../lib/authClient', () => ({
    authClient: {
        multiSession: {
            setActive: vi.fn(async () => undefined),
            listDeviceSessions: vi.fn(async () => ({
                data: [
                    { user: { id: 'user-a' }, session: { token: 'token-a' } },
                    { user: { id: 'user-b' }, session: { token: 'token-b' } },
                ],
            })),
        },
    },
}));

import dayjs from 'dayjs';
// Loaded before anything that reaches it through the module graph: its mock re-exports the real module,
// and resolving it for the first time from inside that graph deadlocks the module runner.
import '#api/accountApi';
import { BootstrapRequiredError, fetchBootstrap, fetchSyncOps, pushSyncOps, SessionUserMismatchError, SyncAuthError } from '#api/syncClient';
import { syncAnnouncedAccount } from '../db/announcedAccountSync';
import { authClient } from '../lib/authClient';
import type { MyDB } from '../types/MyDB';
import { openTestDB, seedAccountOnDevice } from './openTestDB';

const ACTIVE = 'user-a';
const OTHER = 'user-b';
const upToDate = { ops: [], serverTs: '2025-01-02T00:00:00.000Z', serverId: '' };

let db: IDBPDatabase<MyDB>;

beforeEach(async () => {
    db = await openTestDB();
    await db.put('deviceMeta', { _id: 'local', deviceId: 'dev-test', flushingTs: null });
    for (const userId of [ACTIVE, OTHER]) {
        await seedAccountOnDevice(db, userId);
        await db.put('syncCursors', { userId, lastSyncedTs: '2025-01-01T00:00:00.000Z', lastSyncedId: '' });
    }
    await db.put('activeAccount', { userId: ACTIVE }, 'active');
    vi.mocked(fetchSyncOps).mockResolvedValue(upToDate);
});

afterEach(() => {
    vi.mocked(fetchSyncOps).mockReset();
    vi.clearAllMocks();
    db.close();
});

function queueDeleteFor(userId: string) {
    return db.add('syncOperations', { userId, opType: 'delete', entityType: 'item', entityId: 'item-1', queuedAt: dayjs().toISOString(), snapshot: null });
}

describe('syncAnnouncedAccount', () => {
    it('pulls an account that is not the active one without switching the session', async () => {
        await syncAnnouncedAccount(db, OTHER);

        expect(fetchSyncOps).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectUserId: OTHER }));
        expect(authClient.multiSession.setActive).not.toHaveBeenCalled();
    });

    it("pushes the active account's queued changes before pulling", async () => {
        await queueDeleteFor(ACTIVE);

        await syncAnnouncedAccount(db, ACTIVE);

        expect(pushSyncOps).toHaveBeenCalledTimes(1);
        expect(fetchSyncOps).toHaveBeenCalledTimes(1);
    });

    it('switches the session for another account with queued changes: a push goes out as the session', async () => {
        await queueDeleteFor(OTHER);

        await syncAnnouncedAccount(db, OTHER);

        expect(authClient.multiSession.setActive).toHaveBeenCalledWith({ sessionToken: 'token-b' });
        expect(pushSyncOps).toHaveBeenCalledTimes(1);
    });

    // A pull from the beginning would store a cursor, and the account would then never be bootstrapped
    // although the history before the purge floor is gone.
    it.each([ACTIVE, OTHER])('sends nothing for %s before its first bootstrap, and says so', async (userId) => {
        await db.delete('syncCursors', userId);

        expect(await syncAnnouncedAccount(db, userId)).toBe('awaitsBootstrap');

        expect(fetchSyncOps).not.toHaveBeenCalled();
        expect(fetchBootstrap).not.toHaveBeenCalled();
        expect(await db.get('syncCursors', userId)).toBeUndefined();
    });

    // The direct request goes out under the active account's cookie, so a refusal says nothing certain
    // about the other account: only a pass under its own session can tell, and recover.
    it.each([
        ['401', () => new SyncAuthError('GET /sync/pull')],
        ['409', () => new BootstrapRequiredError('GET /sync/pull')],
        ['412', () => new SessionUserMismatchError('GET /sync/pull')],
    ])('retries another account under its own session after a %s', async (_status, makeError) => {
        vi.mocked(fetchSyncOps).mockRejectedValueOnce(makeError());

        await syncAnnouncedAccount(db, OTHER);

        expect(authClient.multiSession.setActive).toHaveBeenCalledWith({ sessionToken: 'token-b' });
        expect(fetchSyncOps).toHaveBeenCalledTimes(2);
    });

    it("reports the active account's expired session to the caller", async () => {
        vi.mocked(fetchSyncOps).mockRejectedValueOnce(new SyncAuthError('GET /sync/pull'));

        await expect(syncAnnouncedAccount(db, ACTIVE)).rejects.toThrow(SyncAuthError);
    });
});
