import dayjs from 'dayjs';
import type { Document, Filter, WithId } from 'mongodb';
import type AbstractDAO from '../dataAccess/abstractDAO.js';
import { NOTES_ANCHOR_FIELD } from './serverOnlyFields.js';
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
 * The timestamp a run started at `clock` gives a row currently stamped `storedUpdatedTs`: the clock
 * itself, unless the row is already past it — then one millisecond after the row.
 *
 * A row level with the clock keeps the clock (no +1 ms): that is a second write by the same run,
 * and lifting it would leave the row ahead of a `lastSyncedFromGCalTs` the first write stamped to
 * the same instant — `isMissedPush` would read that as an unsent local edit and push Google's own
 * change back.
 *
 * "Past the clock" is the string order last-write-wins itself compares. A stored value that is
 * past the clock in that order but is not a date cannot be advanced by a millisecond; it is kept
 * as it is, because any other answer would move the row backwards.
 *
 * This is the readable statement of the rule. Production stamps with `monotonicStampExpression`,
 * inside the Mongo update; one table in `tests/monotonicStamp.test.ts` runs every case through
 * both, so change both together.
 */
export function nextUpdatedTs(storedUpdatedTs: string | undefined, clock: string): string {
    if (!storedUpdatedTs || storedUpdatedTs <= clock) {
        return clock;
    }
    const storedInstant = dayjs(storedUpdatedTs);
    return storedInstant.isValid() ? storedInstant.add(1, 'millisecond').toISOString() : storedUpdatedTs;
}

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
 * `nextUpdatedTs` as a Mongo expression over the stored row. A stored value past the clock that
 * Mongo cannot parse as a date is kept as it is — never replaced by the (earlier) clock, and never
 * a failed write.
 */
function monotonicStampExpression(clock: string): Document {
    const storedInstant = { $dateFromString: { dateString: '$updatedTs', onError: null, onNull: null } };
    const oneMillisecondLater = { $dateToString: { date: { $add: [storedInstant, 1] }, format: ISO_MILLIS_FORMAT, onNull: '$updatedTs' } };
    return { $cond: [{ $gt: ['$updatedTs', { $literal: clock }] }, oneMillisecondLater, { $literal: clock }] };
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

/** The update pipeline for one stamped change — for a caller that runs the update itself (a DAO-generic `updateMany`). */
export function stampedUpdatePipeline<T>(write: StampedChange<T>): Document[] {
    const stamp = monotonicStampExpression(write.clock);
    const stampedFields = Object.fromEntries(['updatedTs', ...(write.stampedWithUpdatedTs ?? [])].map((field) => [field, stamp]));
    const rename: Record<string, string | undefined> = write.rename ?? {};
    // One stage: every expression in it reads the row as it was BEFORE the stage, so all stamped
    // fields get the same value and a rename reads its source before anything else moves.
    const content = { ...literalFields(write.set ?? {}), ...literalFields(write.setPath ?? {}), ...pulledFields(write.pull ?? {}) };
    const setStage = { $set: { ...renamedFields(rename), ...content, ...stampedFields } };
    // The notes anchor goes with every stamped write: this build cannot say whether the write moved
    // the notes, and a kept anchor would be stale after a roll forward (`lib/serverOnlyFields.ts`).
    return [setStage, { $unset: [...Object.keys(rename), ...(write.unset ?? []), NOTES_ANCHOR_FIELD] }];
}

/**
 * Applies the write to the one row matching `filter` and returns the row as stored afterwards —
 * the snapshot to record the op from. Null when no row matches (deleted, moved to another owner,
 * or changed so a guard in the filter no longer holds); never upserts, so a row deleted since the
 * caller read it is not resurrected.
 */
export async function writeStamped<T extends StampedRow>(dao: AbstractDAO<T>, write: StampedWrite<T>): Promise<WithId<T> | null> {
    return await dao.findOneAndUpdate(write.filter, stampedUpdatePipeline(write));
}

/**
 * Applies the write to every row matching `filter`, each stamped from its own stored timestamp.
 * Returns how many rows the write reached (`matchedCount`) — not `modifiedCount`, which leaves out a
 * row that already held these values under this stamp (a second pass of the same run) although the
 * write holds for it just the same.
 */
export async function writeManyStamped<T extends StampedRow>(dao: AbstractDAO<T>, write: StampedWrite<T>): Promise<number> {
    const result = await dao.updateMany(write.filter, stampedUpdatePipeline(write));
    return result.matchedCount;
}
