import { type ItemInterface, ItemStatus, type OperationInterface } from '../types/entities.js';

/**
 * What happened to an op inside `applyOpToStoredRow`. Callers use this to decide the fan-out:
 *   - 'applied' — the collection changed (or the op had no collection-side effect by design,
 *     e.g. rsvp ops with snapshot:null); notify + cascades proceed as usual.
 *   - 'skipped_missing' — an update whose target row is gone (deleted or superseded). The op must
 *     be QUARANTINED (marked notApplied + excluded from pull/notify) — replaying it to other
 *     devices would resurrect an entity the server intentionally removed (e.g. an offline edit
 *     racing a cross-account reassign that already moved the entity away).
 *   - 'skipped_stale' — lost last-write-wins to a newer row; harmless to replay (other devices'
 *     LWW will skip it too).
 *   - 'skipped_duplicate_key' — the snapshot claims a unique key owned by another row; can never
 *     apply, treated as superseded.
 */
export type ApplyEntityOpOutcome = 'applied' | 'skipped_missing' | 'skipped_stale' | 'skipped_duplicate_key';

/**
 * The one LWW rule, named: the incoming snapshot wins when its `updatedTs` is newer than — or
 * TIED with — the stored row's (ISO-string compare). Tie → incoming wins ("last arriver"), which
 * is deterministic across devices because every device replays the same totally-ordered
 * `(ts, _id)` op log (compound pull cursor) — server row and every replica converge on the final
 * op of the tie group. A content-level deterministic tie-break independent of arrival order
 * would need a persisted per-row op watermark (entity field + client IDB schema) — an explicit
 * follow-up, out of scope here. Mirrored client-side in `client/src/db/syncHelpers.ts`
 * (`incomingWinsLww`); change both together.
 */
export function incomingWinsLww(existingUpdatedTs: string, incomingUpdatedTs: string): boolean {
    return existingUpdatedTs <= incomingUpdatedTs;
}

/** MongoServerError E11000 — unique index violation. */
export function isDuplicateKeyError(err: unknown): boolean {
    return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;
}

/**
 * Statuses whose GTD semantics are "this is no longer a scheduled event" — transitioning a
 * calendar item to one of these must remove its Google Calendar presence. `done` and `trash`
 * are intentionally absent: `done` keeps the event with a ✓ marker (matrix A8) and `trash`
 * keeps `calendarEventId` on the snapshot, so the existing pushback branches handle both.
 */
export const CALENDAR_DETACH_STATUSES: ReadonlySet<ItemStatus> = new Set([
    ItemStatus.inbox,
    ItemStatus.nextAction,
    ItemStatus.waitingFor,
    ItemStatus.somedayMaybe,
]);

/**
 * Clients strip `calendarEventId`/`timeStart` off the snapshot when clarifying a calendar item
 * to an active non-calendar status (the status→field matrix forbids them there), so the op that
 * reaches pushback carries no evidence of the GCal event that must now be removed. This returns
 * the pre-update row for `op.detachedCalendar` — pushback then deletes the linked event (or
 * cancels the routine occurrence) from that sidecar. Pure over `existing`, the row the apply read
 * and is about to replace.
 */
export function calendarRowDetachedBy(existing: ItemInterface | null, op: OperationInterface): ItemInterface | undefined {
    if (!existing || !isCalendarDetachCandidate(op) || existing.status !== ItemStatus.calendar) {
        return undefined;
    }
    // Mirror the LWW gate of the apply: a stale op that will not replace the row must not cancel
    // the GCal event of the (newer) state that stays in place.
    if (!incomingWinsLww(existing.updatedTs, (op.snapshot as ItemInterface).updatedTs)) {
        return undefined;
    }
    const hasGCalPresence = Boolean(existing.calendarEventId) || Boolean(existing.routineId && existing.timeStart);
    return hasGCalPresence ? existing : undefined;
}

function isCalendarDetachCandidate(op: OperationInterface): boolean {
    if (op.entityType !== 'item' || op.opType !== 'update' || !op.snapshot) {
        return false;
    }
    return CALENDAR_DETACH_STATUSES.has((op.snapshot as ItemInterface).status);
}
