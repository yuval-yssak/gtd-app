import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));

import { BootstrapRequiredError, fetchSyncOps, SessionUserMismatchError, SyncAuthError } from '#api/syncClient';
import { refreshAccountsFromServer } from '../db/refreshAccounts';
import { _resetSyncFreshnessForTests } from '../lib/syncFreshness';
import type { MyDB } from '../types/MyDB';
import { openTestDB, seedAccountOnDevice } from './openTestDB';

const ACTIVE = 'user-a';
const OTHER = 'user-b';

let db: IDBPDatabase<MyDB>;

async function seedSyncedAccount(userId: string) {
    await seedAccountOnDevice(db, userId);
    await db.put('syncCursors', { userId, lastSyncedTs: '2025-01-01T00:00:00.000Z', lastSyncedId: '' });
}

/** Answers each account's pull on its own terms. */
function answerPulls(answers: Record<string, () => Promise<{ ops: []; serverTs: string; serverId: string }>>) {
    vi.mocked(fetchSyncOps).mockImplementation(({ expectUserId }) => {
        const answer = answers[expectUserId];
        if (!answer) {
            throw new Error(`unexpected pull for ${expectUserId}`);
        }
        return answer();
    });
}

const upToDate = async () => ({ ops: [] as [], serverTs: '2025-01-02T00:00:00.000Z', serverId: '' });

beforeEach(async () => {
    db = await openTestDB();
    await db.put('deviceMeta', { _id: 'local', deviceId: 'dev-test', flushingTs: null });
    await seedSyncedAccount(ACTIVE);
    await seedSyncedAccount(OTHER);
    await db.put('activeAccount', { userId: ACTIVE }, 'active');
});

afterEach(() => {
    vi.mocked(fetchSyncOps).mockReset();
    _resetSyncFreshnessForTests();
    db.close();
});

describe('refreshAccountsFromServer', () => {
    it('reports each account the moment its own pull lands, without waiting for a slower one', async () => {
        const slow: { finish?: () => void } = {};
        answerPulls({
            [ACTIVE]: upToDate,
            [OTHER]: () =>
                new Promise((resolve) => {
                    slow.finish = () => void upToDate().then(resolve);
                }),
        });
        const refreshed: string[] = [];

        const refresh = refreshAccountsFromServer(db, (userId) => refreshed.push(userId));
        await vi.waitFor(() => expect(refreshed).toEqual([ACTIVE]));
        slow.finish?.();

        expect(await refresh).toEqual({ unreachableUserIds: [] });
        expect(refreshed).toEqual([ACTIVE, OTHER]);
    });

    it('leaves the active account as the user set it', async () => {
        answerPulls({ [ACTIVE]: upToDate, [OTHER]: upToDate });

        await refreshAccountsFromServer(db);

        expect(await db.get('activeAccount', 'active')).toEqual({ userId: ACTIVE });
    });

    it('names the accounts it could not reach the server for', async () => {
        answerPulls({ [ACTIVE]: upToDate, [OTHER]: () => Promise.reject(new TypeError('Failed to fetch')) });

        expect(await refreshAccountsFromServer(db)).toEqual({ unreachableUserIds: [OTHER] });
    });

    it.each([
        ['an expired session', () => new SyncAuthError('GET /sync/pull')],
        ['a reaped device', () => new BootstrapRequiredError('GET /sync/pull')],
        ['an account the server will not serve here', () => new SessionUserMismatchError('GET /sync/pull')],
    ])('leaves %s to the full sync, which knows how to recover', async (_cause, makeError) => {
        answerPulls({ [ACTIVE]: upToDate, [OTHER]: () => Promise.reject(makeError()) });

        expect(await refreshAccountsFromServer(db)).toEqual({ unreachableUserIds: [] });
    });

    it('skips an account that never bootstrapped here: a pull from the beginning may find purged history', async () => {
        await db.delete('syncCursors', OTHER);
        answerPulls({ [ACTIVE]: upToDate });

        await refreshAccountsFromServer(db);

        expect(fetchSyncOps).toHaveBeenCalledTimes(1);
    });
});
