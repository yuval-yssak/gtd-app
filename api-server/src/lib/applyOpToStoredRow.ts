import type { Filter } from 'mongodb';
import type AbstractDAO from '../dataAccess/abstractDAO.js';
import claudeAsksDAO from '../dataAccess/claudeAsksDAO.js';
import itemBriefsDAO from '../dataAccess/itemBriefsDAO.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import peopleDAO from '../dataAccess/peopleDAO.js';
import reviewInboxesDAO from '../dataAccess/reviewInboxesDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import workContextsDAO from '../dataAccess/workContextsDAO.js';
import type { EntitySnapshot, ItemInterface, OperationInterface, RoutineInterface } from '../types/entities.js';
import { type ApplyEntityOpOutcome, calendarRowDetachedBy, incomingWinsLww, isDuplicateKeyError } from './applyEntityOp.js';
import { CALENDAR_LINK_FIELDS, CALENDAR_SYNC_ANCHOR_FIELDS } from './calendarLinkCarryForward.js';
import { carryForwardOntoItemOp, type ItemCarryForwardOptions } from './itemCarryForward.js';
import { type NotesAnchoredEntityType, withNotesAnchor } from './notesAnchor.js';
import { RANK_CARRIED_FIELDS } from './rankCarryForward.js';

/**
 * How one entity type is applied: its collection, what an op must learn from the stored row
 * before it replaces it, and which fields — besides `updatedTs` — identify the version read.
 */
interface RowApplier<T extends EntitySnapshot> {
    dao: AbstractDAO<T>;
    /** Rewrites the op from the stored row (carry-forwards, pushback sidecars). Runs once per attempt, on a clean op. */
    hydrate(existing: T | null, op: OperationInterface): void;
    /**
     * Fields the server writes WITHOUT moving `updatedTs` (sync anchors, a healed link). They are
     * part of "the row as read": a change to one between the read and the replace must miss the
     * write like any other, or the replace would put the value read earlier back.
     */
    unstampedFields: readonly (keyof T & string)[];
}

/** What one attempt reports: an outcome, or that the row was not the one read any more. */
type AttemptOutcome = ApplyEntityOpOutcome | 'row_changed';

/**
 * How often the read → hydrate → conditional write is redone when another writer gets in between.
 * Each miss means another write to this one row landed in a few milliseconds; five in a row is
 * not contention, it is a writer in a loop — fail the request rather than spin.
 */
const APPLY_ATTEMPTS = 5;

const noHydration = () => undefined;

const ITEM_UNSTAMPED_FIELDS = [...CALENDAR_LINK_FIELDS, ...CALENDAR_SYNC_ANCHOR_FIELDS, ...RANK_CARRIED_FIELDS, 'status', 'statusBeforeDone'] as const;

function itemApplier(opts: ItemCarryForwardOptions): RowApplier<ItemInterface> {
    return {
        dao: itemsDAO,
        unstampedFields: ITEM_UNSTAMPED_FIELDS,
        hydrate(existing, op) {
            const detached = calendarRowDetachedBy(existing, op);
            if (detached) {
                op.detachedCalendar = detached;
            }
            carryForwardOntoItemOp(existing, op, opts);
            decideNotesAnchor('item', existing, op);
        },
    };
}

const routineApplier: RowApplier<RoutineInterface> = {
    dao: routinesDAO,
    unstampedFields: [],
    hydrate: (existing, op) => decideNotesAnchor('routine', existing, op),
};

/**
 * Stamps the server's notes anchor onto a pushed snapshot (`lib/notesAnchor.ts`). Last of the
 * hydration steps: it compares the notes the row will hold with the ones it holds now.
 */
function decideNotesAnchor<T extends NotesAnchoredEntityType>(entityType: T, existing: Parameters<typeof withNotesAnchor<T>>[1], op: OperationInterface): void {
    if (op.entityType !== entityType || !op.snapshot) {
        return;
    }
    // Cast: the op's entityType was just checked, and validation holds the snapshot to that type.
    op.snapshot = withNotesAnchor(entityType, existing, op.snapshot as Parameters<typeof withNotesAnchor<T>>[2]);
}

/**
 * Applies one op to its row: last-write-wins on `updatedTs`, deletes scoped by owner.
 *
 * The row is read once per attempt. Everything the op learns from it — the pre-delete snapshot, the
 * calendar row a status change detaches, the server-owned fields the client snapshot lacks — comes
 * from that one read, and the write is conditional on the row still being the one read. A write
 * that landed in between (pushback stamping the Google link, another device's edit, a delete) makes
 * the write miss; the op is then rebuilt from a fresh read and decided again. Never upserts: an
 * update cannot resurrect a row deleted meanwhile, and a create that loses the race for its id is
 * decided by last-write-wins against the row that won.
 *
 * Mutates `op` (snapshot, `detachedCalendar`, `rowAlreadyTrash`) — the same object goes on to the
 * op log, pushback and the cascades.
 */
export function applyOpToStoredRow(userId: string, op: OperationInterface, opts: ItemCarryForwardOptions = {}): Promise<ApplyEntityOpOutcome> {
    switch (op.entityType) {
        case 'item':
            return applyWith(itemApplier(opts), userId, op);
        case 'routine':
            return applyWith(routineApplier, userId, op);
        case 'person':
            return applyWith({ dao: peopleDAO, hydrate: noHydration, unstampedFields: [] }, userId, op);
        case 'workContext':
            return applyWith({ dao: workContextsDAO, hydrate: noHydration, unstampedFields: [] }, userId, op);
        case 'reviewInbox':
            return applyWith({ dao: reviewInboxesDAO, hydrate: noHydration, unstampedFields: [] }, userId, op);
        case 'itemBrief':
            return applyWith({ dao: itemBriefsDAO, hydrate: noHydration, unstampedFields: [] }, userId, op);
        case 'claudeAsk':
            return applyWith({ dao: claudeAsksDAO, hydrate: noHydration, unstampedFields: [] }, userId, op);
    }
}

async function applyWith<T extends EntitySnapshot>(applier: RowApplier<T>, userId: string, op: OperationInterface): Promise<ApplyEntityOpOutcome> {
    const asPushed = { snapshot: op.snapshot };
    for (const _attempt of Array.from({ length: APPLY_ATTEMPTS })) {
        const outcome = await attemptApply(applier, userId, resetToPushed(op, asPushed.snapshot));
        if (outcome !== 'row_changed') {
            return outcome;
        }
    }
    throw new Error(`[apply-op] ${op.entityType} ${op.entityId} kept changing under the write; gave up after ${APPLY_ATTEMPTS} attempts`);
}

/** A retry must not keep what the previous attempt took from a row that has since changed. */
function resetToPushed(op: OperationInterface, pushedSnapshot: EntitySnapshot | null): OperationInterface {
    op.snapshot = pushedSnapshot;
    delete op.detachedCalendar;
    delete op.rowAlreadyTrash;
    return op;
}

async function attemptApply<T extends EntitySnapshot>(applier: RowApplier<T>, userId: string, op: OperationInterface): Promise<AttemptOutcome> {
    // Cast: the driver's `WithId<T>` is `T` for these string-id rows.
    const existing = (await applier.dao.findByOwnerAndId(op.entityId, userId)) as T | null;
    if (op.opType === 'delete') {
        return deleteRow(applier.dao, userId, op, existing);
    }
    if (!op.snapshot) {
        // An rsvp op: nothing to write to the collection by design.
        return 'applied';
    }
    applier.hydrate(existing, op);
    // Cast: the op's entityType picked the applier, and validation holds the snapshot to that type.
    const snapshot = op.snapshot as T;
    if (!existing) {
        return op.opType === 'update' ? skipUpdateOfMissingRow(op) : insertNewRow(applier.dao, userId, op.entityId, snapshot);
    }
    if (!incomingWinsLww(existing.updatedTs, snapshot.updatedTs)) {
        return 'skipped_stale';
    }
    return replaceRowAsRead(applier, { userId, entityId: op.entityId, existing }, snapshot);
}

/**
 * Delete ops ship with `snapshot: null` over the wire, but the fan-out — GCal pushback, the
 * person/workContext reference cascades — needs the pre-delete state to know which Google event to
 * cancel or which name to leave as a breadcrumb. The row read just before the delete becomes the
 * op's snapshot; an op that already carries one keeps it. Deletion wins over any concurrent write,
 * so the delete itself is unconditional.
 */
async function deleteRow<T extends EntitySnapshot>(dao: AbstractDAO<T>, userId: string, op: OperationInterface, existing: T | null): Promise<'applied'> {
    if (!op.snapshot && existing) {
        op.snapshot = existing;
    }
    if (!existing) {
        console.log('[apply-op] delete of a row already gone; the cascades will no-op', { entityType: op.entityType, entityId: op.entityId });
    }
    await dao.deleteByOwner(op.entityId, userId);
    return 'applied';
}

/**
 * An update whose target row is gone means the entity was deleted (or superseded — a routine
 * regeneration replaced its items, a cross-account reassign moved it away) after the client queued
 * the op. Resurrecting it reintroduces a row the server removed on purpose, and when a successor
 * row holds the same unique key the insert throws E11000 and jams the client's push queue (the
 * 2026-08-03 stuck-sync incident). Deletion wins: the pipeline quarantines the op.
 */
function skipUpdateOfMissingRow(op: OperationInterface): 'skipped_missing' {
    console.log('[apply-op] skipped update of a missing row: deleted or superseded; not resurrecting', { entityType: op.entityType, entityId: op.entityId });
    return 'skipped_missing';
}

async function insertNewRow<T extends EntitySnapshot>(dao: AbstractDAO<T>, userId: string, entityId: string, snapshot: T): Promise<AttemptOutcome> {
    try {
        // Cast: the driver's insert type re-derives `_id` optionality from T, which a generic T hides.
        await dao.insertOne({ ...snapshot, _id: entityId } as never);
        return 'applied';
    } catch (err) {
        if (!isDuplicateKeyError(err)) {
            throw err;
        }
        return (await dao.findByOwnerAndId(entityId, userId)) ? 'row_changed' : skipUnappliableKey('create', entityId);
    }
}

/** The row an attempt read, and whose it is. */
interface RowAsRead<T> {
    userId: string;
    entityId: string;
    existing: T;
}

async function replaceRowAsRead<T extends EntitySnapshot>(applier: RowApplier<T>, read: RowAsRead<T>, snapshot: T): Promise<AttemptOutcome> {
    try {
        const wasStillAsRead = await applier.dao.replaceWhere(asReadFilter(read, applier.unstampedFields), snapshot);
        return wasStillAsRead ? 'applied' : 'row_changed';
    } catch (err) {
        if (!isDuplicateKeyError(err)) {
            throw err;
        }
        return skipUnappliableKey('update', read.entityId);
    }
}

/**
 * Duplicate unique key: the snapshot claims a key (e.g. user + calendarInstanceEventId, or an id
 * another account holds) that a DIFFERENT row owns, so this op can never apply — treat it as
 * superseded instead of failing the whole batch and wedging the client's retry loop.
 */
function skipUnappliableKey(opType: 'create' | 'update', entityId: string): 'skipped_duplicate_key' {
    console.log('[apply-op] skipped unappliable op: unique key owned by another row', { opType, entityId });
    return 'skipped_duplicate_key';
}

/** Matches the row only while it is still the version that was read. `null` matches a missing field too. */
function asReadFilter<T extends EntitySnapshot>({ userId, entityId, existing }: RowAsRead<T>, unstampedFields: readonly (keyof T & string)[]): Filter<T> {
    const unstamped = Object.fromEntries(unstampedFields.map((field) => [field, existing[field] ?? null]));
    // Cast: a filter assembled from field names cannot be checked against the driver's Filter<T>.
    return { ...unstamped, _id: entityId, user: userId, updatedTs: existing.updatedTs } as Filter<T>;
}
