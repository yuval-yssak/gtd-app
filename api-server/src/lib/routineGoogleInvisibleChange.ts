import { isDeepStrictEqual } from 'node:util';
import type { RoutineInterface } from '../types/entities.js';

/**
 * Routine fields Google Calendar never sees: `rank` (the /routines display order) and
 * `lastGeneratedDate` (how far the device's generator has filled the horizon).
 */
const GOOGLE_INVISIBLE_FIELDS = ['rank', 'lastGeneratedDate'] as const;

/** The routine minus the Google-invisible fields and the `updatedTs` every write stamps. */
function withoutGoogleInvisibleFields({ rank: _rank, lastGeneratedDate: _lastGeneratedDate, updatedTs: _updatedTs, ...rest }: RoutineInterface) {
    return rest;
}

/**
 * True when `next` differs from `prior` ONLY in Google-invisible fields (plus `updatedTs`) and at
 * least one of them moved: a /routines reorder, or the generator stamping `lastGeneratedDate` right
 * after a save. Pushing the series for either is a pointless write, and the second one lands about
 * a second after the save's own push, which Google rate-limits. A plain re-save with nothing changed
 * is not this case and still pushes. Key order is ignored: the two snapshots come from different writers.
 */
export function isGoogleInvisibleRoutineChange(prior: RoutineInterface, next: RoutineInterface): boolean {
    const hasInvisibleFieldMoved = GOOGLE_INVISIBLE_FIELDS.some((field) => prior[field] !== next[field]);
    return hasInvisibleFieldMoved && isDeepStrictEqual(withoutGoogleInvisibleFields(prior), withoutGoogleInvisibleFields(next));
}
