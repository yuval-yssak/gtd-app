import type { ItemInterface, OperationInterface } from '../types/entities.js';
import { carryForwardCalendarLink } from './calendarLinkCarryForward.js';
import { carryForwardRank } from './rankCarryForward.js';
import { dropStatusBeforeDoneIfOpen, stampStatusBeforeDone } from './statusBeforeDone.js';

export interface ItemCarryForwardOptions {
    /** See `ApplyOptions.skipCalendarLinkCarryForward`. The rank carry-forward is never skipped. */
    skipCalendarLink?: boolean | undefined;
}

type ItemSnapshotOp = OperationInterface & { snapshot: ItemInterface };

/**
 * Apply-pipeline hydrator for the server-owned item fields a client snapshot may lack because the
 * device has not pulled them yet: the Google link + sync anchors (`carryForwardCalendarLink`, which
 * itself declines detach statuses), the priority `rank` (`carryForwardRank`, every status) and the
 * done item's `statusBeforeDone` (`stampStatusBeforeDone`, which also stamps it on completion). The
 * same stored row marks an edit of an already-trashed row (`op.rowAlreadyTrash`) for pushback.
 *
 * Pure over `existing` — the row `applyOpToStoredRow` read and will make its write conditional on —
 * so what is carried and what is replaced are the same version of the row: a link stamped after
 * the read makes the write miss, and the retry carries the stamped link. Rewrites `op.snapshot`
 * in place. Not gated on last-write-wins: a stale op is not applied anyway, and a merged stale
 * snapshot is harmless to replay.
 */
export function carryForwardOntoItemOp(existing: ItemInterface | null, op: OperationInterface, opts: ItemCarryForwardOptions = {}): void {
    if (!isItemSnapshotOp(op)) {
        return;
    }
    if (!existing) {
        // A create (or an update of a missing row) still must not plant a completion record on an open item.
        op.snapshot = dropStatusBeforeDoneIfOpen(op.snapshot);
        return;
    }
    markRepeatTrash(existing, op);
    const withRank = stampStatusBeforeDone(existing, carryForwardRank(existing, op.snapshot));
    const hydrated = opts.skipCalendarLink ? withRank : carryForwardCalendarLink(existing, withRank);
    op.snapshot = isLeftToSeriesCap(op) ? withoutInstanceId(hydrated) : hydrated;
}

/**
 * An edit of an already-trashed row: see `OperationInterface.rowAlreadyTrash`. Ops of one batch
 * for one row are applied in batch order, so for an edit queued behind a trash of the same item
 * (an offline "missed", then a notes fix) `existing` is the row that trash left.
 */
function markRepeatTrash(existing: ItemInterface, op: ItemSnapshotOp): void {
    if (existing.status === 'trash' && op.snapshot.status === 'trash') {
        op.rowAlreadyTrash = true;
    }
}

function isItemSnapshotOp(op: OperationInterface): op is ItemSnapshotOp {
    return op.entityType === 'item' && (op.opType === 'create' || op.opType === 'update') && op.snapshot !== null;
}

/** A pause's trash of a routine occurrence — see `GCalOpMeta.seriesCapped`. */
function isLeftToSeriesCap(op: ItemSnapshotOp): boolean {
    return op.gcalMeta?.seriesCapped === true && op.snapshot.status === 'trash';
}

function withoutInstanceId({ calendarInstanceEventId: _released, ...rest }: ItemInterface): ItemInterface {
    return rest;
}
