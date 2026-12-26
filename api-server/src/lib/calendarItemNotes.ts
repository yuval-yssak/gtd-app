import dayjs from 'dayjs';
import itemsDAO from '../dataAccess/itemsDAO.js';
import type { ItemInterface, OperationInterface } from '../types/entities.js';
import { writeStamped } from './monotonicStamp.js';
import { recordOperation } from './operationHelpers.js';

/** Strips `notes` from an item (satisfies exactOptionalPropertyTypes — can't set `notes: undefined`). */
export function omitItemNotes(item: ItemInterface): ItemInterface {
    const { notes: _, ...rest } = item;
    return rest;
}

/**
 * Propagates routine template.notes to all future calendar items belonging to the routine.
 * Returns the recorded operations so callers can append to their own ops list if needed.
 *
 * This runs on the fire-and-forget pushback leg, concurrently with the awaited PATCH item
 * regeneration — so it must be no-op safe: items already carrying the target notes are skipped
 * (an unconditional rewrite emitted an identical op per item on every webhook fire), and the
 * write is a field-scoped update conditional on `status: 'calendar'` rather than a full-snapshot
 * replace (replacing a pre-read snapshot resurrected items the regen had just trashed).
 */
export async function propagateRoutineNotesToItems(routineId: string, notes: string | undefined, userId: string, now?: string): Promise<OperationInterface[]> {
    // Normalize '' → undefined on both sides: a cleared GCal description and an absent one must compare equal.
    const targetNotes = notes || undefined;
    const items = await itemsDAO.findArray({ user: userId, routineId, status: 'calendar' });
    const staleItems = items.filter((item) => (item.notes || undefined) !== targetNotes);
    if (!staleItems.length) {
        return [];
    }

    const ts = now ?? dayjs().toISOString();
    const ops = await Promise.all(staleItems.map((item) => applyNotesToLiveItem(item, targetNotes, userId, ts)));
    return ops.filter((op): op is OperationInterface => op !== null);
}

/** Stamps `notes` onto one still-live calendar item and records the op; returns null when the item was concurrently trashed/re-homed. */
async function applyNotesToLiveItem(item: ItemInterface, notes: string | undefined, userId: string, ts: string): Promise<OperationInterface | null> {
    const itemId = item._id;
    if (!itemId) {
        return null;
    }
    // The op carries the row as stored: `item` was read before this write and may lack an edit made since.
    const updated = await writeStamped(itemsDAO, {
        filter: { _id: itemId, user: userId, status: 'calendar' },
        ...(notes ? { set: { notes } } : { unset: ['notes'] }),
        clock: ts,
    });
    if (!updated) {
        return null;
    }
    return recordOperation(userId, { entityType: 'item', entityId: itemId, snapshot: updated, opType: 'update', now: ts });
}
