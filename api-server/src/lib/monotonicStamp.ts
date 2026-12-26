import dayjs from 'dayjs';
import type { Document, Filter, WithId } from 'mongodb';
import type AbstractDAO from '../dataAccess/abstractDAO.js';
import { stableStringify } from './stableStringify.js';

/**
 * Server writes to synced rows whose `updatedTs` can never move backwards.
 *
 * A calendar sync run stamps its writes with the moment the run STARTED (`ctx.now`), which also
 * anchors its time windows and the missed-push fence. A row edited through the API or a device
 * after that moment is newer than the run's clock, so stamping the clock on it moved the row's
 * `updatedTs` backwards — and every device that had already pulled the edit then rejected the
 * server's version for good (last-write-wins compares `updatedTs`). That was the 2026-12-23 drift.
 *
 * The stamp is computed by Mongo from the row AS STORED at the moment of the write, in one atomic
 * update, so a writer landing between the caller's read and this write cannot be stamped under.
 * The returned row is the stored one: recording the op from it (instead of from the caller's
 * earlier read) keeps a concurrent edit to other fields in the snapshot every device receives.
 */

/** A row with the conflict-resolution anchor every synced entity carries. */
interface StampedRow {
    updatedTs: string;
}

/**
 * The timestamp a run started at `clock` gives a row currently stamped `storedUpdatedTs`:
 * `max(clock, stored + 1 ms)`. Strict — every stamped write moves the row's timestamp, including a
 * second write by the same run (a row level with the clock goes one millisecond past it). A write
 * that changed the row and left the stamp alone would be invisible to anything that compares
 * versions by `(id, updatedTs)`: the replica check of docs/plans/sync-convergence.md, and a device
 * deciding whether a re-delivered op is news.
 *
 * The sync anchors pay for the strictness: see `LEVEL_ANCHOR_FIELDS`.
 *
 * "At or past the clock" is the string order last-write-wins itself compares. A stored value that
 * is past the clock in that order but is not a date cannot be advanced by a millisecond; it is kept
 * as it is, because any other answer would move the row backwards.
 *
 * This is the readable statement of the rule. Production stamps with `monotonicStampExpression`,
 * inside the Mongo update; one table in `tests/monotonicStamp.test.ts` runs every case through
 * both, so change both together.
 */
export function nextUpdatedTs(storedUpdatedTs: string | undefined, clock: string): string {
    if (!storedUpdatedTs || storedUpdatedTs < clock) {
        return clock;
    }
    const storedInstant = dayjs(storedUpdatedTs);
    return storedInstant.isValid() ? storedInstant.add(1, 'millisecond').toISOString() : storedUpdatedTs;
}

/**
 * Google sync anchors that move with `updatedTs` when a write nudges the row past a stamp it
 * already held (stored at or past the clock) and the anchor was level with that stamp.
 *
 * A calendar sync stamps `lastSyncedFromGCalTs` to the very instant it stamps `updatedTs`, which
 * tells `isMissedPush` "this version came from Google". When the same run (or one that started
 * earlier) writes the row again, the strict stamp moves `updatedTs` one millisecond on; left
 * behind, the anchor would make the row read as an unsent local edit and the next missed-push sweep
 * would push Google's own change back. A write at a LATER clock leaves the anchor alone, as it
 * always has: that write is news Google has not seen.
 */
export const LEVEL_ANCHOR_FIELDS = ['lastSyncedFromGCalTs', 'lastPushedToGCalTs'] as const;

/** What one stamped write changes, and the clock of the run that makes it. */
export interface StampedChange<T> {
    /** Fields to store verbatim. `updatedTs` is stamped by the write and may not be listed. */
    set?: Omit<Partial<T>, 'updatedTs'>;
    unset?: readonly (keyof T & string)[];
    /** Embedded fields to store verbatim, by dotted path (`'template.peopleIds'`) — the rest of the embedded value is left alone. */
    setPath?: Record<string, unknown>;
    /** One value to take out of each named list, as `$pull` does. A list left empty is dropped: consumers test these lists for truthiness. */
    pull?: Partial<Record<keyof T & string, unknown>>;
    /** Fields to move (`from` → `to`), as `$rename` does: a row without the `from` field keeps its `to` value. */
    rename?: Partial<Record<keyof T & string, keyof T & string>>;
    /** Fields that must hold the very same instant as `updatedTs` (the item-level inbound anchor). */
    stampedWithUpdatedTs?: readonly (keyof T & string)[];
    /** The run's clock — `ctx.now` for a calendar sync, the current time for a one-shot writer. */
    clock: string;
}

/** One write to synced rows: which rows, and what changes. */
export interface StampedWrite<T> extends StampedChange<T> {
    filter: Filter<T>;
}

/** The field changes that turn `basis` into `next`, for a writer that built a whole row from an earlier read. */
export interface RowChange<T> {
    set: Omit<Partial<T>, 'updatedTs'>;
    unset: (keyof T & string)[];
}

const NEVER_PART_OF_A_CHANGE: ReadonlySet<string> = new Set(['_id', 'updatedTs']);

/**
 * Expresses "replace the row I read with this one" as the fields that actually differ, so the write
 * touches only what the writer changed and an edit another writer made to any OTHER field since
 * the read survives. Top-level granularity: a changed embedded value is set whole.
 */
export function rowChangeBetween<T extends StampedRow>(basis: T, next: T): RowChange<T> {
    const basisFields: Record<string, unknown> = Object.fromEntries(Object.entries(basis));
    const nextFields: Record<string, unknown> = Object.fromEntries(Object.entries(next));
    const isChangeable = (key: string) => !NEVER_PART_OF_A_CHANGE.has(key);
    const isPresent = (fields: Record<string, unknown>, key: string) => fields[key] !== undefined;
    const changed = Object.keys(nextFields).filter(
        (key) => isChangeable(key) && isPresent(nextFields, key) && stableStringify(nextFields[key]) !== stableStringify(basisFields[key]),
    );
    const dropped = Object.keys(basisFields).filter((key) => isChangeable(key) && isPresent(basisFields, key) && !isPresent(nextFields, key));
    return {
        // Casts: the keys were read off `T` values, which Object.keys widens to string.
        set: Object.fromEntries(changed.map((key) => [key, nextFields[key]])) as RowChange<T>['set'],
        unset: dropped as RowChange<T>['unset'],
    };
}

const ISO_MILLIS_FORMAT = '%Y-%m-%dT%H:%M:%S.%LZ';

/**
 * `nextUpdatedTs` as a Mongo expression over the stored row. A stored value at or past the clock that
 * Mongo cannot parse as a date is kept as it is — never replaced by the (earlier) clock, and never
 * a failed write.
 */
function monotonicStampExpression(clock: string): Document {
    const storedInstant = { $dateFromString: { dateString: '$updatedTs', onError: null, onNull: null } };
    const oneMillisecondLater = { $dateToString: { date: { $add: [storedInstant, 1] }, format: ISO_MILLIS_FORMAT, onNull: '$updatedTs' } };
    return { $cond: [isAtOrPastClock(clock), oneMillisecondLater, { $literal: clock }] };
}

/** True for a row the write has to nudge past its own stamp. A row without a stamp sorts below every string. */
function isAtOrPastClock(clock: string): Document {
    return { $gte: ['$updatedTs', { $literal: clock }] };
}

/** An anchor level with a stamp the write nudges takes the new stamp; any other is left exactly as stored (absent stays absent). */
function levelAnchorExpression(anchor: string, clock: string, stamp: Document): Document {
    const movesWithStamp = { $and: [isAtOrPastClock(clock), { $eq: [`$${anchor}`, '$updatedTs'] }] };
    return { $cond: [movesWithStamp, stamp, { $ifNull: [`$${anchor}`, '$$REMOVE'] }] };
}

/** The level anchors this write does not decide itself. */
function levelAnchorFields<T>(write: StampedChange<T>, stamp: Document): Document {
    const decidedByWrite = fieldsDecidedBy(write);
    const followers = LEVEL_ANCHOR_FIELDS.filter((anchor) => !decidedByWrite.has(anchor));
    return Object.fromEntries(followers.map((anchor) => [anchor, levelAnchorExpression(anchor, write.clock, stamp)]));
}

/** Every field the write names itself: what it names, it decides. */
function fieldsDecidedBy<T>(write: StampedChange<T>): Set<string> {
    const rename: Record<string, string | undefined> = write.rename ?? {};
    const renamed = Object.entries(rename).flatMap(([from, to]) => (to ? [from, to] : [from]));
    return new Set<string>([...Object.keys(write.set ?? {}), ...(write.unset ?? []), ...(write.stampedWithUpdatedTs ?? []), ...renamed]);
}

/** Collections whose rows hold notes Google Calendar can also write, and so carry a notes anchor (`lib/notesAnchor.ts`). */
const NOTES_ANCHORED_COLLECTIONS: ReadonlySet<string> = new Set(['items', 'routines']);
const NOTES_ANCHOR_FIELD = 'notesEditedTs';

/**
 * Pins the notes anchor of a row that has none at the timestamp it held BEFORE this write — the
 * value the inbound-notes comparison read for it until now — so stamping `updatedTs` cannot make
 * its notes look newer than Google's. A writer that edits the notes itself lists the anchor in
 * `stampedWithUpdatedTs` instead.
 */
function pinnedNotesAnchor<T>(write: StampedChange<T>, collectionName: string): Document {
    if (!NOTES_ANCHORED_COLLECTIONS.has(collectionName) || fieldsDecidedBy(write).has(NOTES_ANCHOR_FIELD)) {
        return {};
    }
    return { [NOTES_ANCHOR_FIELD]: { $ifNull: [`$${NOTES_ANCHOR_FIELD}`, '$updatedTs', '$$REMOVE'] } };
}

/** `$literal` keeps a stored value that starts with `$` (a title, a note) from being read as a field path. */
function literalFields(fields: object): Document {
    return Object.fromEntries(
        Object.entries(fields)
            .filter(([, value]) => value !== undefined)
            .map(([key, value]) => [key, { $literal: value }]),
    );
}

/** A pipeline update cannot `$rename`; copying the source over the target (when the source exists) and dropping it is the same move. */
function renamedFields(rename: Record<string, string | undefined>): Document {
    return Object.fromEntries(Object.entries(rename).flatMap(([from, to]) => (to ? [[to, { $ifNull: [`$${from}`, `$${to}`] }]] : [])));
}

/** `$pull` for a pipeline update: the list without `value`, or no field at all once nothing is left (a missing list stays missing). */
function listWithout(field: string, value: unknown): Document {
    const remaining = { $filter: { input: { $ifNull: [`$${field}`, []] }, cond: { $ne: ['$$this', { $literal: value }] } } };
    return { $let: { vars: { remaining }, in: { $cond: [{ $eq: [{ $size: '$$remaining' }, 0] }, '$$REMOVE', '$$remaining'] } } };
}

function pulledFields(pull: Record<string, unknown>): Document {
    return Object.fromEntries(Object.entries(pull).map(([field, value]) => [field, listWithout(field, value)]));
}

/** The collection a stamped write goes to: it decides which anchors the rows carry. */
interface StampedCollection {
    COLLECTION_NAME: string;
}

/** The update pipeline for one stamped change to rows of `dao` — for a caller that runs the update itself (a DAO-generic `updateMany`). */
export function stampedUpdatePipeline<T>(write: StampedChange<T>, dao: StampedCollection): Document[] {
    const stamp = monotonicStampExpression(write.clock);
    const stampedFields = Object.fromEntries(['updatedTs', ...(write.stampedWithUpdatedTs ?? [])].map((field) => [field, stamp]));
    const rename: Record<string, string | undefined> = write.rename ?? {};
    // One stage: every expression in it reads the row as it was BEFORE the stage, so all stamped
    // fields get the same value and a rename reads its source before anything else moves.
    const content = { ...literalFields(write.set ?? {}), ...literalFields(write.setPath ?? {}), ...pulledFields(write.pull ?? {}) };
    const anchors = { ...levelAnchorFields(write, stamp), ...pinnedNotesAnchor(write, dao.COLLECTION_NAME) };
    const setStage = { $set: { ...anchors, ...renamedFields(rename), ...content, ...stampedFields } };
    const removed = [...Object.keys(rename), ...(write.unset ?? [])];
    return removed.length > 0 ? [setStage, { $unset: removed }] : [setStage];
}

/**
 * Applies the write to the one row matching `filter` and returns the row as stored afterwards —
 * the snapshot to record the op from. Null when no row matches (deleted, moved to another owner,
 * or changed so a guard in the filter no longer holds); never upserts, so a row deleted since the
 * caller read it is not resurrected.
 */
export async function writeStamped<T extends StampedRow>(dao: AbstractDAO<T>, write: StampedWrite<T>): Promise<WithId<T> | null> {
    return await dao.findOneAndUpdate(write.filter, stampedUpdatePipeline(write, dao));
}

/**
 * Applies the write to every row matching `filter`, each stamped from its own stored timestamp.
 * Returns how many rows the write reached (`matchedCount`) — not `modifiedCount`, which leaves out a
 * row that already held these values under this stamp (a second pass of the same run) although the
 * write holds for it just the same.
 */
export async function writeManyStamped<T extends StampedRow>(dao: AbstractDAO<T>, write: StampedWrite<T>): Promise<number> {
    const result = await dao.updateMany(write.filter, stampedUpdatePipeline(write, dao));
    return result.matchedCount;
}
