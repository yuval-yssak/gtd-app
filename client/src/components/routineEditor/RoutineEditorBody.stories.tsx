import type { Meta, StoryObj } from '@storybook/react';
import { expect, fn, within } from 'storybook/test';
import { RouterDecorator } from '../../../.storybook/RouterDecorator';
import { editorProvidersDecorator } from '../../test-utils/storybookAppData';
import { mockDb, sampleCalendarRoutine, samplePeople, sampleRoutine, sampleWorkContexts } from '../../test-utils/storybookMocks';
import { RoutineEditorBody } from './RoutineEditorBody';

// The routine editor as /routine/new and /routine/:id host it (the page header and card are the page's).
const meta = {
    title: 'Components/RoutineEditorBody',
    component: RoutineEditorBody,
    parameters: { layout: 'padded' },
    tags: ['autodocs'],
    decorators: [editorProvidersDecorator(), RouterDecorator],
    args: {
        db: mockDb,
        userId: 'user-1',
        workContexts: sampleWorkContexts,
        people: samplePeople,
        onClose: fn(),
        onSaved: fn().mockResolvedValue(undefined),
        onCreated: fn(),
    },
} satisfies Meta<typeof RoutineEditorBody>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Create mode (the /routine/new page) — a blank next-action routine with the title focused. */
export const CreateNextAction: Story = {};

/** Edit an existing next-action routine — the form is pre-populated. */
export const EditExistingNextAction: Story = {
    args: { routine: sampleRoutine },
};

/** Edit an existing calendar routine — time-of-day, duration and the calendar picker. */
export const EditExistingCalendar: Story = {
    args: { routine: sampleCalendarRoutine },
};

/** Create mode with no people or work contexts — the context and people pickers render empty. */
export const NoPeopleOrContexts: Story = {
    args: { workContexts: [], people: [] },
};

/** The routine page's editor on a running routine — "Pause routine" sits apart from Cancel / Save. */
export const EditWithPauseAction: Story = {
    args: { routine: sampleRoutine, hasPauseAction: true },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByTestId('routineEditorPauseButton')).toBeEnabled();
    },
};

/** A paused routine — the "save to resume" notice instead of a Pause button. */
export const PausedRoutine: Story = {
    args: { routine: { ...sampleRoutine, active: false }, hasPauseAction: true },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByText('This routine is paused. Save your changes to resume it.')).toBeVisible();
        await expect(canvas.queryByTestId('routineEditorPauseButton')).toBeNull();
    },
};

const endedBirthday = { ...sampleCalendarRoutine, rrule: 'FREQ=YEARLY;UNTIL=20241028T235959Z', calendarItemTemplate: { allDay: true as const }, active: false };

/** An ended, paused yearly series — the schedule is locked except Ends; Save waits for an end after today. */
export const EndedRoutine: Story = {
    args: { routine: endedBirthday, hasPauseAction: true },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByTestId('routineEndedExtendableNotice')).toBeVisible();
        await expect(canvas.getByRole('radio', { name: 'Every year' })).toHaveAttribute('aria-disabled', 'true');
        await expect(canvas.getByTestId('routineEndsNever')).toBeEnabled();
        await expect(canvas.getByTestId('routineEditorSaveButton')).toBeDisabled();
    },
};

/** The capped first half of a split — its continuation runs on, so even Ends is locked. */
export const EndedSplitHead: Story = {
    args: { routine: endedBirthday, hasPauseAction: true },
    decorators: [
        editorProvidersDecorator({ allRoutines: [endedBirthday, { ...sampleCalendarRoutine, _id: 'split-tail', splitFromRoutineId: endedBirthday._id }] }),
    ],
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(await canvas.findByTestId('routineEndedNotice')).toBeVisible();
        await expect(canvas.getByTestId('routineEndsNever')).toBeDisabled();
    },
};
