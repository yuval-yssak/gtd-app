import type { Meta, StoryObj } from '@storybook/react';
import { expect, fn, userEvent, within } from 'storybook/test';
import { BriefLengthSectionView } from './BriefLengthSection';
import { BRIEF_LENGTH_LOAD_ERROR, BRIEF_LENGTH_SAVE_ERROR } from './briefLengthSectionLogic';
import type { BriefLengthPreferenceState } from './useBriefLengthPreference';

/** The preference hook frozen in one state. */
function makeState(overrides: Partial<BriefLengthPreferenceState> = {}): BriefLengthPreferenceState {
    return {
        briefLength: 'standard',
        loadError: null,
        saveError: null,
        isPending: false,
        isOnline: true,
        isRewriting: false,
        retryLoad: fn(),
        choose: fn(),
        ...overrides,
    };
}

const meta = {
    title: 'Settings/BriefLengthSection',
    component: BriefLengthSectionView,
    parameters: { layout: 'padded' },
    tags: ['autodocs'],
    args: { state: makeState() },
} satisfies Meta<typeof BriefLengthSectionView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Loading: Story = { args: { state: makeState({ briefLength: null }) } };

export const LoadingOffline: Story = { args: { state: makeState({ briefLength: null, isOnline: false }) } };

export const LoadFailed: Story = { args: { state: makeState({ briefLength: null, loadError: BRIEF_LENGTH_LOAD_ERROR }) } };

export const Standard: Story = {
    play: async ({ canvasElement, args }) => {
        const canvas = within(canvasElement);
        await userEvent.click(within(await canvas.findByTestId('briefLength-short')).getByRole('radio'));
        await expect(args.state.choose).toHaveBeenCalledWith('short');
    },
};

export const Short: Story = { args: { state: makeState({ briefLength: 'short' }) } };

export const Detailed: Story = { args: { state: makeState({ briefLength: 'detailed' }) } };

/** The preset lives on the server, so the choice is locked without a connection. */
export const Offline: Story = { args: { state: makeState({ isOnline: false }) } };

export const Saving: Story = { args: { state: makeState({ briefLength: 'short', isPending: true }) } };

export const Rewriting: Story = { args: { state: makeState({ briefLength: 'short', isRewriting: true }) } };

export const SaveFailed: Story = { args: { state: makeState({ saveError: BRIEF_LENGTH_SAVE_ERROR }) } };
