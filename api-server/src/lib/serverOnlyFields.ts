import type { EntitySnapshot, OperationInterface } from '../types/entities.js';

/**
 * `notesEditedTs` — when a row's notes last changed locally — is written by the build AFTER this
 * one. This build is the floor that build can be rolled back to, so it has to live with rows and
 * op snapshots that carry the field, without being able to maintain it:
 *
 * - the op schemas accept it (a strict schema that refused it would 400 every push, /v1 edit and
 *   MCP edit that touches such a row);
 * - nothing this build writes keeps it: an applied snapshot loses it here, and a stamped server
 *   write unsets it (`lib/monotonicStamp.ts`). A row without the field is compared by `updatedTs`,
 *   which is safe; a row that kept an anchor older than a notes change this build made would,
 *   after rolling forward, let older Google notes beat that change;
 * - no device receives it.
 */
export const NOTES_ANCHOR_FIELD = 'notesEditedTs';

/** The row without the notes anchor. Rows of every synced collection pass through; only items and routines can carry it. */
export function rowForDevice<T extends object>(row: T): T {
    // Cast: dropping a key by name cannot be typed against an open T, and the field is on no interface of this build.
    return Object.fromEntries(Object.entries(row).filter(([field]) => field !== NOTES_ANCHOR_FIELD)) as T;
}

/** A snapshot about to be applied and logged: whatever anchor it carries — a client's, or the stored row's — is dropped. */
export const withoutNotesAnchor = (snapshot: EntitySnapshot): EntitySnapshot => rowForDevice(snapshot);

/** The op as a device may pull it: its snapshot, and the pre-detach row the apply leaves on it, without the anchor. */
export function opForDevice<T extends Pick<OperationInterface, 'snapshot' | 'detachedCalendar'>>(op: T): T {
    return {
        ...op,
        ...(op.snapshot ? { snapshot: rowForDevice(op.snapshot) } : {}),
        ...(op.detachedCalendar ? { detachedCalendar: rowForDevice(op.detachedCalendar) } : {}),
    };
}
