import type { Meta, StoryObj } from '@storybook/react';
import { useState } from 'react';
import { expect, fn, within } from 'storybook/test';
import { FrequencyPicker } from './FrequencyPicker';

const meta = {
    title: 'Components/FrequencyPicker',
    component: FrequencyPicker,
    parameters: { layout: 'centered' },
    tags: ['autodocs'],
    // Required by StoryObj type even when `render` overrides the component entirely.
    args: { value: 'FREQ=DAILY;INTERVAL=1', onChange: fn() },
} satisfies Meta<typeof FrequencyPicker>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Wrapper that holds local state so the picker is interactive in the canvas. */
function ControlledFrequencyPicker({ initialRrule, startDate }: { initialRrule: string; startDate?: string }) {
    const [rrule, setRrule] = useState(initialRrule);
    return <FrequencyPicker value={rrule} startDate={startDate} onChange={setRrule} />;
}

/** Every day. */
export const Daily: Story = {
    render: () => <ControlledFrequencyPicker initialRrule="FREQ=DAILY;INTERVAL=1" />,
};

/** Every 3 days. */
export const EveryThreeDays: Story = {
    render: () => <ControlledFrequencyPicker initialRrule="FREQ=DAILY;INTERVAL=3" />,
};

/** Weekly on Monday, Wednesday, and Friday. */
export const WeeklyOnMonWedFri: Story = {
    render: () => <ControlledFrequencyPicker initialRrule="FREQ=WEEKLY;BYDAY=MO,WE,FR" />,
};

/** Bi-weekly on Monday. */
export const BiWeekly: Story = {
    render: () => <ControlledFrequencyPicker initialRrule="FREQ=WEEKLY;INTERVAL=2;BYDAY=MO" />,
};

/** Monthly on the 15th. */
export const MonthlyByDayOfMonth: Story = {
    render: () => <ControlledFrequencyPicker initialRrule="FREQ=MONTHLY;BYMONTHDAY=15" />,
};

/** Yearly with no date of its own: shows (and repeats on) the start date's month and day. */
export const Yearly: Story = {
    render: () => <ControlledFrequencyPicker initialRrule="FREQ=YEARLY" startDate="2016-12-05" />,
};

/** Yearly on a chosen date (a birthday): month + day, and the next due date from the start date. */
export const YearlyOnDate: Story = {
    render: () => <ControlledFrequencyPicker initialRrule="FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=27" startDate="2027-11-27" />,
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByTestId('frequencyNextDue')).toHaveTextContent('Nov 27');
        await expect(canvas.getByTestId('yearlyDayInput')).toHaveValue(27);
    },
};

/** 29 February stays pickable (the day field's max for February is 29; such a rule occurs in leap years). */
export const YearlyLeapDay: Story = {
    render: () => <ControlledFrequencyPicker initialRrule="FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29" />,
};

/** Locked yearly picker (an ended calendar routine): the month and the day are both disabled. */
export const YearlyDisabled: Story = {
    render: () => <FrequencyPicker value="FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=27" onChange={fn()} disabled />,
    play: async ({ canvasElement }) => {
        await expect(within(canvasElement).getByTestId('yearlyDayInput')).toBeDisabled();
    },
};

/** Weekly, floating: the next due date follows completion, so there are no weekday chips. */
export const WeeklyFloating: Story = {
    render: () => <FrequencyPicker value="FREQ=WEEKLY" recurrenceAnchor="floating" onChange={fn()} />,
};

/** Locked (an ended calendar routine): every control is disabled and dimmed. */
export const Disabled: Story = {
    render: () => <FrequencyPicker value="FREQ=WEEKLY;BYDAY=MO,WE,FR" onChange={fn()} disabled />,
};
