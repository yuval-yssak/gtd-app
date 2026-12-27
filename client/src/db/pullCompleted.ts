import type { IDBPDatabase } from 'idb';
import type { MyDB } from '../types/MyDB';

/**
 * "This account now holds everything the server had": announced by the sync machinery after a pull
 * that reached the last page, or a bootstrap. A seam of its own so that what follows a complete
 * pull (the replica check) is wired by the context that wants it — a tab registers a listener, the
 * Service Worker registers none — and so the sync module does not import its own consumer.
 */
type PullCompletedListener = (db: IDBPDatabase<MyDB>, userId: string) => void;

const listeners = new Set<PullCompletedListener>();

export function onPullCompleted(listener: PullCompletedListener): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function announcePullCompleted(db: IDBPDatabase<MyDB>, userId: string): void {
    for (const listener of listeners) {
        listener(db, userId);
    }
}
