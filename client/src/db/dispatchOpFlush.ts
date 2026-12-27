import type { IDBPDatabase } from 'idb';
import type { MyDB } from '../types/MyDB';
import { sendUnsentNow } from './unsentSends';

/**
 * The immediate send a local write triggers (`commitLocalChanges`).
 *
 * A push goes out as whoever the session cookie is, and the server's misroute guard
 * (`POST /sync/push` in `api-server/src/routes/sync.ts`) refuses a batch whose ops are tagged with
 * another account — the whole batch, with nothing applied — so an op can be delayed by a wrong
 * route but never stored under the wrong account. Which route an account needs, and what happens
 * when a send leaves the op queued, is one rule in one place: `unsentSends.ts`.
 */
export function dispatchOpFlush(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    return sendUnsentNow(db, userId);
}
