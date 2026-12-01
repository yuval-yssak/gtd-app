import dayjs from 'dayjs';
import { useState } from 'react';
import { Chip, RadioGroup, type RadioOption, Select, type SelectOption, Text, TextField, ToggleGroup } from '../../designSystem';
import { formatDisplayDate } from '../../lib/displayDate';
import { deriveRecurrenceAnchor, firstOccurrenceOnOrAfter } from '../../lib/rruleUtils';
import styles from './FrequencyPicker.module.css';

type FreqMode = 'daily' | 'weekly' | 'monthly' | 'yearly';
type RecurrenceAnchor = 'floating' | 'fixed';

interface FreqState {
    mode: FreqMode;
    intervalDays: number;
    selectedDays: string[]; // RFC 5545 BYDAY values: 'MO','TU','WE','TH','FR','SA','SU'
    intervalWeeks: number;
    dayOfMonth: number;
    intervalMonths: number;
    recurrenceAnchor: RecurrenceAnchor;
    // Yearly date (1-based). Both null = a bare FREQ=YEARLY, which repeats on the routine's start date.
    yearMonth: number | null;
    yearDay: number | null;
    intervalYears: number;
}

const DAYS = [
    { key: 'MO', label: 'Mon' },
    { key: 'TU', label: 'Tue' },
    { key: 'WE', label: 'Wed' },
    { key: 'TH', label: 'Thu' },
    { key: 'FR', label: 'Fri' },
    { key: 'SA', label: 'Sat' },
    { key: 'SU', label: 'Sun' },
] as const;

const MODE_LABELS: Record<FreqMode, string> = {
    daily: 'Every X days',
    weekly: 'Specific days of the week',
    monthly: 'Day of month',
    yearly: 'Every year',
};

// Pure helper (exported for unit tests). Toggles `key` in `selectedDays` but keeps at least
// one day selected, so the computed rrule always has a BYDAY clause.
export function computeToggledDays(selectedDays: readonly string[], key: string) {
    const toggled = selectedDays.includes(key) ? selectedDays.filter((d) => d !== key) : [...selectedDays, key];
    return toggled.length > 0 ? toggled : [key];
}

// Simple string-based rrule parser — avoids dealing with rrule.js's complex byweekday union types.
// `recurrenceAnchor` is the routine's stored value (falls back to deriving from the rrule shape
// when undefined — see StoredRoutine.recurrenceAnchor). When floating, dayOfMonth/selectedDays are
// NOT parsed from the rrule — there's nothing to pick, so no fabricated default is produced.
// Exported for unit tests.
export function parseToFreqState(rruleStr: string, recurrenceAnchor?: RecurrenceAnchor): FreqState {
    const defaults: FreqState = {
        mode: 'daily',
        intervalDays: 1,
        selectedDays: ['MO'],
        intervalWeeks: 1,
        dayOfMonth: 1,
        intervalMonths: 1,
        recurrenceAnchor: 'floating',
        yearMonth: null,
        yearDay: null,
        intervalYears: 1,
    };
    if (!rruleStr) return defaults;
    const parts = rruleStr.toUpperCase().split(';');
    const get = (key: string) => parts.find((p) => p.startsWith(`${key}=`))?.split('=')[1];
    const interval = parseInt(get('INTERVAL') ?? '1', 10);
    const freq = get('FREQ');
    const anchor = recurrenceAnchor ?? deriveRecurrenceAnchor(rruleStr);
    if (freq === 'YEARLY') {
        return { ...defaults, mode: 'yearly', recurrenceAnchor: anchor, intervalYears: interval, ...parseYearlyDate(get('BYMONTH'), get('BYMONTHDAY')) };
    }
    if (freq === 'MONTHLY') {
        return {
            ...defaults,
            mode: 'monthly',
            intervalMonths: interval,
            recurrenceAnchor: anchor,
            ...(anchor === 'fixed' ? { dayOfMonth: parseInt(get('BYMONTHDAY') ?? '1', 10) } : {}),
        };
    }
    if (freq === 'WEEKLY') {
        return {
            ...defaults,
            mode: 'weekly',
            intervalWeeks: interval,
            recurrenceAnchor: anchor,
            ...(anchor === 'fixed' ? { selectedDays: (get('BYDAY') ?? 'MO').split(',').filter(Boolean) } : {}),
        };
    }
    return { ...defaults, mode: 'daily', intervalDays: interval };
}

/** Month + day only as a pair: a rule pinning just one of them is kept bare rather than half-shown. */
function parseYearlyDate(month: string | undefined, day: string | undefined): Pick<FreqState, 'yearMonth' | 'yearDay'> {
    if (month === undefined || day === undefined) {
        return { yearMonth: null, yearDay: null };
    }
    return { yearMonth: parseInt(month, 10), yearDay: parseInt(day, 10) };
}

function buildYearlyRrule(state: FreqState): string {
    const date = state.yearMonth !== null && state.yearDay !== null ? `;BYMONTH=${state.yearMonth};BYMONTHDAY=${state.yearDay}` : '';
    const intervalSuffix = state.intervalYears > 1 ? `;INTERVAL=${state.intervalYears}` : '';
    return `FREQ=YEARLY${date}${intervalSuffix}`;
}

// Exported for unit tests.
export function buildRrule(state: FreqState): string {
    switch (state.mode) {
        case 'yearly':
            return buildYearlyRrule(state);
        case 'monthly': {
            const intervalSuffix = state.intervalMonths > 1 ? `;INTERVAL=${state.intervalMonths}` : '';
            if (state.recurrenceAnchor === 'floating') {
                return `FREQ=MONTHLY${intervalSuffix}`;
            }
            return `FREQ=MONTHLY;BYMONTHDAY=${state.dayOfMonth}${intervalSuffix}`;
        }
        case 'weekly': {
            const intervalSuffix = state.intervalWeeks > 1 ? `;INTERVAL=${state.intervalWeeks}` : '';
            if (state.recurrenceAnchor === 'floating') {
                return `FREQ=WEEKLY${intervalSuffix}`;
            }
            const byday = state.selectedDays.length > 0 ? state.selectedDays.join(',') : 'MO';
            return `FREQ=WEEKLY;BYDAY=${byday}${intervalSuffix}`;
        }
        case 'daily': {
            const intervalSuffix = state.intervalDays > 1 ? `;INTERVAL=${state.intervalDays}` : '';
            return `FREQ=DAILY${intervalSuffix}`;
        }
    }
}

/**
 * The date the "Next due" line shows: the first occurrence on or after today, never before the
 * start date, with the rule anchored on the start date (a bare yearly rule repeats on it).
 * Exported for unit tests.
 */
export function nextDueDate(rrule: string, startDate: string | undefined, today: string, recurrenceAnchor: RecurrenceAnchor = 'fixed'): string | null {
    const from = startDate && startDate > today ? startDate : today;
    // A floating routine is due relative to completion, so its rule runs from the first possible day.
    const dtstart = recurrenceAnchor === 'floating' ? from : (startDate ?? today);
    return firstOccurrenceOnOrAfter(rrule, dtstart, from);
}

function NextDuePreview({ rrule, startDate, recurrenceAnchor }: { rrule: string; startDate: string | undefined; recurrenceAnchor: RecurrenceAnchor }) {
    const next = nextDueDate(rrule, startDate, dayjs().format('YYYY-MM-DD'), recurrenceAnchor);
    if (!next) {
        return null;
    }
    return (
        <Text variant="caption" tone="secondary" className={styles.preview} data-testid="frequencyNextDue">
            Next due: {formatDisplayDate(dayjs(next), 'ddd, MMM D')}
        </Text>
    );
}

interface Props {
    value: string; // rrule string
    /** The date the schedule is anchored on (YYYY-MM-DD): the start date, else the routine's creation day.
     *  Anchors the preview; a yearly rule without its own date repeats on it. */
    startDate?: string | undefined;
    recurrenceAnchor?: RecurrenceAnchor; // the routine's stored value — falls back to deriving from `value` when unset
    onChange: (rrule: string, recurrenceAnchor: RecurrenceAnchor) => void;
    disabled?: boolean;
}

const FREQ_MODES = ['daily', 'weekly', 'monthly', 'yearly'] as const satisfies readonly FreqMode[];
const MODE_OPTIONS: RadioOption<FreqMode>[] = FREQ_MODES.map((mode) => ({ value: mode, label: MODE_LABELS[mode], 'data-testid': `${mode}FrequencyOption` }));

export function FrequencyPicker({ value, startDate, recurrenceAnchor, onChange, disabled }: Props) {
    const [state, setState] = useState<FreqState>(() => parseToFreqState(value, recurrenceAnchor));

    // Functional updater: rapid successive clicks (toggle Mon, then Tue before React flushes)
    // used to read a stale `state` closure and lose the first toggle. Reading from `prev` ensures
    // each click composes on top of the latest state.
    function update(patch: Partial<FreqState> | ((prev: FreqState) => Partial<FreqState>)) {
        setState((prev) => {
            const resolved = typeof patch === 'function' ? patch(prev) : patch;
            const next = { ...prev, ...resolved };
            onChange(buildRrule(next), next.recurrenceAnchor);
            return next;
        });
    }

    function toggleDay(key: string) {
        update((prev) => ({ selectedDays: computeToggledDays(prev.selectedDays, key) }));
    }

    const currentRrule = buildRrule(state);

    return (
        <fieldset disabled={disabled} className={styles.root}>
            {/* `disabled` passed explicitly, not left to the fieldset: the DS radios and toggles are
                spans, which a native <fieldset disabled> does not reach. */}
            {/* Unnamed on purpose: the host's "Frequency" legend names the group; a second name would read twice. */}
            <RadioGroup
                value={state.mode}
                onValueChange={(mode) => update({ mode })}
                options={MODE_OPTIONS}
                disabled={disabled}
                data-testid="frequencyModeRadio"
            />
            {/* After the group, not inside it: the day chips and the anchor toggle would otherwise sit
                in the radio group's arrow-key roving focus. */}
            <SubFields mode={state.mode} state={state} startDate={startDate} onUpdate={update} onToggleDay={toggleDay} disabled={disabled ?? false} />
            {/* Yearly has no floating form: a bare yearly rule repeats on its anchor date. */}
            <NextDuePreview rrule={currentRrule} startDate={startDate} recurrenceAnchor={state.mode === 'yearly' ? 'fixed' : state.recurrenceAnchor} />
        </fieldset>
    );
}

interface SubFieldsProps {
    mode: FreqMode;
    state: FreqState;
    startDate: string | undefined;
    onUpdate: (patch: Partial<FreqState>) => void;
    onToggleDay: (key: string) => void;
    disabled: boolean;
}

const RECURRENCE_ANCHOR_CAPTIONS: Record<'monthly' | 'weekly', Record<RecurrenceAnchor, string>> = {
    monthly: {
        floating: 'Next due date = the day you complete it, one month later.',
        fixed: 'Next due date is always the chosen day of the month.',
    },
    weekly: {
        floating: 'Next due date = the day you complete it, one week later.',
        fixed: 'Next due date is always the chosen weekday(s).',
    },
};

const RECURRENCE_ANCHOR_OPTIONS = [
    { value: 'floating', label: 'Floating', 'data-testid': 'recurrenceAnchorFloating' },
    { value: 'fixed', label: 'Fixed day', 'data-testid': 'recurrenceAnchorFixed' },
] as const;

interface RecurrenceAnchorToggleProps {
    mode: 'monthly' | 'weekly';
    state: FreqState;
    onUpdate: (patch: Partial<FreqState>) => void;
    disabled: boolean;
}

function RecurrenceAnchorToggle({ mode, state, onUpdate, disabled }: RecurrenceAnchorToggleProps) {
    return (
        <div className={styles.anchorToggle}>
            <ToggleGroup
                aria-label="Recurrence anchor"
                size="sm"
                disabled={disabled}
                value={state.recurrenceAnchor}
                onValueChange={(next) => onUpdate({ recurrenceAnchor: next })}
                options={RECURRENCE_ANCHOR_OPTIONS}
                data-testid="recurrenceAnchorToggle"
            />
            <Text variant="caption" tone="secondary" className={styles.preview}>
                {RECURRENCE_ANCHOR_CAPTIONS[mode][state.recurrenceAnchor]}
            </Text>
        </div>
    );
}

interface IntervalFieldProps {
    /** The words read on either side of the number: "Every [n] days". */
    before: string;
    after: string;
    /** The number field's accessible name — the words around it are not associated with it. */
    label: string;
    value: number;
    min: number;
    max?: number | undefined;
    onValueChange: (value: number) => void;
    disabled: boolean;
}

/** "Every [n] days": a narrow number field read in line with the words around it. */
function IntervalField({ before, after, label, value, min, max, onValueChange, disabled }: IntervalFieldProps) {
    const clamp = (raw: number) => Math.min(max ?? Number.POSITIVE_INFINITY, Math.max(min, raw || min));
    return (
        <div className={styles.inlineRow}>
            <Text as="span" variant="bodySm">
                {before}
            </Text>
            <TextField
                type="number"
                size="sm"
                className={styles.narrowInput}
                disabled={disabled}
                value={value}
                onChange={(e) => onValueChange(clamp(parseInt(e.target.value, 10)))}
                inputProps={{ min, ...(max !== undefined ? { max } : {}), 'aria-label': label, 'data-testid': 'frequencyIntervalInput' }}
            />
            <Text as="span" variant="bodySm">
                {after}
            </Text>
        </div>
    );
}

function SubFields({ mode, state, startDate, onUpdate, onToggleDay, disabled }: SubFieldsProps) {
    if (mode === 'yearly') {
        return (
            <div className={styles.subFields}>
                <YearlyDateFields state={state} startDate={startDate} onUpdate={onUpdate} disabled={disabled} />
            </div>
        );
    }

    return (
        <div className={styles.subFields}>
            {mode === 'daily' && (
                <IntervalField
                    disabled={disabled}
                    before="Every"
                    after="days"
                    label="Interval in days"
                    value={state.intervalDays}
                    min={1}
                    onValueChange={(intervalDays) => onUpdate({ intervalDays })}
                />
            )}
            {mode === 'weekly' && (
                <>
                    <RecurrenceAnchorToggle mode="weekly" state={state} onUpdate={onUpdate} disabled={disabled} />
                    {state.recurrenceAnchor === 'fixed' && (
                        <div className={styles.dayChips}>
                            {DAYS.map(({ key, label }) => (
                                <Chip
                                    key={key}
                                    label={label}
                                    selected={state.selectedDays.includes(key)}
                                    onClick={() => onToggleDay(key)}
                                    data-testid="frequencyDayChip"
                                    data-day={key}
                                />
                            ))}
                        </div>
                    )}
                    <IntervalField
                        disabled={disabled}
                        before="Every"
                        after="week(s)"
                        label="Interval in weeks"
                        value={state.intervalWeeks}
                        min={1}
                        onValueChange={(intervalWeeks) => onUpdate({ intervalWeeks })}
                    />
                </>
            )}
            {mode === 'monthly' && (
                <>
                    <RecurrenceAnchorToggle mode="monthly" state={state} onUpdate={onUpdate} disabled={disabled} />
                    {state.recurrenceAnchor === 'fixed' && (
                        <IntervalField
                            disabled={disabled}
                            before="Day"
                            after="of the month"
                            label="Day of the month"
                            value={state.dayOfMonth}
                            min={1}
                            max={31}
                            onValueChange={(dayOfMonth) => onUpdate({ dayOfMonth })}
                        />
                    )}
                    <IntervalField
                        disabled={disabled}
                        before="Every"
                        after="month(s)"
                        label="Interval in months"
                        value={state.intervalMonths}
                        min={1}
                        onValueChange={(intervalMonths) => onUpdate({ intervalMonths })}
                    />
                </>
            )}
        </div>
    );
}

/** The start date's (or today's) month and day — what a yearly rule without its own date repeats on. */
function anchorMonthDay(startDate: string | undefined) {
    const anchor = startDate ? dayjs(startDate) : dayjs();
    return { yearMonth: anchor.month() + 1, yearDay: anchor.date() };
}

/** Days in `month` in a leap year, so 29 February stays pickable for a birthday. */
function maxDayOf(month: number): number {
    return dayjs(`2024-${String(month).padStart(2, '0')}-01`).daysInMonth();
}

const MONTH_OPTIONS: SelectOption<string>[] = Array.from({ length: 12 }, (_, index) => ({
    value: String(index + 1),
    label: dayjs().month(index).format('MMMM'),
}));

interface YearlyDateFieldsProps {
    state: FreqState;
    startDate: string | undefined;
    onUpdate: (patch: Partial<FreqState>) => void;
    disabled: boolean;
}

/**
 * "On [Month] [day]". A bare yearly rule shows its anchor's month and day — live, so it follows a
 * start date set afterwards — and stays bare until one of them is changed; then both are written,
 * so the rule never pins half a date.
 */
function YearlyDateFields({ state, startDate, onUpdate, disabled }: YearlyDateFieldsProps) {
    const anchor = anchorMonthDay(startDate);
    const month = state.yearMonth ?? anchor.yearMonth;
    const day = state.yearDay ?? anchor.yearDay;
    const pinDate = (yearMonth: number, yearDay: number) => onUpdate({ yearMonth, yearDay: Math.min(yearDay, maxDayOf(yearMonth)) });
    return (
        <div className={styles.inlineRow}>
            <Text as="span" variant="bodySm">
                On
            </Text>
            <Select
                aria-label="Month"
                value={String(month)}
                options={MONTH_OPTIONS}
                onValueChange={(next) => pinDate(parseInt(next, 10), day)}
                disabled={disabled}
                data-testid="yearlyMonthSelect"
            />
            <TextField
                type="number"
                size="sm"
                className={styles.narrowInput}
                disabled={disabled}
                value={day}
                onChange={(e) => pinDate(month, Math.max(1, parseInt(e.target.value, 10) || 1))}
                inputProps={{ min: 1, max: maxDayOf(month), 'aria-label': 'Day of the month', 'data-testid': 'yearlyDayInput' }}
            />
        </div>
    );
}
