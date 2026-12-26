import type { Meta, StoryObj } from '@storybook/react';
import { _resetRefreshStatusForTests, trackRefresh } from '../lib/refreshStatus';
import { RefreshStatusLabel } from './RefreshStatusLabel';

const meta = {
    title: 'Components/RefreshStatusLabel',
    component: RefreshStatusLabel,
    parameters: { layout: 'centered' },
    tags: ['autodocs'],
    beforeEach: () => {
        _resetRefreshStatusForTests();
    },
} satisfies Meta<typeof RefreshStatusLabel>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The app just opened: the saved copy is on screen while the server is asked for changes. */
export const Updating: Story = {};

/** The refresh got no answer; the connection supervisor keeps retrying. */
export const Unreachable: Story = {
    beforeEach: () => trackRefresh(Promise.resolve({ unreachableUserIds: ['user-1'] })),
};

/** Up to date: nothing is shown. */
export const Current: Story = {
    beforeEach: () => trackRefresh(Promise.resolve({ unreachableUserIds: [] })),
};

/** No network. Patches `navigator.onLine` for the length of the story. */
export const Offline: Story = {
    beforeEach: () => {
        Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
        return () => {
            Reflect.deleteProperty(navigator, 'onLine');
        };
    },
};
