import { describe, expect, it } from 'vitest';
import {
    canExtendEndedRoutine,
    canPauseRoutine,
    hasSplitSuccessor,
    isCalendarScheduleChanged,
    isStartDateChanged,
    wouldStayEnded,
} from '../components/routines/routineEditDecision';
import type { StoredRoutine } from '../types/MyDB';

function make(overrides: Partial<StoredRoutine> = {}): StoredRoutine {
    const base: StoredRoutine = {
        _id: 'r-1',
        userId: 'u-1',
        title: 'Standup',
        routineType: 'calendar',
        rrule: 'FREQ=WEEKLY;BYDAY=MO',
        template: {},
        active: true,
        createdTs: '2026-01-01T00:00:00.000Z',
        updatedTs: '2026-01-01T00:00:00.000Z',
        calendarItemTemplate: { timeOfDay: '09:00', duration: 30 },
    };
    return { ...base, ...overrides };
}

function makeNonCalendar(): StoredRoutine {
    return {
        _id: 'r-1',
        userId: 'u-1',
        title: 'Review inbox',
        routineType: 'nextAction',
        rrule: 'FREQ=WEEKLY;BYDAY=MO',
        template: {},
        active: true,
        createdTs: '2026-01-01T00:00:00.000Z',
        updatedTs: '2026-01-01T00:00:00.000Z',
    };
}

describe('isCalendarScheduleChanged', () => {
    it('returns false for a title-only change (regression: would previously trigger a split)', () => {
        const previous = make();
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: previous.rrule,
                timeOfDay: '09:00',
                duration: 30,
            }),
        ).toBe(false);
    });

    it('returns true when the rrule changed (e.g. BYDAY MO → TU)', () => {
        const previous = make();
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: 'FREQ=WEEKLY;BYDAY=TU',
                timeOfDay: '09:00',
                duration: 30,
            }),
        ).toBe(true);
    });

    it('returns true when timeOfDay changed', () => {
        const previous = make();
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: previous.rrule,
                timeOfDay: '10:30',
                duration: 30,
            }),
        ).toBe(true);
    });

    it('returns true when duration changed', () => {
        const previous = make();
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: previous.rrule,
                timeOfDay: '09:00',
                duration: 60,
            }),
        ).toBe(true);
    });

    it('returns false for a non-calendar routine edit regardless of rrule change', () => {
        const previous = makeNonCalendar();
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'nextAction',
                rrule: 'FREQ=DAILY',
                timeOfDay: undefined,
                duration: undefined,
            }),
        ).toBe(false);
    });

    it('returns false when rrule differs only in clause order (stored BYDAY last → form BYDAY first)', () => {
        // Regression from a live E4 run: stored rrule was FREQ=WEEKLY;UNTIL=...;BYDAY=MO,
        // but the dialog's edit round-trip produced FREQ=WEEKLY;BYDAY=MO;UNTIL=... — same schedule.
        const previous = make({ rrule: 'FREQ=WEEKLY;UNTIL=20260503T205959Z;BYDAY=MO' });
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20260503T235959Z',
                timeOfDay: '09:00',
                duration: 30,
            }),
        ).toBe(false);
    });

    it('returns false when UNTIL differs only in time-of-day within the same UTC date', () => {
        // parseEndsFromRrule drops UNTIL's time; buildFinalRrule reassembles at 23:59:59Z.
        // Same end date in UTC → no real schedule change.
        const previous = make({ rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20260503T000001Z' });
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20260503T235959Z',
                timeOfDay: '09:00',
                duration: 30,
            }),
        ).toBe(false);
    });

    it('returns true when UNTIL moves to a different UTC date', () => {
        const previous = make({ rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20260503T235959Z' });
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20260510T235959Z',
                timeOfDay: '09:00',
                duration: 30,
            }),
        ).toBe(true);
    });

    it('returns false even when the stored UNTIL is a corrupted "Invalid Date" value', () => {
        // Defensive regression: a prior bug produced UNTIL=Invalid DateT235959Z in some routines.
        // A title-only re-save should not try to "fix" that by treating it as a schedule change.
        const previous = make({ rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=Invalid DateT235959Z' });
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=Invalid DateT235959Z',
                timeOfDay: '09:00',
                duration: 30,
            }),
        ).toBe(false);
    });

    it('returns false when BYDAY list is re-ordered', () => {
        const previous = make({ rrule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR' });
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: 'FREQ=WEEKLY;BYDAY=FR,MO,WE',
                timeOfDay: '09:00',
                duration: 30,
            }),
        ).toBe(false);
    });

    it('returns true when switching from non-calendar to calendar introduces a schedule template', () => {
        const previous = makeNonCalendar();
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: previous.rrule,
                timeOfDay: '09:00',
                duration: 30,
            }),
        ).toBe(true);
    });

    // ── all-day toggling ──────────────────────────────────────────────────────

    it('returns true when toggling timed → allDay (template shape changes, items must regen)', () => {
        const previous = make(); // timed: 09:00 / 30
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: previous.rrule,
                timeOfDay: undefined,
                duration: undefined,
                allDay: true,
            }),
        ).toBe(true);
    });

    it('returns true when toggling allDay → timed (template shape changes, items must regen)', () => {
        const previous = make({ calendarItemTemplate: { allDay: true } });
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: previous.rrule,
                timeOfDay: '09:00',
                duration: 30,
                allDay: false,
            }),
        ).toBe(true);
    });

    it('returns false for an allDay → allDay re-save with no rrule change (hidden form defaults must not trip)', () => {
        // Form keeps timeOfDay='09:00' / duration=60 hidden when allDay is on. A title-only save
        // must NOT flag a schedule change just because those values disagree with the prior
        // (undefined) values on the stored template.
        const previous = make({ calendarItemTemplate: { allDay: true } });
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: previous.rrule,
                timeOfDay: '09:00',
                duration: 60,
                allDay: true,
            }),
        ).toBe(false);
    });

    it('returns true when allDay → allDay but the rrule changed', () => {
        const previous = make({ calendarItemTemplate: { allDay: true } });
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: 'FREQ=WEEKLY;BYDAY=TU',
                timeOfDay: undefined,
                duration: undefined,
                allDay: true,
            }),
        ).toBe(true);
    });

    it('returns true when timed → timed and only timeOfDay changed (regression guard for the new branch)', () => {
        const previous = make(); // timed: 09:00 / 30
        expect(
            isCalendarScheduleChanged(previous, {
                routineType: 'calendar',
                rrule: previous.rrule,
                timeOfDay: '10:30',
                duration: 30,
                allDay: false,
            }),
        ).toBe(true);
    });
});

describe('isStartDateChanged', () => {
    it('returns false when both are unset', () => {
        const previous = make();
        expect(isStartDateChanged(previous, { routineType: 'calendar', rrule: previous.rrule, timeOfDay: '09:00', duration: 30 })).toBe(false);
    });

    it('returns false when the same startDate is re-submitted', () => {
        const previous = make({ startDate: '2026-06-15' });
        expect(
            isStartDateChanged(previous, { routineType: 'calendar', rrule: previous.rrule, timeOfDay: '09:00', duration: 30, startDate: '2026-06-15' }),
        ).toBe(false);
    });

    it('returns true when adding a startDate', () => {
        const previous = make();
        expect(
            isStartDateChanged(previous, { routineType: 'calendar', rrule: previous.rrule, timeOfDay: '09:00', duration: 30, startDate: '2026-06-15' }),
        ).toBe(true);
    });

    it('returns true when clearing a startDate', () => {
        const previous = make({ startDate: '2026-06-15' });
        expect(isStartDateChanged(previous, { routineType: 'calendar', rrule: previous.rrule, timeOfDay: '09:00', duration: 30 })).toBe(true);
    });

    it('treats empty string and undefined as equivalent', () => {
        const previous = make({ startDate: '' });
        expect(isStartDateChanged(previous, { routineType: 'calendar', rrule: previous.rrule, timeOfDay: '09:00', duration: 30 })).toBe(false);
    });
});

// The editor's Pause action: only a running routine pauses, and a calendar series that already
// ended (UNTIL in the past) has nothing left to stop.
describe('canPauseRoutine', () => {
    it('allows pausing an active routine', () => {
        expect(canPauseRoutine(make())).toBe(true);
        expect(canPauseRoutine(make({ routineType: 'nextAction' }))).toBe(true);
    });

    it('refuses an already paused routine', () => {
        expect(canPauseRoutine(make({ active: false }))).toBe(false);
    });

    it('refuses a calendar routine whose series has ended', () => {
        expect(canPauseRoutine(make({ rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20200101T235959Z' }))).toBe(false);
    });

    it('only a calendar series ends — a next-action routine with a past UNTIL still pauses', () => {
        expect(canPauseRoutine(make({ routineType: 'nextAction', rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20200101T235959Z' }))).toBe(true);
    });
});

// An ended calendar routine can be continued by moving its end — unless it is the capped first half
// of a "this and all following" split: its continuation already runs, so reviving it doubles every occurrence.
describe('ended-routine extension', () => {
    const ended = make({ _id: 'head', rrule: 'FREQ=YEARLY;UNTIL=20251028T235959Z', active: false, createdTs: '2023-10-25T00:00:00.000Z' });

    it('hasSplitSuccessor finds the routine split off this one', () => {
        expect(hasSplitSuccessor(ended, [ended, make({ _id: 'tail', splitFromRoutineId: 'head' })])).toBe(true);
        expect(hasSplitSuccessor(ended, [ended, make({ _id: 'other', splitFromRoutineId: 'someone-else' })])).toBe(false);
    });

    it('canExtendEndedRoutine: an ended routine without a continuation can be extended', () => {
        expect(canExtendEndedRoutine(ended, [ended])).toBe(true);
    });

    it('canExtendEndedRoutine: not the capped head of a split, and not a routine that has not ended', () => {
        expect(canExtendEndedRoutine(ended, [ended, make({ _id: 'tail', splitFromRoutineId: 'head' })])).toBe(false);
        expect(canExtendEndedRoutine(make({ rrule: 'FREQ=YEARLY' }), [])).toBe(false);
    });

    it('wouldStayEnded: an end still in the past (or Never) decides whether the save continues it', () => {
        expect(wouldStayEnded(ended, 'FREQ=YEARLY;UNTIL=20251231T235959Z')).toBe(true);
        expect(wouldStayEnded(ended, 'FREQ=YEARLY')).toBe(false);
        expect(wouldStayEnded(ended, 'FREQ=YEARLY;COUNT=2')).toBe(true);
    });
});
