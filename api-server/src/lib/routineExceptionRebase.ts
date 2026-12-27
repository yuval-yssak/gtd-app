import type { RoutineInterface } from '../types/entities.js';
import { stableStringify } from './stableStringify.js';

export type RoutineException = NonNullable<RoutineInterface['routineExceptions']>[number];

/** One reconcile of a routine's exception list against Google, and the list as it is stored now. */
export interface ExceptionReconcile {
    /** The list the sync read and reconciled from. */
    read: RoutineException[];
    /** What the sync made of it. */
    reconciled: RoutineException[];
    /** The list in the database at write time — different from `read` when another writer got in between. */
    stored: RoutineException[];
}

const byDate = (exceptions: RoutineException[]) => new Map(exceptions.map((exception) => [exception.date, exception]));
const isSameException = (a: RoutineException | undefined, b: RoutineException | undefined) => stableStringify(a ?? null) === stableStringify(b ?? null);

/**
 * Replays what the sync did to the exception list (`read` → `reconciled`) onto the list as stored.
 *
 * The sync reconciles from a routine it read earlier in the run. Writing `reconciled` over a list
 * another writer changed meanwhile (the user skipping or moving an occurrence) would erase that
 * change, so only the dates the sync itself added, changed or removed are applied; every other
 * date keeps its stored value. Exceptions are keyed by `date` (`mergeExceptions` keeps one per date).
 *
 * A date BOTH sides changed keeps its stored value — including one the sync removed and the user
 * moved, and one the sync changed and the user removed. The stored value is the newer intent: the
 * sync's verdict came from Google as it was before that edit, the edit's own op pushes it to
 * Google, and the next run reconciles against the result. Applying the sync's side would discard
 * the edit with nothing left to bring it back.
 */
export function rebaseRoutineExceptions({ read, reconciled, stored }: ExceptionReconcile): RoutineException[] {
    if (stableStringify(stored) === stableStringify(read)) {
        return reconciled;
    }
    const readByDate = byDate(read);
    const reconciledByDate = byDate(reconciled);
    const storedByDate = byDate(stored);
    const isChangedBySync = (date: string) => !isSameException(readByDate.get(date), reconciledByDate.get(date));
    const isChangedSinceRead = (date: string) => !isSameException(readByDate.get(date), storedByDate.get(date));
    const takesSyncValue = (date: string) => isChangedBySync(date) && !isChangedSinceRead(date);
    const kept = stored.flatMap((exception) => {
        if (!takesSyncValue(exception.date)) {
            return [exception];
        }
        const replacement = reconciledByDate.get(exception.date);
        return replacement ? [replacement] : [];
    });
    const added = reconciled.filter((exception) => takesSyncValue(exception.date) && !storedByDate.has(exception.date));
    return [...kept, ...added];
}
