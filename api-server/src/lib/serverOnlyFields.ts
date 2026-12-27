import type { EntitySnapshot, EntityType, OperationInterface } from '../types/entities.js';

/**
 * The fields of a synced row that are the server's own bookkeeping. A write that changes nothing
 * else is NOT a change a device should see: it leaves `updatedTs` alone and records no op, so an
 * `(id, updatedTs)` comparison of server and device never reports it as drift — and a device's
 * copy of one of these fields is never evidence of anything.
 *
 * Every other field is replicated: a server write that changes one goes through
 * `lib/monotonicStamp.ts` and records an op from the stored row. `tests/syncedRowWrites.test.ts`
 * holds the inventory of every write to the seven synced collections and fails on a new one that
 * is not classified.
 */
export const SERVER_ONLY_FIELDS = {
    item: ['lastPushedToGCalTs', 'lastSyncedFromGCalTs', 'lastSyncedNotes', 'notesEditedTs', 'briefStale', 'contentHash'],
    routine: ['lastPushedToGCalTs', 'lastSyncedFromGCalTs', 'lastSyncedNotes', 'notesEditedTs'],
    person: [],
    workContext: [],
    reviewInbox: [],
    itemBrief: [],
    claudeAsk: [],
} as const satisfies Record<EntityType, readonly string[]>;

/**
 * Server-only fields that are also removed from everything sent to a device. The older ones above
 * still travel in snapshots (devices echo them back, and the op schemas accept them); a field
 * added from now on starts here, because a device that holds a field the PREVIOUS server build
 * does not know would have its pushes refused by that build's strict op schema after a rollback.
 */
const DEVICE_HIDDEN_FIELDS: ReadonlySet<string> = new Set(['notesEditedTs', 'rev']);

/**
 * The row as a device may hold it. Rows of all seven synced collections pass through: `rev` (the
 * commit door's revision, `lib/commitEntityChanges.ts`) can be on any of them, and stays the
 * server's own until devices pull by revision (docs/plans/sync-convergence.md, Phase 3).
 */
export function rowForDevice<T extends object>(row: T): T {
    // Cast: dropping keys by name cannot be typed against an open T; every hidden field is optional on its interface.
    return Object.fromEntries(Object.entries(row).filter(([field]) => !DEVICE_HIDDEN_FIELDS.has(field))) as T;
}

/**
 * A snapshot entering the apply pipeline, without whatever anchor it carries: a client's value is
 * never trusted, and the apply decides the anchor from the stored row (`lib/notesAnchor.ts`). A
 * `rev` goes the same way: only the commit door assigns one.
 */
export const withoutNotesAnchor = (snapshot: EntitySnapshot): EntitySnapshot => rowForDevice(snapshot);

/** The op as a device may pull it: its snapshot, and the pre-detach row the apply leaves on it, without the hidden fields. */
export function opForDevice<T extends Pick<OperationInterface, 'snapshot' | 'detachedCalendar'>>(op: T): T {
    return {
        ...op,
        ...(op.snapshot ? { snapshot: rowForDevice(op.snapshot) } : {}),
        ...(op.detachedCalendar ? { detachedCalendar: rowForDevice(op.detachedCalendar) } : {}),
    };
}
