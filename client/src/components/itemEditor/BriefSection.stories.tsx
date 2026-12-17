import type { Meta, StoryObj } from '@storybook/react';
import { useState } from 'react';
import { fn, userEvent, within } from 'storybook/test';
import { type BriefState, briefSourceHash } from '../../lib/briefSource';
import type { BriefOrigin } from '../../types/MyDB';
import { BriefLengthSwitchView } from '../briefs/BriefLengthSwitch';
import { BriefSection } from './BriefSection';
import { type BriefLabelView, describeBriefLabels } from './briefSectionLogic';
import type { BriefGeneration } from './useBriefGeneration';

/** A generation state machine frozen in one state — the button/confirm/snackbar render from it alone. */
function makeGeneration(overrides: Partial<BriefGeneration> = {}): BriefGeneration {
    return {
        phase: 'idle',
        isOnline: true,
        notice: null,
        dismissNotice: fn(),
        requestGenerate: fn(),
        confirmReplace: fn(),
        keepBrief: fn(),
        ...overrides,
    };
}

const meta = {
    title: 'Components/BriefSection',
    component: BriefSection,
    parameters: { layout: 'padded' },
    tags: ['autodocs'],
    // Required by StoryObj type even when `render` overrides the component entirely.
    args: { value: '', state: 'none', onChange: fn(), onCommit: fn(), generation: makeGeneration() },
} satisfies Meta<typeof BriefSection>;

export default meta;
type Story = StoryObj<typeof meta>;

interface ControlledProps {
    initial: string;
    state: BriefState;
    /** Only read for `state="declined"`, where it picks which caption the muted line shows. */
    origin?: BriefOrigin;
    variant?: 'field' | 'line';
    generation?: BriefGeneration;
    labels?: readonly BriefLabelView[];
}

// Built from the real helper so the stories' tooltip copy cannot drift from the app's.
const STORY_ITEM = { title: 'Renew passport', notes: 'Photos are the blocker.', status: 'nextAction' as const };
const CURRENT_HASH = briefSourceHash(STORY_ITEM.title, STORY_ITEM.notes);
function labelsOf(origin: BriefOrigin, isStale: boolean) {
    return describeBriefLabels(STORY_ITEM, { origin, text: PINNED_TEXT, sourceHash: isStale ? 'outdated' : CURRENT_HASH });
}

function ControlledBriefSection({ initial, state, origin, variant, generation = makeGeneration(), labels }: ControlledProps) {
    const [value, setValue] = useState(initial);
    return (
        <BriefSection
            value={value}
            state={state}
            origin={origin}
            labels={labels}
            onChange={setValue}
            onCommit={fn()}
            generation={generation}
            {...(variant ? { variant } : {})}
        />
    );
}

const PINNED_TEXT = 'Renew the passport before the June trip — form is half filled.';

/** A generated brief written at every length: the page's length switch sits beside the "Brief" label. */
export const WithLengthSwitch: Story = {
    render: () => {
        const texts = { short: 'Renew the passport', standard: PINNED_TEXT, detailed: `${PINNED_TEXT} Photos are the only blocker left.` };
        function Demo() {
            const [length, setLength] = useState<keyof typeof texts>('short');
            return (
                <BriefSection
                    value={texts[length]}
                    state="fresh"
                    onChange={fn()}
                    onCommit={fn()}
                    generation={makeGeneration()}
                    lengthControl={<BriefLengthSwitchView value={length} onValueChange={setLength} />}
                />
            );
        }
        return <Demo />;
    },
};

/** No brief yet — the read view's "written automatically" hint, the pencil, and the sparkle "Generate brief" button. */
export const Empty: Story = {
    render: () => <ControlledBriefSection initial="" state="none" />,
};

/** A brief whose source hash still matches the item's title + notes. The sparkle now reads "Regenerate brief". */
export const Fresh: Story = {
    render: () => <ControlledBriefSection initial={PINNED_TEXT} state="fresh" />,
};

/** A brief the user wrote, still matching the notes — the Pinned chip says the sweep leaves it alone. */
export const Pinned: Story = {
    render: () => <ControlledBriefSection initial={PINNED_TEXT} state="fresh" origin="user" labels={labelsOf('user', false)} />,
};

/** A brief an agent wrote through MCP — the Pinned tooltip names the agent. */
export const AgentPinned: Story = {
    render: () => <ControlledBriefSection initial={PINNED_TEXT} state="fresh" origin="agent" labels={labelsOf('agent', false)} />,
};

/** A model brief whose notes moved on (derived state `none`, text still shown) — the Stale chip shows. */
export const ModelStale: Story = {
    render: () => <ControlledBriefSection initial={PINNED_TEXT} state="none" labels={labelsOf('model', true)} />,
};

/** A user-authored brief whose notes moved on since it was written — both chips show. */
export const PinnedStale: Story = {
    render: () => <ControlledBriefSection initial={PINNED_TEXT} state="pinnedStale" origin="user" labels={labelsOf('user', true)} />,
};

/** Generation in flight: the sparkle becomes a spinner and the button is disabled. */
export const Generating: Story = {
    render: () => <ControlledBriefSection initial="" state="none" generation={makeGeneration({ phase: 'loading' })} />,
};

/** Regenerate over an authored brief: the inline "Replace your brief?" confirm with Replace / Keep. */
export const ReplaceConfirm: Story = {
    render: () => <ControlledBriefSection initial={PINNED_TEXT} state="fresh" generation={makeGeneration({ phase: 'confirm' })} />,
};

/** Offline: the button is disabled and its tooltip says to connect first. */
export const Offline: Story = {
    render: () => <ControlledBriefSection initial="" state="none" generation={makeGeneration({ isOnline: false })} />,
};

/**
 * After a run that wrote nothing because the notes are too short: the snackbar carries the event
 * and the row it wrote renders as `declined`, so both are on screen at once — this story exists
 * to keep that pairing under review.
 */
export const SkippedNotice: Story = {
    render: () => (
        <ControlledBriefSection
            initial=""
            state="declined"
            origin="skipped"
            generation={makeGeneration({ notice: 'Notes are too short for a brief — the title already says it' })}
        />
    ),
};

/** A retry whose model declined again: the caption is unchanged, so the snackbar is the only feedback. */
export const DeclinedNotice: Story = {
    render: () => (
        <ControlledBriefSection
            initial=""
            state="declined"
            origin="model"
            generation={makeGeneration({ notice: 'Nothing in the notes worth condensing — no brief written' })}
        />
    ),
};

/**
 * The model read the notes and judged there was nothing worth condensing. The pencil still opens
 * the field (typing a brief over it replaces the row) and Generate stays live for a retry after a
 * notes edit — only the muted caption says why there is no brief.
 */
export const DeclinedByModel: Story = {
    render: () => <ControlledBriefSection initial="" state="declined" origin="model" />,
};

/** The notes were under the skip threshold, so no model call was made — the title already says it. */
export const DeclinedAsSkipped: Story = {
    render: () => <ControlledBriefSection initial="" state="declined" origin="skipped" />,
};

/**
 * Edit mode, opened by the pencil (the `play` clicks it): the field, its Done button and the
 * visible notice that a written brief is pinned and how to unpin it. On a declined row with text
 * typed, the declined caption is gone — only the live field value decides that.
 */
export const Editing: Story = {
    render: () => <ControlledBriefSection initial="Passport before the June trip" state="declined" origin="model" />,
    play: async ({ canvasElement }) => {
        await userEvent.click(within(canvasElement).getByTestId('briefEditButton'));
    },
};

/** Review presentation: the brief reads as a plain line (no label) with the pencil and sparkle at its end. */
export const ReviewLine: Story = {
    render: () => <ControlledBriefSection initial={PINNED_TEXT} state="fresh" variant="line" />,
};

/** Review presentation with both chips beside the line. */
export const ReviewLinePinnedStale: Story = {
    render: () => <ControlledBriefSection initial={PINNED_TEXT} state="pinnedStale" origin="user" variant="line" labels={labelsOf('user', true)} />,
};

/** Review presentation mid-confirm: the Replace / Keep row sits under the line. */
export const ReviewLineReplaceConfirm: Story = {
    render: () => <ControlledBriefSection initial={PINNED_TEXT} state="fresh" variant="line" generation={makeGeneration({ phase: 'confirm' })} />,
};
