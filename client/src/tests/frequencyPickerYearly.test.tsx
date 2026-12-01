// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { FrequencyPicker } from '../components/routines/FrequencyPicker';

dayjs.extend(utc);

type OnChange = Mock<(rrule: string, recurrenceAnchor: 'floating' | 'fixed') => void>;

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(dayjs.utc('2026-12-01T10:00:00Z').toDate());
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

function newOnChange(): OnChange {
    return vi.fn();
}

function lastEmittedRrule(onChange: OnChange): string {
    const last = onChange.mock.calls.at(-1);
    if (!last) throw new Error('expected an onChange call');
    return last[0];
}

function dayField() {
    return screen.getByRole('spinbutton', { name: 'Day of the month' });
}

function monthShown() {
    return screen.getByRole('combobox', { name: 'Month' }).textContent;
}

describe('FrequencyPicker — yearly month and day', () => {
    it('shows the month and day of a yearly date rule, and the right next date', () => {
        render(<FrequencyPicker value="FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=27" startDate="2027-11-27" onChange={newOnChange()} />);

        expect(monthShown()).toContain('November');
        expect(dayField()).toHaveProperty('value', '27');
        expect(screen.getByTestId('frequencyNextDue').textContent).toContain('Nov 27, 2027');
    });

    it('changing the day emits the new date rule', () => {
        const onChange = newOnChange();
        render(<FrequencyPicker value="FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=27" onChange={onChange} />);

        fireEvent.change(dayField(), { target: { value: '3' } });

        expect(lastEmittedRrule(onChange)).toBe('FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=3');
    });

    it('clamps the day to the chosen month (no 30 February)', () => {
        const onChange = newOnChange();
        render(<FrequencyPicker value="FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=1" onChange={onChange} />);

        fireEvent.change(dayField(), { target: { value: '30' } });

        expect(lastEmittedRrule(onChange)).toBe('FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29');
    });

    it('switching to yearly leaves the rule bare and shows the start date’s month and day', () => {
        const onChange = newOnChange();
        render(<FrequencyPicker value="FREQ=DAILY" startDate="2027-03-14" onChange={onChange} />);

        fireEvent.click(screen.getByRole('radio', { name: 'Every year' }));

        expect(lastEmittedRrule(onChange)).toBe('FREQ=YEARLY');
        expect(monthShown()).toContain('March');
        expect(dayField()).toHaveProperty('value', '14');
    });

    it('a bare yearly rule follows a start date set afterwards', () => {
        const onChange = newOnChange();
        const { rerender } = render(<FrequencyPicker value="FREQ=YEARLY" onChange={onChange} />);
        expect(monthShown()).toContain('December');

        rerender(<FrequencyPicker value="FREQ=YEARLY" startDate="2027-03-14" onChange={onChange} />);

        expect(monthShown()).toContain('March');
        expect(dayField()).toHaveProperty('value', '14');
        expect(screen.getByTestId('frequencyNextDue').textContent).toContain('Mar 14, 2027');
        expect(onChange).not.toHaveBeenCalled();
    });

    it('a bare yearly rule (repeats on the start date) is left bare until a date is picked', () => {
        const onChange = newOnChange();
        render(<FrequencyPicker value="FREQ=YEARLY" startDate="2016-12-05" onChange={onChange} />);

        expect(onChange).not.toHaveBeenCalled();
        expect(screen.getByTestId('frequencyNextDue').textContent).toContain('Dec 5');
    });

    it('locks the yearly day field with the rest of the picker', () => {
        render(<FrequencyPicker value="FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=27" onChange={newOnChange()} disabled />);

        expect(dayField()).toHaveProperty('disabled', true);
    });
});
