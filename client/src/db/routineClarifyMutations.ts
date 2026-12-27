import dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import { recordGhostSnapshot } from '../lib/listGhosts';
import type { MyDB, StoredItem, StoredRoutine } from '../types/MyDB';
import { clarifyToTrash } from './itemMutations';
import { commitLocalChanges, rowRemoved, rowUpdated } from './localWrite';
import { createRoutineWithFirstItems, type NewRoutineFields } from './routineMutations';

/**
 * Clarify-to-routine mutations: an inbox item is consumed (trashed) and reborn as a recurring
 * routine. Lives in its own module because it spans both entity families — item disposal on one
 * side, routine creation on the other.
 */

/** Routine payload for clarify-to-routine — everything but the owner/active flags, which the
 *  clarified item dictates (its userId; always born active). */
export type ClarifiedRoutineFields = Omit<NewRoutineFields, 'userId' | 'active'>;

/**
 * Clarify an inbox item into a routine: create the routine (with its seeded first items) under the
 * item's owner, then trash the item — the routine absorbs its title/notes, so the capture is
 * consumed rather than kept. Routine first so a failed create never costs the user their item.
 */
export async function clarifyToRoutine(
    db: IDBPDatabase<MyDB>,
    item: StoredItem,
    fields: ClarifiedRoutineFields,
): Promise<{ routine: StoredRoutine; trashedItem: StoredItem }> {
    const routine = await createRoutineWithFirstItems(db, { ...fields, userId: item.userId, active: true });
    const trashedItem = await clarifyToTrash(db, item);
    return { routine, trashedItem };
}

/**
 * Undo for clarify-to-routine: hard-delete the just-created routine and every item it generated
 * (they never meaningfully existed — trashing them would leave confusing rows; each leaves its list
 * ghost the way `removeItem` does) and restore the item's pre-clarify snapshot — in one write, so
 * a tab that dies cannot leave the routine gone and the capture still in the trash. The delete ops
 * cascade server-side exactly like a routines-page delete, so a pushed GCal series is cleaned up
 * too; same routine-delete op protocol as `removeRoutine` (routineMutations.ts), which must change
 * with it.
 */
export async function undoClarifyToRoutine(db: IDBPDatabase<MyDB>, routine: StoredRoutine, preClarifyItem: StoredItem): Promise<void> {
    const items = await db.getAllFromIndex('items', 'userId', routine.userId);
    const generated = items.filter((candidate) => candidate.routineId === routine._id);
    generated.forEach(recordGhostSnapshot);
    await commitLocalChanges(db, [
        // Items go first so their delete ops reach the server while the routine row still exists —
        // the server's per-item GCal cascade checks the owning routine before touching the series.
        ...generated.map((item) => rowRemoved('item', item._id, item.userId)),
        rowRemoved('routine', routine._id, routine.userId),
        // A fresh `updatedTs`: the restore must beat the trash snapshot under last-write-wins.
        rowUpdated('item', { ...preClarifyItem, updatedTs: dayjs().toISOString() }),
    ]);
}
