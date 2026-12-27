import { isKnownEntityType } from '../lib/entityStores';
import type { EntityType } from '../types/MyDB';

/**
 * A row whose pushed `updatedTs` the server did not keep — it was ahead of the server's clock and
 * was clamped. `pushedUpdatedTs` is what this device sent, `updatedTs` what the server stored.
 */
export interface RestampedRow {
    entityType: EntityType;
    entityId: string;
    pushedUpdatedTs: string;
    updatedTs: string;
}

function parseRestampedRow(entry: unknown): RestampedRow[] {
    if (typeof entry !== 'object' || entry === null) {
        return [];
    }
    const { entityType, entityId, pushedUpdatedTs, updatedTs } = entry as Record<string, unknown>;
    if (!isKnownEntityType(entityType) || typeof entityId !== 'string' || typeof pushedUpdatedTs !== 'string' || typeof updatedTs !== 'string') {
        return [];
    }
    return [{ entityType, entityId, pushedUpdatedTs, updatedTs }];
}

/**
 * Reads `restamped` off a `/sync/push` answer. The field is additive: a server that predates it
 * sends none, and one deployed ahead of this build may name entity types it does not know — so
 * anything absent or malformed reads as "nothing was restamped" rather than failing a push that
 * the server already applied.
 */
export function parseRestampedRows(body: unknown): RestampedRow[] {
    if (typeof body !== 'object' || body === null) {
        return [];
    }
    const { restamped } = body as { restamped?: unknown };
    return Array.isArray(restamped) ? restamped.flatMap(parseRestampedRow) : [];
}
