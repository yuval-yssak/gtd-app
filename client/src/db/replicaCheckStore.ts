import dayjs from 'dayjs';
import { type DBSchema, type IDBPDatabase, type IDBPTransaction, openDB } from 'idb';

/**
 * What the replica check (db/verifyReplica.ts) keeps on the device: the local copy of every row a
 * repair replaced or removed, for 30 days, and each account's check state.
 *
 * A database of its OWN, not stores in `gtd-app`: adding a store there bumps that database's
 * version, and a build from before the bump can then no longer open it (VersionError) — a client
 * rollback would lock every user out of their offline data. A build that does not know this
 * database simply never opens it. The cost is that a repair and its backup cannot share one
 * transaction, so the order is fixed: the copy is committed here FIRST, and a row whose copy could
 * not be written (storage full) is not repaired.
 *
 * Opened per use and closed again (never held): a long-lived connection would block a future
 * upgrade of this database in every other tab, as `withAppDB` explains for the main one.
 */

const DB_NAME = 'gtd-replica-check';
const DB_VERSION = 1;

export const REPLACED_ROW_KEEP_DAYS = 30;

/** The copy of a row as this device held it, taken before the check replaced or removed it. */
export interface ReplacedRow {
    /** Auto-increment key; absent until stored. */
    id?: number;
    userId: string;
    entityType: string;
    entityId: string;
    /** ISO datetime of the repair. */
    replacedAt: string;
    /** How the device's copy differed: older than the server's, newer, or a row the server does not have. */
    reason: 'stale' | 'ahead' | 'extra';
    /** The whole local row. */
    row: unknown;
    /** `updatedTs` of the server row that replaced it; absent when the row was removed. */
    serverVersion?: string;
}

/** One row's recent repairs — how the check notices a repair that does not stick. */
export interface RepairLedgerEntry {
    entityType: string;
    entityId: string;
    /** ISO datetimes of its repairs, oldest first; entries older than the ledger window are pruned. */
    repairedAt: string[];
}

export type ReplicaCheckOutcome = 'verified' | 'repaired' | 'unresolved' | 'pending';

export interface ReplicaCheckState {
    userId: string;
    /** ISO datetime the last check that reached a conclusion ended. */
    lastCheckedAt: string;
    lastOutcome: ReplicaCheckOutcome;
    /** ISO datetime the device's fingerprint last equalled the server's. */
    lastMatchedAt?: string;
    /** Rows repaired on this device for this account, all checks together. */
    rowsRepaired: number;
    repairs: RepairLedgerEntry[];
}

interface ReplicaCheckDB extends DBSchema {
    replacedRows: { key: number; value: ReplacedRow; indexes: { userId: string; replacedAt: string } };
    checkState: { key: string; value: ReplicaCheckState };
}

/** Longer than any healthy open; an open still pending then is blocked by another context's upgrade. */
export const REPLICA_CHECK_DB_OPEN_TIMEOUT_MS = 10_000;

function requestReplicaCheckDB(): Promise<IDBPDatabase<ReplicaCheckDB>> {
    return openDB<ReplicaCheckDB>(DB_NAME, DB_VERSION, {
        upgrade(db) {
            const replacedRows = db.createObjectStore('replacedRows', { keyPath: 'id', autoIncrement: true });
            replacedRows.createIndex('userId', 'userId');
            replacedRows.createIndex('replacedAt', 'replacedAt');
            db.createObjectStore('checkState', { keyPath: 'userId' });
        },
    });
}

/**
 * Bounded: a sign-out opens this database while it holds the lock every pull waits for, so an open
 * that never answers must fail instead of stalling sync in every tab.
 */
async function openReplicaCheckDB(): Promise<IDBPDatabase<ReplicaCheckDB>> {
    const opening = requestReplicaCheckDB();
    const timer: { id?: ReturnType<typeof setTimeout> } = {};
    const gaveUp = new Promise<undefined>((resolve) => {
        timer.id = setTimeout(() => resolve(undefined), REPLICA_CHECK_DB_OPEN_TIMEOUT_MS);
    });
    const opened = await Promise.race([opening, gaveUp]).finally(() => clearTimeout(timer.id));
    if (opened) {
        return opened;
    }
    // Whenever it does open, it must not stay open: a held connection blocks the next upgrade.
    void opening.then((late) => late.close()).catch(() => {});
    throw new Error('the replica check database did not open in time');
}

async function withReplicaCheckDB<T>(task: (db: IDBPDatabase<ReplicaCheckDB>) => Promise<T>): Promise<T> {
    const db = await openReplicaCheckDB();
    try {
        return await task(db);
    } finally {
        db.close();
    }
}

/**
 * Stores the copies and resolves, with their keys in the order given, only once they are durably
 * committed. Rejects when they could not be written (storage full, database unavailable) — nothing
 * is stored then, and the caller must leave those rows alone.
 */
export function keepReplacedRows(rows: readonly ReplacedRow[]): Promise<number[]> {
    return withReplicaCheckDB(async (db) => {
        // 'strict': the copy must be on disk before the row it preserves is overwritten.
        const tx = db.transaction('replacedRows', 'readwrite', { durability: 'strict' });
        const [keys] = await Promise.all([Promise.all(rows.map((row) => tx.store.add(row))), tx.done]);
        return keys;
    });
}

/** Removes copies by key: those of rows a repair then left alone. */
export function dropReplacedRows(keys: readonly number[]): Promise<void> {
    return withReplicaCheckDB(async (db) => {
        const tx = db.transaction('replacedRows', 'readwrite');
        await Promise.all([...keys.map((key) => tx.store.delete(key)), tx.done]);
    });
}

/**
 * False only when the browser can say the database was never created — a device no check ever
 * repaired. Housekeeping then has nothing to do, and need not create it.
 */
export async function mayHoldReplicaCheckData(): Promise<boolean> {
    if (typeof indexedDB.databases !== 'function') {
        return true;
    }
    return (await indexedDB.databases()).some((database) => database.name === DB_NAME);
}

export function readReplacedRows(userId: string): Promise<ReplacedRow[]> {
    return withReplicaCheckDB((db) => db.getAllFromIndex('replacedRows', 'userId', userId));
}

/** Drops the copies kept longer than `REPLACED_ROW_KEEP_DAYS` before `now` (ISO). */
export function expireReplacedRows(now: string): Promise<void> {
    const cutoff = dayjs(now).subtract(REPLACED_ROW_KEEP_DAYS, 'day').toISOString();
    return withReplicaCheckDB(async (db) => {
        const tx = db.transaction('replacedRows', 'readwrite');
        const expired = await tx.store.index('replacedAt').getAllKeys(IDBKeyRange.upperBound(cutoff, true));
        await Promise.all([...expired.map((key) => tx.store.delete(key)), tx.done]);
    });
}

export function readReplicaCheckState(userId: string): Promise<ReplicaCheckState | undefined> {
    return withReplicaCheckDB((db) => db.get('checkState', userId));
}

export function writeReplicaCheckState(state: ReplicaCheckState): Promise<void> {
    return withReplicaCheckDB(async (db) => {
        await db.put('checkState', state);
    });
}

type WipeTx = IDBPTransaction<ReplicaCheckDB, ['replacedRows', 'checkState'], 'readwrite'>;

async function wipeUserInTx(tx: WipeTx, userId: string): Promise<void> {
    const keys = await tx.objectStore('replacedRows').index('userId').getAllKeys(userId);
    await Promise.all([...keys.map((key) => tx.objectStore('replacedRows').delete(key)), tx.objectStore('checkState').delete(userId)]);
}

/** Removes one account's kept copies and check state — or, with no account named, everyone's. */
export function wipeReplicaCheckData(userId?: string): Promise<void> {
    return withReplicaCheckDB(async (db) => {
        const tx = db.transaction(['replacedRows', 'checkState'], 'readwrite');
        await (userId === undefined ? Promise.all([tx.objectStore('replacedRows').clear(), tx.objectStore('checkState').clear()]) : wipeUserInTx(tx, userId));
        await tx.done;
    });
}

/** Removes what belongs to accounts other than `userIdsOnDevice` — left by a sign-out this database never heard of. */
export function dropReplicaCheckDataOfOtherUsers(userIdsOnDevice: readonly string[]): Promise<void> {
    return withReplicaCheckDB(async (db) => {
        const tx = db.transaction(['replacedRows', 'checkState'], 'readwrite');
        const owners = [...(await tx.objectStore('replacedRows').getAll()).map((row) => row.userId), ...(await tx.objectStore('checkState').getAllKeys())];
        const strangers = [...new Set(owners)].filter((owner) => !userIdsOnDevice.includes(owner));
        await Promise.all(strangers.map((owner) => wipeUserInTx(tx, owner)));
        await tx.done;
    });
}
