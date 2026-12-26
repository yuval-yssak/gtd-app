import type { IDBPDatabase } from 'idb';
import { clearAccountReauthAfterSuccessfulSync, isAccountFlaggedForReauth } from '../contexts/accountReauthEvents';
import type { MyDB } from '../types/MyDB';
import { getActiveAccount } from './accountHelpers';
import { syncSingleUser } from './multiUserSync';
import { flushSyncQueue, isTerminalPullFailure, pullFromServer } from './syncHelpers';
import { countQueuedOpsForUser } from './syncRecovery';

/**
 * Brings one account up to date after the server announced a change to it. Pulls directly wherever it
 * can; the session is switched only for another account's queued changes (a push goes out as whoever
 * the session is) and to find out why the server refused another account.
 *
 * `awaitsBootstrap`: the account has no cursor yet, so only a sync pass, which bootstraps, may touch it.
 */
export async function syncAnnouncedAccount(db: IDBPDatabase<MyDB>, userId: string): Promise<'synced' | 'awaitsBootstrap'> {
    if (!(await db.get('syncCursors', userId))) {
        return 'awaitsBootstrap';
    }
    const isActive = (await getActiveAccount(db))?.id === userId;
    if (!isActive && (await countQueuedOpsForUser(db, userId)) > 0) {
        await syncSingleUser(db, userId);
        return 'synced';
    }
    if (isActive) {
        await flushSyncQueue(db, { userIdFilter: userId });
    }
    await pullDirectly(db, userId).catch((err: unknown) => {
        // Asked under the active account's cookie, so the refusal may be about that one.
        if (isActive || !isTerminalPullFailure(err)) {
            throw err;
        }
        return syncSingleUser(db, userId);
    });
    return 'synced';
}

async function pullDirectly(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    // Read before the pull: a success may only clear a flag that predates it. One raised meanwhile
    // reports a new failure and must survive.
    const wasFlaggedBefore = isAccountFlaggedForReauth(userId);
    await pullFromServer(db, userId);
    if (wasFlaggedBefore) {
        clearAccountReauthAfterSuccessfulSync(userId);
    }
}
