import { describe, expect, it } from 'vitest';
import {
    buildDate,
    buildDateTime,
    buildDeterministicGCalId,
    buildRecurringSeriesPatch,
    endDate,
    endDateTime,
    isDuplicateIdError,
    seriesStartDate,
} from '../calendarProviders/GoogleCalendarProvider.js';
import { markdownToHtml } from '../lib/markdownHtml.js';
import type { RoutineInterface } from '../types/entities.js';

function makeRoutine(rrule: string, createdTs: string): RoutineInterface {
    return {
        _id: 'r1',
        user: 'u1',
        title: 't',
        routineType: 'calendar',
        rrule,
        template: {},
        active: true,
        createdTs,
        updatedTs: createdTs,
        calendarItemTemplate: { timeOfDay: '09:00', duration: 30 },
    };
}

describe('buildDateTime', () => {
    it('builds a valid dateTime for HH:MM input', () => {
        expect(buildDateTime('2026-04-11', '09:00', 'UTC')).toEqual({ dateTime: '2026-04-11T09:00:00', timeZone: 'UTC' });
    });

    it('handles 23:59 (end of day)', () => {
        expect(buildDateTime('2026-04-11', '23:59', 'UTC')).toEqual({ dateTime: '2026-04-11T23:59:00', timeZone: 'UTC' });
    });

    it('throws for empty string', () => {
        expect(() => buildDateTime('2026-04-11', '', 'UTC')).toThrow('Invalid timeOfDay');
    });

    it('throws for single-digit hour', () => {
        expect(() => buildDateTime('2026-04-11', '9:00', 'UTC')).toThrow('Invalid timeOfDay');
    });

    it('throws for format with seconds', () => {
        expect(() => buildDateTime('2026-04-11', '09:00:00', 'UTC')).toThrow('Invalid timeOfDay');
    });

    it('throws for out-of-range hour', () => {
        expect(() => buildDateTime('2026-04-11', '25:00', 'UTC')).toThrow('Invalid timeOfDay');
    });

    it('throws for out-of-range minutes', () => {
        expect(() => buildDateTime('2026-04-11', '12:60', 'UTC')).toThrow('Invalid timeOfDay');
    });

    it('accepts 00:00 (midnight)', () => {
        expect(buildDateTime('2026-04-11', '00:00', 'UTC')).toEqual({ dateTime: '2026-04-11T00:00:00', timeZone: 'UTC' });
    });
});

describe('buildDate', () => {
    it('wraps a YYYY-MM-DD string in { date } with no timeZone', () => {
        // All-day events use GCal's `{ date }` shape — no timeZone — and GCal treats the string
        // as the calendar owner's local date. Critical that we don't accidentally add a tz.
        expect(buildDate('2026-05-27')).toEqual({ date: '2026-05-27' });
    });
});

describe('endDate', () => {
    it('defaults to start + 1 day (single-day all-day event)', () => {
        expect(endDate('2026-05-27')).toEqual({ date: '2026-05-28' });
    });

    it('respects an explicit durationDays for multi-day all-day events', () => {
        expect(endDate('2026-06-01', 3)).toEqual({ date: '2026-06-04' });
    });
});

describe('endDateTime', () => {
    it('adds duration to start time', () => {
        expect(endDateTime('2026-04-11', '09:00', 60, 'UTC')).toEqual({ dateTime: '2026-04-11T10:00:00', timeZone: 'UTC' });
    });

    it('handles midnight overflow', () => {
        expect(endDateTime('2026-04-11', '23:00', 120, 'UTC')).toEqual({ dateTime: '2026-04-12T01:00:00', timeZone: 'UTC' });
    });

    it('throws for empty timeOfDay', () => {
        expect(() => endDateTime('2026-04-11', '', 60, 'UTC')).toThrow('Invalid timeOfDay');
    });

    it('throws for invalid timeOfDay format', () => {
        expect(() => endDateTime('2026-04-11', '9:00', 30, 'UTC')).toThrow('Invalid timeOfDay');
    });
});

describe('seriesStartDate', () => {
    it('snaps forward to the next BYDAY match when createdTs is not a match', () => {
        // 2026-04-22 is a Wednesday; the rule is weekly Monday — the next Monday is 2026-04-27.
        const routine = makeRoutine('FREQ=WEEKLY;BYDAY=MO', '2026-04-22T16:57:27.117Z');
        expect(seriesStartDate(routine)).toBe('2026-04-27');
    });

    it('preserves createdTs when it already matches BYDAY', () => {
        // 2026-04-27 is a Monday — already a match, stays put.
        const routine = makeRoutine('FREQ=WEEKLY;BYDAY=MO', '2026-04-27T08:00:00.000Z');
        expect(seriesStartDate(routine)).toBe('2026-04-27');
    });

    it('preserves createdTs for FREQ=DAILY (every day matches)', () => {
        const routine = makeRoutine('FREQ=DAILY', '2026-04-22T16:57:27.117Z');
        expect(seriesStartDate(routine)).toBe('2026-04-22');
    });

    it('snaps forward for multi-day BYDAY to the nearest matching day', () => {
        // 2026-04-22 is Wednesday; rule is Mon+Fri — nearest match is Fri 2026-04-24.
        const routine = makeRoutine('FREQ=WEEKLY;BYDAY=MO,FR', '2026-04-22T16:57:27.117Z');
        expect(seriesStartDate(routine)).toBe('2026-04-24');
    });

    it('snaps forward for monthly BYMONTHDAY when createdTs is before the target day', () => {
        // createdTs is Apr 22; rule is monthly on the 27th — next match is Apr 27.
        const routine = makeRoutine('FREQ=MONTHLY;BYMONTHDAY=27', '2026-04-22T16:57:27.117Z');
        expect(seriesStartDate(routine)).toBe('2026-04-27');
    });

    it('rolls to next month for monthly BYMONTHDAY when createdTs is past the target day', () => {
        // createdTs is Apr 22; rule is monthly on the 5th — next match is May 5.
        const routine = makeRoutine('FREQ=MONTHLY;BYMONTHDAY=5', '2026-04-22T16:57:27.117Z');
        expect(seriesStartDate(routine)).toBe('2026-05-05');
    });

    it('throws when the rrule has no occurrences on or after createdTs', () => {
        // UNTIL predates createdTs — the rule yields zero occurrences.
        const routine = makeRoutine('FREQ=WEEKLY;BYDAY=MO;UNTIL=20260101T000000Z', '2026-04-22T16:57:27.117Z');
        expect(() => seriesStartDate(routine)).toThrow(/no occurrences/);
    });
});

describe('buildDeterministicGCalId', () => {
    it('returns the same id for the same (entityId, integrationId) pair', () => {
        const a = buildDeterministicGCalId('item-1', 'integration-A');
        const b = buildDeterministicGCalId('item-1', 'integration-A');
        expect(a).toBe(b);
    });

    it('returns different ids for different entities under the same integration', () => {
        const a = buildDeterministicGCalId('item-1', 'integration-A');
        const b = buildDeterministicGCalId('item-2', 'integration-A');
        expect(a).not.toBe(b);
    });

    it('returns different ids for the same entity under different integrations', () => {
        const a = buildDeterministicGCalId('item-1', 'integration-A');
        const b = buildDeterministicGCalId('item-1', 'integration-B');
        expect(a).not.toBe(b);
    });

    it('produces a 32-char id within the allowed alphabet [a-v0-9]', () => {
        // GCal accepts client-supplied ids of 5–1024 chars from base32hex; sha256 hex is a strict
        // subset of [a-v0-9] (it's [0-9a-f]), so the assertion checks both length and alphabet.
        const id = buildDeterministicGCalId('some-uuid', 'integration-id');
        expect(id).toMatch(/^gtd[0-9a-f]{29}$/);
        expect(id.length).toBe(32);
    });
});

describe('isDuplicateIdError', () => {
    it('returns true for an error with numeric code 409', () => {
        const err = Object.assign(new Error('Conflict'), { code: 409 });
        expect(isDuplicateIdError(err)).toBe(true);
    });

    it('returns false for non-409 numeric codes', () => {
        const err = Object.assign(new Error('Internal Server Error'), { code: 500 });
        expect(isDuplicateIdError(err)).toBe(false);
    });

    it('returns false for errors without a numeric code', () => {
        expect(isDuplicateIdError(new Error('Something went wrong'))).toBe(false);
    });

    it('returns false for non-error values', () => {
        expect(isDuplicateIdError(null)).toBe(false);
        expect(isDuplicateIdError(undefined)).toBe(false);
        expect(isDuplicateIdError('boom')).toBe(false);
        expect(isDuplicateIdError({ code: 409 })).toBe(false);
    });
});

// A Done edit of a linked routine must change only what Done owns. events.update replaced the whole
// event, so every save wiped the user's reminders and turned a "Free" birthday "Busy".
describe('buildRecurringSeriesPatch', () => {
    const TZ = 'Asia/Jerusalem';

    it('sends only the fields Done owns — never reminders, transparency, colour or location', () => {
        const body = buildRecurringSeriesPatch(makeRoutine('FREQ=YEARLY', '2023-10-25T00:00:00.000Z'), TZ);
        expect(Object.keys(body).sort()).toEqual(['description', 'end', 'recurrence', 'start', 'summary']);
    });

    it('an all-day series clears the timed keys so a timed master really switches', () => {
        const routine = { ...makeRoutine('FREQ=YEARLY', '2023-10-25T00:00:00.000Z'), calendarItemTemplate: { allDay: true } };
        const body = buildRecurringSeriesPatch(routine, TZ);
        expect(body.start).toEqual({ date: '2023-10-25', dateTime: null, timeZone: null });
        expect(body.end).toEqual({ date: '2023-10-26', dateTime: null, timeZone: null });
    });

    it('a timed series clears the date key so an all-day master really switches', () => {
        const body = buildRecurringSeriesPatch(makeRoutine('FREQ=WEEKLY;BYDAY=MO', '2026-01-05T00:00:00.000Z'), TZ);
        expect(body.start).toEqual({ dateTime: '2026-01-05T09:00:00', timeZone: TZ, date: null });
        expect(body.end).toEqual({ dateTime: '2026-01-05T09:30:00', timeZone: TZ, date: null });
    });

    it('carries the rule with its RRULE: prefix, the title, and an emptied description when notes are gone', () => {
        const body = buildRecurringSeriesPatch(makeRoutine('FREQ=YEARLY', '2023-10-25T00:00:00.000Z'), TZ);
        expect(body).toMatchObject({ summary: 't', recurrence: ['RRULE:FREQ=YEARLY'], description: '' });
    });

    it('renders the notes as the description, since Done owns it', () => {
        const routine = { ...makeRoutine('FREQ=YEARLY', '2023-10-25T00:00:00.000Z'), template: { notes: '**Call** her' } };
        expect(buildRecurringSeriesPatch(routine, TZ).description).toBe(markdownToHtml('**Call** her'));
    });

    it('refuses a routine without a calendar template', () => {
        const { calendarItemTemplate: _template, ...routine } = makeRoutine('FREQ=YEARLY', '2023-10-25T00:00:00.000Z');
        expect(() => buildRecurringSeriesPatch(routine, TZ)).toThrow(/no calendarItemTemplate/);
    });
});
