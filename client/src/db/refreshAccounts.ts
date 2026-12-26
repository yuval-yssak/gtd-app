import type { IDBPDatabase } from 'idb';
import type { RefreshOutcome } from '../lib/refreshStatus';
import type { MyDB } from '../types/MyDB';
import { getLoggedInUserIds } from './accountHelpers';
import { isTerminalPullFailure, pullFromServer } from './syncHelpers';

/**
 * The quickest way to fresh data: pulls every account on this device at once, one request each. The
 * full sync also switches the session between accounts, pushes the queue and syncs calendars; none
 * of that may delay what the user is looking at. Works in the Service Worker too.
 *
 * Rejects only when the accounts cannot be read from the device. An account that never bootstrapped here is skipped (the full sync bootstraps it).
 */
export async function refreshAccountsFromServer(db: IDBPDatabase<MyDB>, onAccountRefreshed?: (userId: string) => void): Promise<RefreshOutcome> {
    const unreachable = await Promise.all((await syncedAccountIds(db)).map((userId) => refreshAccount(db, userId, onAccountRefreshed)));
    return { unreachableUserIds: unreachable.filter((userId) => userId !== undefined) };
}

async function syncedAccountIds(db: IDBPDatabase<MyDB>) {
    const [userIds, cursorUserIds] = await Promise.all([getLoggedInUserIds(db), db.getAllKeys('syncCursors')]);
    return userIds.filter((userId) => cursorUserIds.includes(userId));
}

/** Resolves the account's id when the server could not be reached for it. */
async function refreshAccount(db: IDBPDatabase<MyDB>, userId: string, onAccountRefreshed?: (userId: string) => void) {
    try {
        await pullFromServer(db, userId);
    } catch (err) {
        console.log('[refresh] pull did not land', { userId, err });
        // The server did answer, but the account needs a recovery only the full sync runs (sign-in, bootstrap).
        return isTerminalPullFailure(err) ? undefined : userId;
    }
    onAccountRefreshed?.(userId);
    return undefined;
}
