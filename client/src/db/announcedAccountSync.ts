import type { IDBPDatabase } from 'idb';
import { clearAccountReauthAfterSuccessfulSync, isAccountFlaggedForReauth } from '../contexts/accountReauthEvents';
import type { MyDB } from '../types/MyDB';
import { getIntendedActiveAccount } from './accountHelpers';
import { syncSingleUser } from './multiUserSync';
import { isTerminalPullFailure, pullFromServer } from './syncHelpers';
import { countQueuedOpsForUser } from './syncRecovery';
import { sendUnsentNow } from './unsentSends';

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
    const isOwn = (await getIntendedActiveAccount(db))?.id === userId;
    if ((await countQueuedOpsForUser(db, userId)) > 0) {
        // By the route the account needs, and leaving a send scheduled if any change stays queued.
        await sendUnsentNow(db, userId);
        if (!isOwn) {
            // Another account's send is a whole pass under its own session: it pulled too.
            return 'synced';
        }
    }
    await pullDirectly(db, userId).catch((err: unknown) => {
        // Another account's refusal may be about the cookie's account instead: only a pass under
        // its own session can tell. The user's own account has no other session to try.
        if (isOwn || !isTerminalPullFailure(err)) {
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
