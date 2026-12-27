import type AbstractDAO from '../dataAccess/abstractDAO.js';
import claudeAsksDAO from '../dataAccess/claudeAsksDAO.js';
import itemBriefsDAO from '../dataAccess/itemBriefsDAO.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import peopleDAO from '../dataAccess/peopleDAO.js';
import reviewInboxesDAO from '../dataAccess/reviewInboxesDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import workContextsDAO from '../dataAccess/workContextsDAO.js';
import type { EntityType } from '../types/entities.js';
import type { DigestEntry } from './replicaDigest.js';
import { rowForDevice } from './serverOnlyFields.js';

/**
 * What the replica check reads of the seven synced collections: every row's `(id, updatedTs)` for
 * the fingerprint, and whole rows by id for a repair. Nothing here filters by status or age — a
 * device holds every row its account has, so the two sides list the same set.
 */

/** Only what the check calls; the DAOs differ in their row types, which it never looks into. */
type ReplicaSource = Pick<AbstractDAO<{ _id?: string; user: string }>, 'findVersionsByOwner' | 'findByOwnerAndIds' | 'versionsCursor'>;

export const REPLICA_SOURCES: Record<EntityType, ReplicaSource> = {
    item: itemsDAO,
    routine: routinesDAO,
    person: peopleDAO,
    workContext: workContextsDAO,
    reviewInbox: reviewInboxesDAO,
    itemBrief: itemBriefsDAO,
    claudeAsk: claudeAsksDAO,
};

export const REPLICA_ENTITY_TYPES = Object.keys(REPLICA_SOURCES) as EntityType[];

export function isReplicaEntityType(value: unknown): value is EntityType {
    return typeof value === 'string' && Object.hasOwn(REPLICA_SOURCES, value);
}

async function versionsOfType(userId: string, entityType: EntityType): Promise<DigestEntry[]> {
    const versions = await REPLICA_SOURCES[entityType].findVersionsByOwner(userId);
    return versions.map(({ _id, updatedTs }) => ({ entityType, entityId: _id, version: updatedTs ?? '' }));
}

/** `(type, id, updatedTs)` of every row the user owns in the given collections, read from indexes only. */
export async function readReplicaVersions(userId: string, entityTypes: readonly EntityType[]): Promise<DigestEntry[]> {
    return (await Promise.all(entityTypes.map((entityType) => versionsOfType(userId, entityType)))).flat();
}

/** One row a device asks for by id. */
export interface RowRef {
    entityType: EntityType;
    entityId: string;
}

/** A current row, as a device may hold it. */
export interface ReplicaRow {
    entityType: EntityType;
    row: object;
}

export interface ReplicaRowsAnswer {
    rows: ReplicaRow[];
    /** Asked for and not there: deleted, never created, or another account's. */
    absent: RowRef[];
}

async function rowsOfType(userId: string, entityType: EntityType, entityIds: string[]): Promise<ReplicaRowsAnswer> {
    const found = await REPLICA_SOURCES[entityType].findByOwnerAndIds(entityIds, userId);
    const foundIds = new Set(found.map((row) => row._id));
    return {
        // The same exit as bootstrap and pull: a device never holds a device-hidden field.
        rows: found.map((row) => ({ entityType, row: rowForDevice(row) })),
        absent: entityIds.filter((entityId) => !foundIds.has(entityId)).map((entityId) => ({ entityType, entityId })),
    };
}

function idsByType(refs: readonly RowRef[]): Map<EntityType, string[]> {
    return refs.reduce(
        (byType, { entityType, entityId }) => byType.set(entityType, [...(byType.get(entityType) ?? []), entityId]),
        new Map<EntityType, string[]>(),
    );
}

/** The current rows behind `refs` that the user owns, and the refs that name none. */
export async function readReplicaRows(userId: string, refs: readonly RowRef[]): Promise<ReplicaRowsAnswer> {
    const answers = await Promise.all([...idsByType(refs)].map(([entityType, entityIds]) => rowsOfType(userId, entityType, [...new Set(entityIds)])));
    return { rows: answers.flatMap((answer) => answer.rows), absent: answers.flatMap((answer) => answer.absent) };
}
