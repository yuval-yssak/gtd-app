/**
 * Whether what the device shows has been checked with the server. The UI renders from IndexedDB
 * whatever the network does, so it needs a separate signal to say a copy may be out of date.
 *
 * An account counts as verified once a pull (or bootstrap) from the server has been applied in this
 * page session, and stops counting when the browser goes offline. On a hanging network ("lie-fi")
 * no pull ever lands, so the account simply stays unverified while every screen still renders.
 *
 * A finished pull only says the server was reached. That the device HOLDS what the server holds is
 * a second fact, proven by the replica check (db/verifyReplica.ts): the fingerprint over every
 * row's id and version matched. The badge on an entity needs both (`isReplicaVerified`); "have we
 * reached the server" (the status bar, the refresh label) needs only the first.
 *
 * Per-context module state: a Service Worker pull marks nothing here; the tab re-reads what it stored,
 * and the tab's own next pull marks the account.
 */

import { isBrowserOffline } from './onlineStatus';

export type Freshness = 'current' | 'unverified' | 'unsynced';

type Listener = () => void;

// External store state, mutated only through the functions below.
const verifiedUserIds = new Set<string>();
/** Accounts whose fingerprint matched the server's in this page session. */
const matchedUserIds = new Set<string>();
/** The server has no replica check (it predates it, or was rolled back): nothing can be proven against it. */
const replicaCheck = { isUnsupported: false };
const listeners = new Set<Listener>();
const changes = { version: 0 };

function announceChange(): void {
    changes.version += 1;
    for (const listener of listeners) {
        listener();
    }
}

/**
 * Records that `userId`'s data has just been checked with the server. Announces every time, not only
 * on the first mark: a pull also follows pushes made by the Service Worker, which emptied the queue
 * without telling this context.
 */
export function markVerifiedWithNetwork(userId: string): void {
    // A response that landed just as the connection dropped proves nothing about what comes next;
    // the `offline` handler has already forgotten, and this must not undo it.
    if (isBrowserOffline()) {
        return;
    }
    verifiedUserIds.add(userId);
    announceChange();
}

/** The connection is gone: nothing on screen is known to match the server any more. */
export function forgetNetworkVerification(): void {
    verifiedUserIds.clear();
    announceChange();
}

/** A pull for `userId` failed: the device may have missed changes, so its copy is unverified again. */
export function forgetNetworkVerificationFor(userId: string): void {
    verifiedUserIds.delete(userId);
    announceChange();
}

export function isVerifiedWithNetwork(userId: string): boolean {
    return verifiedUserIds.has(userId);
}

/** The replica check found `userId`'s rows equal to the server's (at once, or after a repair). */
export function markReplicaMatched(userId: string): void {
    matchedUserIds.add(userId);
    replicaCheck.isUnsupported = false;
    announceChange();
}

/** A check found `userId`'s rows different and could not make them equal: the match no longer holds. */
export function forgetReplicaMatch(userId: string): void {
    matchedUserIds.delete(userId);
    announceChange();
}

/**
 * The server answered that it has no replica check. No match can be claimed, and none is: against
 * such a server the badge falls back to what it meant before the check existed — a pull landed.
 * The alternative, calling every row unverified for as long as an old server is deployed, would
 * tell the user something is wrong when nothing they can act on is.
 */
export function markReplicaCheckUnsupported(): void {
    replicaCheck.isUnsupported = true;
    announceChange();
}

export function hasReplicaMatched(userId: string): boolean {
    return matchedUserIds.has(userId);
}

/** What the freshness badge asks: is `userId`'s copy on this device known to equal the server's? */
export function isReplicaVerified(userId: string): boolean {
    return isVerifiedWithNetwork(userId) && (matchedUserIds.has(userId) || replicaCheck.isUnsupported);
}

/** Device-wide: has anything been checked with the server since the page loaded or reconnected? */
export function isAnyAccountVerified(): boolean {
    return verifiedUserIds.size > 0;
}

/** A change was queued for the server, or a push drained some — open items re-check their queue. */
export function notifySyncQueueChanged(): void {
    announceChange();
}

export function subscribeToSyncFreshness(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** Snapshot for `useSyncExternalStore`: changes whenever any freshness input does. */
export function syncFreshnessVersion(): number {
    return changes.version;
}

/**
 * Unsynced outranks unverified: a local change the server has not received is the more specific
 * (and more important) thing to tell the user, whether or not the rest was checked.
 */
export function entityFreshness({ isOwnerVerified, hasPendingLocalChanges }: { isOwnerVerified: boolean; hasPendingLocalChanges: boolean }): Freshness {
    if (hasPendingLocalChanges) return 'unsynced';
    return isOwnerVerified ? 'current' : 'unverified';
}

export function _resetSyncFreshnessForTests(): void {
    verifiedUserIds.clear();
    matchedUserIds.clear();
    replicaCheck.isUnsupported = false;
    listeners.clear();
    changes.version = 0;
}
