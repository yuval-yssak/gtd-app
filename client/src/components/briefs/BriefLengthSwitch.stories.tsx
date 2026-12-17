import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import { BriefLengthSwitchView } from './BriefLengthSwitch';

const meta = {
    title: 'Components/BriefLengthSwitch',
    component: BriefLengthSwitchView,
    args: { value: 'standard', onValueChange: fn() },
} satisfies Meta<typeof BriefLengthSwitchView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Standard: Story = {};
export const Short: Story = { args: { value: 'short' } };
export const Detailed: Story = { args: { value: 'detailed' } };
