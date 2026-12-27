import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));
vi.mock('#api/accountApi', async () => await import('../api/accountApi.mock.ts'));
vi.mock('../lib/authClient', () => ({
    authClient: {
        // The session cookie's account, as the server sees it.
        getSession: vi.fn(async () => ({ data: { user: { id: 'user-a' } } })),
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
import { resetAccountChoicesForTests, whilePivoting } from '../db/activeAccountChoice';
import { syncAnnouncedAccount } from '../db/announcedAccountSync';
import { withSessionGate } from '../db/syncHelpers';
import { authClient } from '../lib/authClient';
import type { MyDB } from '../types/MyDB';
import { deferred } from './deferred';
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
    resetAccountChoicesForTests();
    vi.mocked(fetchSyncOps).mockReset();
    vi.clearAllMocks();
    vi.mocked(authClient.multiSession.listDeviceSessions).mockImplementation(
        async () =>
            ({
                data: [
                    { user: { id: 'user-a' }, session: { token: 'token-a' } },
                    { user: { id: 'user-b' }, session: { token: 'token-b' } },
                ],
            }) as never,
    );
    db.close();
});

function queueDeleteFor(userId: string) {
    return db.add('syncOperations', { userId, opType: 'delete', entityType: 'item', entityId: 'item-1', queuedAt: dayjs().toISOString(), snapshot: null });
}

describe('syncAnnouncedAccount', () => {
    // Mid-pass the active pointer names the account being synced. Taking it for "the active
    // account" pushed its queued changes without the session gate, under a cookie about to move back.
    it('an account a sync pass is on right now gets its queued changes pushed through the session pivot', async () => {
        await queueDeleteFor(OTHER);
        await db.put('activeAccount', { userId: OTHER }, 'active');

        await whilePivoting(ACTIVE, async () => {
            await syncAnnouncedAccount(db, OTHER);
        });

        expect(authClient.multiSession.setActive).toHaveBeenCalledWith({ sessionToken: 'token-b' });
        expect(pushSyncOps).toHaveBeenCalledTimes(1);
    });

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

// A sync pass has the session cookie (and the active pointer) on another account. The user's own
// account must not be sent through `syncSingleUser` for that: it needs a session-list entry to
// pivot to, and a device with one account has none — the queued change stayed unsent and the pull
// was skipped.
describe('syncAnnouncedAccount — the user’s own account while a sync pass is running', () => {
    /** A pass that started on the user's account and holds the session gate until `end()`. */
    function passInFlight() {
        const pass = deferred();
        const ended = withSessionGate(() => whilePivoting(ACTIVE, () => pass.promise));
        return {
            end: async () => {
                pass.resolve();
                await ended;
            },
        };
    }

    it('on a device with one account: the queued change is sent once the pass ends, and the pull is made', async () => {
        vi.mocked(authClient.multiSession.listDeviceSessions).mockResolvedValue({ data: [] } as never);
        await queueDeleteFor(ACTIVE);
        const pass = passInFlight();

        const synced = syncAnnouncedAccount(db, ACTIVE);
        await new Promise((resolve) => setTimeout(resolve, 20));
        // The cookie may be on another account for as long as the pass runs.
        expect(pushSyncOps).not.toHaveBeenCalled();
        await pass.end();

        expect(await synced).toBe('synced');
        expect(pushSyncOps).toHaveBeenCalledTimes(1);
        expect(fetchSyncOps).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectUserId: ACTIVE }));
        expect(authClient.multiSession.setActive).not.toHaveBeenCalled();
        expect(await db.count('syncOperations')).toBe(0);
    });

    it('with nothing queued it is pulled at once: a pull names its account and needs no session', async () => {
        const pass = passInFlight();

        await syncAnnouncedAccount(db, ACTIVE);

        expect(fetchSyncOps).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectUserId: ACTIVE }));
        expect(authClient.multiSession.setActive).not.toHaveBeenCalled();
        await pass.end();
    });

    it('its expired session is reported to the caller, not retried through a pivot', async () => {
        vi.mocked(fetchSyncOps).mockRejectedValueOnce(new SyncAuthError('GET /sync/pull'));
        const pass = passInFlight();

        await expect(syncAnnouncedAccount(db, ACTIVE)).rejects.toThrow(SyncAuthError);

        expect(authClient.multiSession.setActive).not.toHaveBeenCalled();
        await pass.end();
    });

    // The pointer names the account the pass is on; the user is still on their own.
    it('the account the pass is on is still "another account": its pull refusal is retried under its own session', async () => {
        await db.put('activeAccount', { userId: OTHER }, 'active');
        vi.mocked(fetchSyncOps).mockRejectedValueOnce(new SyncAuthError('GET /sync/pull'));

        await whilePivoting(ACTIVE, async () => {
            await syncAnnouncedAccount(db, OTHER);
        });

        expect(authClient.multiSession.setActive).toHaveBeenCalledWith({ sessionToken: 'token-b' });
        expect(fetchSyncOps).toHaveBeenCalledTimes(2);
    });
});
