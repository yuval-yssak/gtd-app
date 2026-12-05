import { computeSplitDate } from '../../lib/routineSplitUtils';
import type { StoredRoutine } from '../../types/MyDB';

interface RoutineEditIntent {
    routineType: StoredRoutine['routineType'];
    rrule: string;
    timeOfDay: string | undefined;
    duration: number | undefined;
    /** True when the edit produces an all-day calendar item. Defaults to false on legacy callers. */
    allDay?: boolean;
    startDate?: string | undefined;
}

/**
 * Canonicalize an rrule string by parsing each clause, normalizing multi-value clauses
 * (sorting BYDAY list, collapsing UNTIL to its UTC calendar date), and re-serializing with a
 * stable clause order. Two rrules with the same schedule compare equal, even if they differ in:
 *  - clause order (stored `FREQ;UNTIL;BYDAY` vs dialog-rebuilt `FREQ;BYDAY;UNTIL`)
 *  - UNTIL time-of-day within the same UTC date (`20:59:59Z` vs `23:59:59Z`)
 *  - BYDAY list order (`MO,WE,FR` vs `FR,MO,WE`)
 *
 * This is a regex-based shape comparator (no rrule.js dep) so corrupted UNTIL values like
 * "Invalid Date" don't bypass canonicalization and trip the schedule-changed check.
 *
 * MIRROR: api-server/src/lib/rruleCanonical.ts — keep the canonicalization rules in sync.
 */
export function canonicalRruleKey(rruleStr: string) {
    const parts = rruleStr.split(';').filter(Boolean);
    const bag = new Map<string, string>();
    for (const part of parts) {
        const eq = part.indexOf('=');
        if (eq < 0) {
            continue;
        }
        const key = part.slice(0, eq).toUpperCase();
        const value = part.slice(eq + 1);
        if (key === 'BYDAY') {
            bag.set(
                key,
                value
                    .split(',')
                    .map((d) => d.trim().toUpperCase())
                    .sort()
                    .join(','),
            );
        } else if (key === 'UNTIL') {
            // Keep only the calendar date portion: edit round-trips vary time-of-day.
            const dateMatch = value.match(/^(\d{8})/);
            bag.set(key, dateMatch?.[1] ?? value);
        } else {
            bag.set(key, value);
        }
    }
    const stableOrder = ['FREQ', 'INTERVAL', 'BYDAY', 'BYMONTHDAY', 'BYMONTH', 'WKST', 'COUNT', 'UNTIL'];
    const known = stableOrder.filter((k) => bag.has(k)).map((k) => `${k}=${bag.get(k)}`);
    const other = [...bag.keys()]
        .filter((k) => !stableOrder.includes(k))
        .sort()
        .map((k) => `${k}=${bag.get(k)}`);
    return [...known, ...other].join(';');
}

/**
 * Returns true when a calendar routine's schedule (RRULE, start time, duration, or all-day flag)
 * changed. A title- or notes-only edit returns false — the split path is reserved for schedule
 * changes so that past instances keep their original schedule. A non-calendar → calendar type
 * switch introduces a schedule template and also counts as a schedule change.
 *
 * All-day handling: toggling the allDay flag is always a schedule change (the generated items'
 * time fields change shape). When BOTH sides are all-day, timeOfDay/duration are irrelevant
 * (the template ignores them) and only the rrule diff matters — otherwise legitimate edits would
 * trip on the form's "09:00 / 60" defaults from the hidden inputs.
 */
export function isCalendarScheduleChanged(previous: StoredRoutine, edited: RoutineEditIntent) {
    if (edited.routineType !== 'calendar') {
        return false;
    }
    if (canonicalRruleKey(previous.rrule) !== canonicalRruleKey(edited.rrule)) {
        return true;
    }
    const previousAllDay = previous.calendarItemTemplate?.allDay === true;
    const editedAllDay = edited.allDay === true;
    if (previousAllDay !== editedAllDay) {
        return true;
    }
    if (previousAllDay && editedAllDay) {
        // Both sides all-day → timeOfDay/duration carry no semantic weight; only rrule could differ
        // (already checked above), so nothing left to flag.
        return false;
    }
    if (previous.calendarItemTemplate?.timeOfDay !== edited.timeOfDay) {
        return true;
    }
    return previous.calendarItemTemplate?.duration !== edited.duration;
}

/**
 * Returns true when a nextAction routine's recurrence changed (canonical rrule comparison). Only
 * fires for nextAction→nextAction edits — type switches are handled elsewhere, and calendar
 * routines have their own richer predicate above. Drives the open item's expectedBy/ignoreBefore
 * recompute: unlike the calendar predicate, a positive here never splits the routine (past
 * nextAction items are just dated done items — a recurrence rewrite doesn't alter them).
 */
export function isNextActionScheduleChanged(previous: StoredRoutine, edited: RoutineEditIntent) {
    if (previous.routineType !== 'nextAction' || edited.routineType !== 'nextAction') {
        return false;
    }
    return canonicalRruleKey(previous.rrule) !== canonicalRruleKey(edited.rrule);
}

/**
 * Returns true when the routine's startDate changed. Treats `undefined` and `''` as equivalent
 * so a form that emits `''` for an unset field doesn't look like a change to a stored `undefined`.
 * Applies to both `nextAction` and `calendar` routine types — anywhere a startDate change should
 * trigger a regenerate or split branch.
 */
export function isStartDateChanged(previous: StoredRoutine, edited: RoutineEditIntent) {
    const prev = previous.startDate ?? '';
    const next = edited.startDate ?? '';
    return prev !== next;
}

/** A calendar series whose UNTIL (or COUNT) has passed — nothing left to generate. */
export function isEndedCalendarRoutine(routine: StoredRoutine) {
    return routine.routineType === 'calendar' && wouldStayEnded(routine, routine.rrule);
}

/** True when `rrule`, anchored like `routine`, has no occurrence after today. */
export function wouldStayEnded(routine: StoredRoutine, rrule: string) {
    return computeSplitDate(rrule, routine.createdTs) === null;
}

/** True when a "this and all following" split continued `routine` in a newer routine. */
export function hasSplitSuccessor(routine: StoredRoutine, routines: readonly StoredRoutine[]) {
    return routines.some((candidate) => candidate.splitFromRoutineId === routine._id);
}

/**
 * An ended routine continues when the user moves its end out — unless it is the capped first half
 * of a split, whose continuation already runs: reviving it would double every occurrence.
 */
export function canExtendEndedRoutine(routine: StoredRoutine, routines: readonly StoredRoutine[]) {
    return isEndedCalendarRoutine(routine) && !hasSplitSuccessor(routine, routines);
}

/** Whether Pause applies: the routine is running and still has occurrences ahead to stop. */
export function canPauseRoutine(routine: StoredRoutine) {
    return routine.active && !isEndedCalendarRoutine(routine);
}
