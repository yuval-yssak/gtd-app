import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { RRule, type Weekday } from 'rrule';
import type { StoredRoutine } from '../types/MyDB';
import { formatDisplayDate } from './displayDate';
import { hasAtLeastOne } from './typeUtils';

dayjs.extend(utc);

/**
 * Thrown when an rrule series has no further occurrences (UNTIL/COUNT exhausted). Callers catch
 * this to deactivate the owning routine rather than logging a generic error. Mirrors the
 * server-side `RruleExhaustedError` in `api-server/src/lib/rruleHelpers.ts`.
 */
export class RruleExhaustedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RruleExhaustedError';
    }
}

/**
 * Parse an rrule string (without DTSTART) into an RRule instance anchored to a given date.
 * DTSTART must be supplied separately because next-action routines set it dynamically
 * to the completion date rather than using a fixed start.
 */
function parseRrule(rruleStr: string, dtstart: Date): RRule {
    // Embed DTSTART in the rrule string rather than spreading rule.options.
    // RRule.fromString() without a DTSTART inherits byhour/byminute/bysecond from the
    // current clock time, so spreading those options produces occurrences at the wrong
    // time of day (e.g. the test run's clock time instead of the intended anchor time).
    const dtStartStr = `${dayjs(dtstart).utc().format('YYYYMMDDTHHmmss')}Z`;
    return RRule.fromString(`DTSTART:${dtStartStr}\nRRULE:${rruleStr}`);
}

/**
 * Return the first rrule occurrence at or after `afterDate`.
 * - `includeAnchor=false` (default): strictly after — used after item completion so a same-day
 *   completion advances to the next occurrence.
 * - `includeAnchor=true`: the anchor itself counts — used when generating the *first* item for a
 *   brand-new routine so a daily/interval rule lands today rather than tomorrow.
 */
export function computeNextOccurrence(rruleStr: string, afterDate: Date, includeAnchor = false): Date {
    const rule = parseRrule(rruleStr, afterDate);
    const next = rule.after(afterDate, includeAnchor);
    if (!next) {
        throw new RruleExhaustedError(`rrule "${rruleStr}" has no occurrence after ${dayjs(afterDate).toISOString()}`);
    }
    return next;
}

/**
 * First occurrence on or after `fromDate` of a rule anchored at `dtstartDate` (both YYYY-MM-DD,
 * read as UTC days like the generator does), or null when the rule has none left. The anchor
 * matters for rules that take their day from DTSTART — a bare FREQ=YEARLY repeats on the start
 * date, not on whatever day it is today.
 */
export function firstOccurrenceOnOrAfter(rruleStr: string, dtstartDate: string, fromDate: string): string | null {
    const rule = parseRrule(rruleStr, dayjs.utc(dtstartDate).toDate());
    const next = rule.after(dayjs.utc(fromDate).toDate(), true);
    return next ? dayjs.utc(next).format('YYYY-MM-DD') : null;
}

/**
 * Infer floating-vs-fixed from an rrule string alone, for routines with no explicit
 * `recurrenceAnchor` stored (back-compat fallback — see `StoredRoutine.recurrenceAnchor`).
 * 'fixed' when the rule pins a day via BYMONTHDAY/BYDAY; 'floating' otherwise (including DAILY,
 * where the distinction is moot, and bare YEARLY, which has no day-of-year picker yet).
 * Mirrors the server-side `deriveRecurrenceAnchor` in `api-server/src/lib/rruleHelpers.ts`.
 */
export function deriveRecurrenceAnchor(rruleStr: string): 'floating' | 'fixed' {
    const upper = rruleStr.toUpperCase();
    return /(^|;)BYMONTHDAY=/.test(upper) || /(^|;)BYDAY=/.test(upper) ? 'fixed' : 'floating';
}

const WEEKDAY_NAMES: Record<number, string> = { 0: 'Mon', 1: 'Tue', 2: 'Wed', 3: 'Thu', 4: 'Fri', 5: 'Sat', 6: 'Sun' };

type ByWeekdayEntry = number | Weekday | null;

/**
 * Flatten rrule's parsed byweekday (bare numbers 0–6 or Weekday objects, single or array) into
 * plain weekday numbers. Monday (0) is falsy, hence the explicit != null check.
 */
export function normalizeByWeekday(byweekday: ByWeekdayEntry | ByWeekdayEntry[]): number[] {
    return (Array.isArray(byweekday) ? byweekday : [byweekday])
        .filter((day): day is number | Weekday => day != null)
        .map((day) => (typeof day === 'number' ? day : day.weekday));
}

/** Convert an rrule string into a short human-readable label, e.g. "Every 3 days" or "Every Mon & Thu". */
export function formatRrule(rruleStr: string): string {
    try {
        // Provide a dummy DTSTART so RRule.fromString can parse without error
        const rule = RRule.fromString(`DTSTART:20240101T000000Z\nRRULE:${rruleStr}`);
        const { freq, interval = 1, byweekday, bymonthday } = rule.options;

        if (freq === RRule.YEARLY) {
            return 'Every year';
        }

        if (freq === RRule.MONTHLY) {
            const dayArr = Array.isArray(bymonthday) ? bymonthday : null;
            // hasAtLeastOne narrows bymonthday[0] to number — avoids the T | undefined index access type
            const day = dayArr && hasAtLeastOne(dayArr) ? dayArr[0] : typeof bymonthday === 'number' ? bymonthday : null;
            // If BYMONTHDAY is absent, fall through to rule.toText() rather than fabricating a wrong label
            if (day !== null) {
                if (interval > 1) {
                    return `Every ${day}th of every ${interval} months`;
                }
                return `Every ${day}th of the month`;
            }
        }

        if (freq === RRule.WEEKLY) {
            const days = normalizeByWeekday(byweekday)
                .map((weekdayNum) => WEEKDAY_NAMES[weekdayNum] ?? '')
                .join(' & ');
            if (interval > 1) {
                return days ? `Every ${days}, every ${interval} weeks` : `Every ${interval} weeks`;
            }
            return days ? `Every ${days}` : 'Every week';
        }

        if (freq === RRule.DAILY) {
            if (interval === 1) {
                return 'Every day';
            }
            return `Every ${interval} days`;
        }

        return rule.toText();
    } catch {
        return rruleStr;
    }
}

/** Format duration in minutes as a human-readable string, e.g. 90 → "1h 30m", 60 → "1h", 45 → "45m". */
function formatDuration(minutes: number): string {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    if (h > 0 && m > 0) return `${h}h ${m}m`;
    if (h > 0) return `${h}h`;
    return `${m}m`;
}

/**
 * Format a calendar routine's schedule as a human-readable string combining frequency, time, duration,
 * and date range (for split routines). Examples:
 * - "Every Thu at 18:00 for 3h"
 * - "Every 3 days at 09:00 for 1h, until Apr 14"
 * - "Every 3 days at 09:00 for 1h, from Apr 15"
 */
export function formatCalendarRrule(routine: StoredRoutine): string {
    const freqPart = formatRrule(routine.rrule);
    const { calendarItemTemplate } = routine;
    if (!calendarItemTemplate) {
        return freqPart;
    }
    const rangePart = formatDateRange(routine);
    if (calendarItemTemplate.allDay) {
        return `${freqPart} (all day)${rangePart}`;
    }
    const { timeOfDay, duration } = calendarItemTemplate;
    if (timeOfDay === undefined || duration === undefined) {
        return `${freqPart}${rangePart}`;
    }
    const timePart = `at ${timeOfDay}`;
    const durationPart = `for ${formatDuration(duration)}`;
    return `${freqPart} ${timePart} ${durationPart}${rangePart}`;
}

/** Human-readable schedule for any routine — calendar routines include time/duration/range. */
export function formatRoutineSchedule(routine: StoredRoutine): string {
    return routine.routineType === 'calendar' ? formatCalendarRrule(routine) : formatRrule(routine.rrule);
}

/** "until Apr 14" when the rrule caps the series, or null. */
function untilPart(rrule: string): string | null {
    const untilMatch = rrule.match(/UNTIL=(\d{4})(\d{2})(\d{2})/);
    return untilMatch ? `until ${formatDisplayDate(dayjs(`${untilMatch[1]}-${untilMatch[2]}-${untilMatch[3]}`), 'MMM D')}` : null;
}

/** "5 occurrences" when the rrule is COUNT-bounded, or null. */
function countPart(rrule: string): string | null {
    const countMatch = rrule.match(/COUNT=(\d+)/);
    if (!countMatch?.[1]) {
        return null;
    }
    const count = parseInt(countMatch[1], 10);
    return `${count} occurrence${count === 1 ? '' : 's'}`;
}

/** Extracts date range context for split routines (UNTIL for the head, start date for the tail). */
function formatDateRange(routine: StoredRoutine): string {
    const parts = [
        routine.splitFromRoutineId ? `from ${formatDisplayDate(dayjs(routine.createdTs), 'MMM D')}` : null,
        untilPart(routine.rrule),
        countPart(routine.rrule),
    ].filter((part): part is string => part !== null);
    if (!hasAtLeastOne(parts)) {
        return '';
    }
    return `, ${parts.join(', ')}`;
}
