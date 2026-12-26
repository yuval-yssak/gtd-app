import type { ItemInterface, RoutineInterface } from '../types/entities.js';

/**
 * The notes anchor: when a row's notes were last changed by anything other than Google.
 *
 * An inbound Google description is compared with it to decide whose notes are newer
 * (`resolveInboundNotes`). That comparison used `updatedTs`, so every write that moved `updatedTs`
 * without touching the notes — a cascade, an attendee refresh, the routine-exception
 * reconciliation — made the row look locally newer and rejected newer notes from Google. With an
 * anchor of their own, the notes no longer care what else moved the row, and those writes are free
 * to stamp `updatedTs` like every other change a device must see.
 *
 * Server-decided. A client never sets it: `withNotesAnchor` overwrites whatever a snapshot carries,
 * and the field is never sent to a device (`lib/serverOnlyFields.ts`).
 */

interface NotesAnchoredRow {
    updatedTs: string;
    notesEditedTs?: string;
}

/**
 * The instant to compare Google's `event.updated` with. A row written before the anchor existed
 * has none; its `updatedTs` is what the comparison used then, and it is never earlier than the
 * real notes edit — so a missing anchor can make Google lose, never make a local edit lose.
 */
export function localNotesAnchor(row: NotesAnchoredRow): string {
    return row.notesEditedTs ?? row.updatedTs;
}

/** The entity types whose notes Google Calendar can also write. */
export type NotesAnchoredEntityType = 'item' | 'routine';

type NotesAnchoredSnapshot<T extends NotesAnchoredEntityType> = T extends 'item' ? ItemInterface : RoutineInterface;

const NOTES_OF: { [T in NotesAnchoredEntityType]: (row: NotesAnchoredSnapshot<T>) => string | undefined } = {
    item: (item) => item.notes,
    // A routine's Google description maps to `template.notes`, not a top-level field.
    routine: (routine) => routine.template.notes,
};

/** A cleared description and an absent one are the same notes. */
const hasSameNotes = (a: string | undefined, b: string | undefined) => (a || undefined) === (b || undefined);

/**
 * `incoming` with the anchor the server decides for it, given the row it replaces:
 *  - notes changed → the edit's own timestamp;
 *  - notes untouched → the stored anchor, or the stored `updatedTs` when the row had none (the
 *    value `localNotesAnchor` read for it until now, pinned before this edit moves `updatedTs`);
 *  - a new row → none: it is compared by its `updatedTs` until something else moves that.
 */
export function withNotesAnchor<T extends NotesAnchoredEntityType>(
    entityType: T,
    existing: NotesAnchoredSnapshot<T> | null,
    incoming: NotesAnchoredSnapshot<T>,
): NotesAnchoredSnapshot<T> {
    const { notesEditedTs: _clientSent, ...withoutAnchor } = incoming;
    if (!existing) {
        // Cast: removing an optional key keeps the row a valid snapshot of the same type.
        return withoutAnchor as NotesAnchoredSnapshot<T>;
    }
    const notesOf = NOTES_OF[entityType];
    const notesEditedTs = hasSameNotes(notesOf(existing), notesOf(incoming)) ? localNotesAnchor(existing) : incoming.updatedTs;
    return { ...incoming, notesEditedTs };
}
