// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoutineScheduleFields, type ScheduleLock } from '../components/routineEditor/RoutineScheduleFields';
import { type FormState, initFormState } from '../components/routineEditor/routineFormState';
import { EMPTY_USAGE_INDEX } from '../lib/entityUsage';
import type { StoredRoutine } from '../types/MyDB';

afterEach(cleanup);

/** A yearly birthday whose series a pause capped in October 2026 — the shape that blocked the repair. */
function endedBirthday(): StoredRoutine {
    return {
        _id: 'routine-ended',
        userId: 'user-1',
        title: 'Birthday',
        routineType: 'calendar',
        rrule: 'FREQ=YEARLY;UNTIL=20261028T235959Z',
        template: {},
        calendarItemTemplate: { allDay: true },
        active: false,
        createdTs: '2023-10-25T00:00:00.000Z',
        updatedTs: '2026-10-29T00:00:00.000Z',
    };
}

function renderEnded(onPatch: (patch: Partial<FormState>) => void, scheduleLock: Exclude<ScheduleLock, 'none'> = 'exceptEnds') {
    render(
        <RoutineScheduleFields
            form={initFormState(endedBirthday())}
            onPatch={onPatch}
            calendarOptions={[]}
            workContexts={[]}
            people={[]}
            usage={EMPTY_USAGE_INDEX}
            frequencyKey="ended"
            scheduleLock={scheduleLock}
        />,
    );
}

// An ended series has nothing left to generate, so its schedule is locked — except Ends: moving the
// end out (or to Never) is how the user continues the same series, keeping its Google event as is.
describe('RoutineScheduleFields on an ended calendar routine', () => {
    it('lets the user extend it: Ends → Never patches the form', () => {
        const onPatch = vi.fn();
        renderEnded(onPatch);

        fireEvent.click(screen.getByTestId('routineEndsNever'));

        expect(onPatch).toHaveBeenCalledWith({ endsMode: 'never' });
    });

    it('keeps the end date editable', () => {
        renderEnded(vi.fn());
        expect(screen.getByTestId('routineEndDate')).toHaveProperty('disabled', false);
    });

    it('still locks the type, frequency, start date and all-day switch', () => {
        renderEnded(vi.fn());
        expect(screen.getByTestId('routineTypeNextAction')).toHaveProperty('disabled', true);
        for (const radio of screen.getAllByRole('radio')) {
            expect(radio.getAttribute('aria-disabled')).toBe('true');
        }
        expect(screen.getByTestId('routineStartDate')).toHaveProperty('disabled', true);
        expect(screen.getByTestId('routineAllDayToggle').hasAttribute('data-disabled')).toBe(true);
    });

    // The capped first half of a split: its continuation already runs, so even the end stays put.
    it('locks Ends too when the whole schedule is locked', () => {
        const onPatch = vi.fn();
        renderEnded(onPatch, 'all');

        fireEvent.click(screen.getByTestId('routineEndsNever'));

        expect(onPatch).not.toHaveBeenCalled();
        expect(screen.getByTestId('routineEndDate')).toHaveProperty('disabled', true);
    });
});
