import type { EntityType } from '../types/entities.js';
import type { ApplyOperationsResult, RawOperation } from './applyOperation.js';

/**
 * A row whose pushed `updatedTs` the server did not keep: it was ahead of the server's clock and
 * was clamped. `pushedUpdatedTs` is what the device sent — and still holds locally — and `updatedTs`
 * what the server stored.
 */
export interface RestampedRow {
    entityType: EntityType;
    entityId: string;
    pushedUpdatedTs: string;
    updatedTs: string;
}

const rowKey = (row: Pick<RestampedRow, 'entityType' | 'entityId'>) => `${row.entityType}:${row.entityId}`;

/**
 * The rows of a pushed batch that the server stored under another `updatedTs` than the device sent.
 *
 * A device with a fast clock keeps its future timestamp on the local row, and last-write-wins then
 * makes it reject every later edit from elsewhere until its clock is passed. Telling the device the
 * stored value lets it adopt it. Only ops that were actually applied are named: for one that lost
 * last-write-wins, hit a missing row or a duplicate key, the op's timestamp is not what is stored.
 * A row the same batch also deleted is left out for the same reason.
 */
export function restampedRows(pushed: RawOperation[], { ops, outcomes }: ApplyOperationsResult): RestampedRow[] {
    const deletedRows = new Set(ops.filter((op, index) => op.opType === 'delete' && outcomes[index] === 'applied').map(rowKey));
    const restamped = pushed.flatMap((raw, index): RestampedRow[] => {
        const pushedUpdatedTs = raw.snapshot?.updatedTs;
        const storedUpdatedTs = ops[index]?.snapshot?.updatedTs;
        const wasRestamped =
            outcomes[index] === 'applied' && pushedUpdatedTs !== undefined && storedUpdatedTs !== undefined && pushedUpdatedTs !== storedUpdatedTs;
        return wasRestamped ? [{ entityType: raw.entityType, entityId: raw.entityId, pushedUpdatedTs, updatedTs: storedUpdatedTs }] : [];
    });
    const distinct = new Map(restamped.filter((row) => !deletedRows.has(rowKey(row))).map((row) => [`${rowKey(row)}:${row.pushedUpdatedTs}`, row]));
    return [...distinct.values()];
}
