/**
 * What the replica check last concluded for each account, for Settings → "Check sync now".
 * Per-context module state, like `syncFreshness`: a store React reads with `useSyncExternalStore`.
 */

export type ReplicaCheckPhase =
    /** No check has run in this page session. */
    | 'idle'
    | 'checking'
    /** The device's rows equal the server's. */
    | 'verified'
    /** They differed, were repaired, and are equal now. */
    | 'repaired'
    /** They differ and the check could not make them equal. */
    | 'unresolved'
    /** Something differs but is still moving; the check looks again shortly. */
    | 'pending'
    /** The account has changes the server has not received; the check waits for them. */
    | 'waitingForUnsent'
    /** The check did not complete; `reason` says why. */
    | 'failed'
    /** This server has no replica check. */
    | 'unsupported';

export interface ReplicaCheckStatus {
    phase: ReplicaCheckPhase;
    /** ISO datetime the phase was reached. */
    at?: string;
    /** Rows the check repaired, when it repaired any. */
    repaired?: number;
    /** With `failed`: why. Absent reads as `unreachable`. */
    reason?: ReplicaCheckFailureReason;
    /** With `waitingForUnsent`: ISO datetime since which changes have been unsent, once that is a day or more. */
    stuckSince?: string;
}

export type ReplicaCheckFailureReason =
    /** Offline, no answer in time, a dropped connection. */
    | 'unreachable'
    /** The account's session is dead, or it is not signed in on this device. */
    | 'signedOut'
    /** The server answered with an error. */
    | 'serverError'
    /** Anything else: a bug in the check. */
    | 'error';

type Listener = () => void;

const IDLE: ReplicaCheckStatus = { phase: 'idle' };
const statuses = new Map<string, ReplicaCheckStatus>();
const listeners = new Set<Listener>();
const changes = { version: 0 };

export function setReplicaCheckStatus(userId: string, status: ReplicaCheckStatus): void {
    statuses.set(userId, status);
    changes.version += 1;
    for (const listener of listeners) {
        listener();
    }
}

export function replicaCheckStatusOf(userId: string): ReplicaCheckStatus {
    return statuses.get(userId) ?? IDLE;
}

export function subscribeToReplicaCheckStatus(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** Snapshot for `useSyncExternalStore`: changes whenever any account's status does. */
export function replicaCheckStatusVersion(): number {
    return changes.version;
}

export function _resetReplicaCheckStatusForTests(): void {
    statuses.clear();
    listeners.clear();
    changes.version = 0;
}
