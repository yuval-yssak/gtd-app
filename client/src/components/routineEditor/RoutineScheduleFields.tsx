import { useMemo } from 'react';
import { Checkbox, Chip, Select, Switch, Text, TextField, ToggleGroup, type ToggleOption } from '../../designSystem';
import type { CalendarOption } from '../../hooks/useCalendarOptions';
import { rankByUsage, type UsageIndex } from '../../lib/entityUsage';
import { sortByName } from '../../lib/sortByName';
import type { EnergyLevel, StoredPerson, StoredWorkContext } from '../../types/MyDB';
import { calendarSelectOptions } from '../clarify/CalendarFields';
import { FieldSection } from '../clarify/FieldSection';
import { CollapsibleChipGroup } from '../pickers/CollapsibleChipGroup';
import { DateField } from '../pickers/DateField';
import { TimeField } from '../pickers/TimeField';
import { FrequencyPicker } from '../routines/FrequencyPicker';
import styles from './RoutineEditorBody.module.css';
import type { EndsMode, FormState } from './routineFormState';

export interface RoutineScheduleFieldsProps {
    form: FormState;
    onPatch: (patch: Partial<FormState>) => void;
    calendarOptions: CalendarOption[];
    /** Picker option pools — callers scope these to the owning account before passing them in. */
    workContexts: StoredWorkContext[];
    people: StoredPerson[];
    /** Ranks the chip clouds most-used-first and drives their collapse (see CollapsibleChipGroup). */
    usage: UsageIndex;
    /** Remount key for FrequencyPicker — it seeds internal state from `value` once, so hosts bump
     *  this when they replace the rrule out-of-band (live merge, adopt-theirs). */
    frequencyKey: string;
    /** An ended calendar routine locks its schedule (title/notes stay editable in the host):
     *  `exceptEnds` keeps Ends open — moving the end out continues the same series — and `all`
     *  locks it too, for the capped half of a split whose continuation already runs. */
    scheduleLock?: ScheduleLock;
    /** The day an existing routine's schedule falls back to when it has no start date (its creation day). */
    fallbackAnchorDate?: string | undefined;
}

export type ScheduleLock = 'none' | 'exceptEnds' | 'all';

const ROUTINE_TYPE_OPTIONS: ToggleOption<FormState['routineType']>[] = [
    { value: 'nextAction', label: 'Next Action', 'data-testid': 'routineTypeNextAction' },
    { value: 'calendar', label: 'Calendar', 'data-testid': 'routineTypeCalendar' },
];

const ENDS_OPTIONS: ToggleOption<EndsMode>[] = [
    { value: 'never', label: 'Never', 'data-testid': 'routineEndsNever' },
    { value: 'onDate', label: 'On date', 'data-testid': 'routineEndsOnDate' },
    { value: 'afterN', label: 'After N', 'data-testid': 'routineEndsAfterN' },
];

const ENERGY_OPTIONS: ToggleOption<EnergyLevel>[] = [
    { value: 'low', label: 'Low', 'data-testid': 'routineEnergyLow' },
    { value: 'medium', label: 'Medium', 'data-testid': 'routineEnergyMedium' },
    { value: 'high', label: 'High', 'data-testid': 'routineEnergyHigh' },
];

/**
 * The routine form minus title/notes: type, frequency, start date, ends, and the per-type
 * template/calendar sections. Shared between RoutineEditorBody (which adds title/notes, autosave,
 * account picker, and the save dispatch) and the item editor's clarify-to-routine destination
 * (which reuses the item's own title/notes fields).
 */
export function RoutineScheduleFields({
    form,
    onPatch,
    calendarOptions,
    workContexts,
    people,
    usage,
    frequencyKey,
    scheduleLock = 'none',
    fallbackAnchorDate,
}: RoutineScheduleFieldsProps) {
    const isScheduleLocked = scheduleLock !== 'none';
    function toggleWorkContext(id: string) {
        const ids = form.workContextIds.includes(id) ? form.workContextIds.filter((x) => x !== id) : [...form.workContextIds, id];
        onPatch({ workContextIds: ids });
    }

    function togglePerson(id: string) {
        const ids = form.peopleIds.includes(id) ? form.peopleIds.filter((x) => x !== id) : [...form.peopleIds, id];
        onPatch({ peopleIds: ids });
    }

    return (
        <>
            <FieldSection label="Type">
                <ToggleGroup
                    size="sm"
                    value={form.routineType}
                    disabled={isScheduleLocked}
                    onValueChange={(routineType) => onPatch({ routineType })}
                    options={ROUTINE_TYPE_OPTIONS}
                    data-testid="routineTypeToggle"
                />
            </FieldSection>

            <FieldSection label="Frequency">
                {/* key resets FrequencyPicker internal state when the host swaps the rrule seed */}
                <FrequencyPicker
                    key={frequencyKey}
                    value={form.rrule}
                    startDate={form.startDate || fallbackAnchorDate}
                    recurrenceAnchor={form.recurrenceAnchor}
                    onChange={(rrule, recurrenceAnchor) => onPatch({ rrule, recurrenceAnchor })}
                    disabled={isScheduleLocked}
                />
            </FieldSection>

            <DateField
                label="Start date"
                value={form.startDate}
                onChange={(startDate) => onPatch({ startDate })}
                helperText="Optional — anchors the schedule. Leave empty to start today."
                inputTestId="routineStartDate"
                disabled={isScheduleLocked}
            />

            <EndsFields form={form} onPatch={onPatch} disabled={scheduleLock === 'all'} />

            {form.routineType === 'calendar' ? (
                <CalendarSettingsFields form={form} onPatch={onPatch} calendarOptions={calendarOptions} disabled={isScheduleLocked} />
            ) : (
                <TemplateFields
                    form={form}
                    workContexts={workContexts}
                    people={people}
                    usage={usage}
                    onPatch={onPatch}
                    onToggleWorkContext={toggleWorkContext}
                    onTogglePerson={togglePerson}
                />
            )}
        </>
    );
}

// ── Calendar-specific fields ───────────────────────────────────────────────────

function CalendarSettingsFields({
    form,
    onPatch,
    calendarOptions,
    disabled,
}: {
    form: FormState;
    onPatch: (patch: Partial<FormState>) => void;
    calendarOptions: CalendarOption[];
    disabled?: boolean;
}) {
    const showPicker = calendarOptions.length > 1;

    return (
        // A locked (ended) routine passes `disabled` to every control: the Switch and Select render
        // spans that a native <fieldset disabled> would not reach. Each draws its own disabled look.
        <div className={styles.typeSection}>
            <Text variant="caption" tone="secondary" weight="semibold">
                Calendar event settings
            </Text>
            {/* All-day toggle hides the time + duration inputs below (they're meaningless for
                all-day events). Saving with allDay=true emits `{ allDay: true }` as the template. */}
            <Switch
                label="All day"
                checked={form.allDay}
                onCheckedChange={(allDay) => onPatch({ allDay })}
                disabled={disabled}
                data-testid="routineAllDayToggle"
            />
            {!form.allDay && (
                <div className={styles.timeRow}>
                    <TimeField
                        label="Start time"
                        value={form.timeOfDay}
                        onChange={(timeOfDay) => onPatch({ timeOfDay })}
                        required
                        disabled={disabled}
                        inputTestId="routineStartTime"
                    />
                    <TextField
                        label="Duration (min)"
                        type="number"
                        value={form.duration}
                        onChange={(e) => onPatch({ duration: e.target.value })}
                        size="sm"
                        className={styles.narrowInput}
                        disabled={disabled}
                        inputProps={{ min: 1, 'data-testid': 'routineDurationInput' }}
                    />
                </div>
            )}
            {/* Only show picker when user has 2+ calendars — with 0-1 there's nothing to choose. */}
            {showPicker && (
                <CalendarPicker
                    calendarOptions={calendarOptions}
                    value={form.calendarSyncConfigId}
                    onChange={(v) => onPatch({ calendarSyncConfigId: v })}
                    disabled={disabled}
                />
            )}
        </div>
    );
}

interface CalendarPickerProps {
    calendarOptions: CalendarOption[];
    value: string;
    onChange: (v: string) => void;
    disabled: boolean | undefined;
}

function CalendarPicker({ calendarOptions, value, onChange, disabled }: CalendarPickerProps) {
    return (
        <Select
            label="Calendar"
            size="sm"
            value={value}
            onValueChange={onChange}
            options={calendarSelectOptions(calendarOptions)}
            disabled={disabled}
            data-testid="routineCalendarSelect"
        />
    );
}

// ── Ends section ──────────────────────────────────────────────────────────────

function EndsFields({ form, onPatch, disabled }: { form: FormState; onPatch: (patch: Partial<FormState>) => void; disabled: boolean }) {
    return (
        <FieldSection label="Ends" disabled={disabled}>
            <ToggleGroup
                size="sm"
                value={form.endsMode}
                disabled={disabled}
                onValueChange={(endsMode) => onPatch({ endsMode })}
                options={ENDS_OPTIONS}
                data-testid="routineEndsToggle"
            />
            {form.endsMode === 'onDate' && (
                <DateField
                    label="End date"
                    value={form.endsDate}
                    onChange={(endsDate) => onPatch({ endsDate })}
                    disabled={disabled}
                    className={styles.endDate}
                    inputTestId="routineEndDate"
                />
            )}
            {form.endsMode === 'afterN' && (
                <div className={styles.ticklerRow}>
                    <Text as="span" variant="bodySm">
                        After
                    </Text>
                    <TextField
                        type="number"
                        size="sm"
                        className={styles.narrowInput}
                        value={form.endsCount}
                        onChange={(e) => onPatch({ endsCount: e.target.value })}
                        disabled={disabled}
                        inputProps={{ min: 1, 'aria-label': 'Number of occurrences', 'data-testid': 'routineEndsCountInput' }}
                    />
                    <Text as="span" variant="bodySm">
                        occurrences
                    </Text>
                </div>
            )}
        </FieldSection>
    );
}

// ── Next-action template fields ────────────────────────────────────────────────

interface TemplateFieldsProps {
    form: FormState;
    workContexts: StoredWorkContext[];
    people: StoredPerson[];
    /** Ranks the chip clouds most-used-first and drives their collapse (see CollapsibleChipGroup). */
    usage: UsageIndex;
    onPatch: (patch: Partial<FormState>) => void;
    onToggleWorkContext: (id: string) => void;
    onTogglePerson: (id: string) => void;
}

function TemplateFields({ form, workContexts, people, usage, onPatch, onToggleWorkContext, onTogglePerson }: TemplateFieldsProps) {
    // Memoized like NextActionFields — without these every keystroke in the surrounding form
    // re-sorts both chip clouds.
    const rankedContexts = useMemo(() => rankByUsage(workContexts, usage.contexts), [workContexts, usage.contexts]);
    const alphabeticalContexts = useMemo(() => sortByName(workContexts), [workContexts]);
    const rankedPeople = useMemo(() => rankByUsage(people, usage.people), [people, usage.people]);
    const alphabeticalPeople = useMemo(() => sortByName(people), [people]);
    const selectedContextIds = useMemo(() => new Set(form.workContextIds), [form.workContextIds]);
    const selectedPeopleIds = useMemo(() => new Set(form.peopleIds), [form.peopleIds]);
    return (
        <div className={styles.typeSection}>
            <Text variant="caption" tone="secondary" weight="semibold">
                Template fields (copied onto each generated item)
            </Text>
            {workContexts.length > 0 && (
                <FieldSection label="Work contexts">
                    <CollapsibleChipGroup
                        ranked={rankedContexts}
                        alphabetical={alphabeticalContexts}
                        selectedIds={selectedContextIds}
                        keyOf={(ctx) => ctx._id}
                        testId="routineTemplateWorkContextChip"
                        className={styles.chipGroup}
                        renderChip={(ctx) => (
                            <Chip
                                label={ctx.name}
                                data-testid="routineTemplateWorkContextChip"
                                selected={form.workContextIds.includes(ctx._id)}
                                onClick={() => onToggleWorkContext(ctx._id)}
                            />
                        )}
                    />
                </FieldSection>
            )}
            {people.length > 0 && (
                <FieldSection label="People">
                    <CollapsibleChipGroup
                        ranked={rankedPeople}
                        alphabetical={alphabeticalPeople}
                        selectedIds={selectedPeopleIds}
                        keyOf={(p) => p._id}
                        testId="routineTemplatePersonChip"
                        className={styles.chipGroup}
                        renderChip={(p) => (
                            <Chip
                                label={p.name}
                                data-testid="routineTemplatePersonChip"
                                selected={form.peopleIds.includes(p._id)}
                                onClick={() => onTogglePerson(p._id)}
                            />
                        )}
                    />
                </FieldSection>
            )}
            <FieldSection label="Energy">
                <ToggleGroup
                    allowDeselect
                    size="sm"
                    value={form.energy}
                    onValueChange={(energy) => onPatch({ energy })}
                    options={ENERGY_OPTIONS}
                    data-testid="routineEnergyToggle"
                />
            </FieldSection>
            <TextField
                label="Time estimate (min)"
                value={form.time}
                onChange={(e) => onPatch({ time: e.target.value })}
                type="number"
                size="sm"
                className={styles.narrowInput}
                inputProps={{ min: 1, 'data-testid': 'routineTimeEstimateInput' }}
            />
            <Checkbox checked={form.urgent} onCheckedChange={(urgent) => onPatch({ urgent })} label="Urgent" data-testid="routineUrgentCheckbox" />
        </div>
    );
}
