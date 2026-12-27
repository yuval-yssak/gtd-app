import { type IDBPDatabase, unwrap } from 'idb';
import type { MyDB, SyncOperation } from '../types/MyDB';

/**
 * Whether some push request has carried a queue row, acknowledged or not. Rows stay in IndexedDB
 * until a request succeeds, so a local write cannot tell them from unsent ops by their presence
 * alone — and a request that timed out or lost its connection may have committed, so the mark
 * outlives a failed push and goes only with the row.
 *
 * The mark is on the row itself (`SyncOperation.pushAttempted`), written before the request is
 * sent: a flush in another tab or in the Service Worker is as visible to a local write here as
 * this context's own.
 */

/** The ids of queue rows — present on every record read from IDB; the type reflects pre-insert optionality. */
export const queuedOpIds = (ops: SyncOperation[]) => ops.flatMap((op) => (op.id !== undefined ? [op.id] : []));

/** True unless the row says it was never sent. A row without the mark predates it (see `SyncOperation.pushAttempted`). */
export const wasPushAttempted = (op: Pick<SyncOperation, 'pushAttempted'>) => op.pushAttempted !== false;

/**
 * Marks the rows of a batch about to be pushed, in one transaction, and returns them as they are
 * stored NOW: a local write that got in after the batch was read may have removed a row or folded
 * an update into it, and the request must carry what the queue holds — the write that comes next
 * sees the mark and no longer collapses the row away.
 */
export async function markPushAttempted(db: IDBPDatabase<MyDB>, ops: SyncOperation[]): Promise<SyncOperation[]> {
    const batchIds = new Set(queuedOpIds(ops));
    const tx = db.transaction('syncOperations', 'readwrite');
    // The puts are issued inside the read's success callback, while the transaction is certainly active.
    const read = unwrap(tx.store).getAll();
    const marking = new Promise<SyncOperation[]>((resolve, reject) => {
        read.onsuccess = () => {
            const stillQueued = read.result.filter((op) => op.id !== undefined && batchIds.has(op.id)).map((op) => ({ ...op, pushAttempted: true }));
            resolve(Promise.all(stillQueued.map((op) => tx.store.put(op))).then(() => stillQueued));
        };
        read.onerror = () => reject(read.error);
    });
    const [marked] = await Promise.all([marking, tx.done]);
    return marked;
}
