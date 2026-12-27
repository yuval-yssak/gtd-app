import type { Meta, StoryObj } from '@storybook/react';
import dayjs from 'dayjs';
import { expect, fn, userEvent, within } from 'storybook/test';
import { SyncCheckSectionView } from './SyncCheckSection';

const threeMinutesAgo = () => dayjs().subtract(3, 'minute').toISOString();

const meta = {
    title: 'Settings/SyncCheckSection',
    component: SyncCheckSectionView,
    parameters: { layout: 'padded' },
    tags: ['autodocs'],
    args: { status: { phase: 'idle' }, onCheckRequested: fn() },
} satisfies Meta<typeof SyncCheckSectionView>;

export default meta;
type Story = StoryObj<typeof meta>;

/** No check has run since the page was opened; the button asks for one. */
export const NotCheckedYet: Story = {
    play: async ({ canvasElement, args }) => {
        const canvas = within(canvasElement);
        await userEvent.click(canvas.getByTestId('checkSyncNowButton'));
        await expect(args.onCheckRequested).toHaveBeenCalledTimes(1);
    },
};

/** A check is running: a second click does nothing, and the keyboard user who started it keeps focus on the button. */
export const Checking: Story = {
    args: { status: { phase: 'checking' } },
    play: async ({ canvasElement, args }) => {
        const button = within(canvasElement).getByTestId('checkSyncNowButton');
        button.focus();
        await userEvent.keyboard('[Enter]');
        await expect(button).toHaveAttribute('aria-disabled', 'true');
        await expect(button).toHaveFocus();
        await expect(args.onCheckRequested).not.toHaveBeenCalled();
    },
};

/** The time of the check sits outside the live region, so it can tick without being announced. */
export const Verified: Story = {
    args: { status: { phase: 'verified', at: threeMinutesAgo() } },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByTestId('syncCheckStatus')).toHaveTextContent('Everything on this device matches the server.');
        await expect(canvas.getByTestId('syncCheckedAgo')).toHaveTextContent('Checked 3 minutes ago.');
    },
};

export const CorrectedOneEntry: Story = { args: { status: { phase: 'repaired', at: threeMinutesAgo(), repaired: 1 } } };

export const CorrectedSeveralEntries: Story = {
    args: { status: { phase: 'repaired', at: threeMinutesAgo(), repaired: 12 } },
    play: async ({ canvasElement }) => {
        await expect(within(canvasElement).getByTestId('syncCheckStatus')).toHaveTextContent(
            '12 entries on this device differed from the server and were corrected.',
        );
    },
};

/** The check could not make the device match (a kept copy could not be written, or a repair keeps being undone). */
export const Unresolved: Story = {
    args: { status: { phase: 'unresolved', at: threeMinutesAgo(), repaired: 2 } },
    play: async ({ canvasElement }) => {
        await expect(within(canvasElement).getByTestId('syncCheckStatus')).toHaveTextContent('Nothing was discarded.');
    },
};

/** Entries were still changing between the check's two looks; it looks again by itself. */
export const StillChanging: Story = { args: { status: { phase: 'pending', at: threeMinutesAgo() } } };

/** Unsent edits are never compared: the check waits until the queue is empty. */
export const WaitingForUnsentChanges: Story = { args: { status: { phase: 'waitingForUnsent', at: threeMinutesAgo() } } };

export const ServerUnreachable: Story = { args: { status: { phase: 'failed', at: threeMinutesAgo(), reason: 'unreachable' } } };

/** The session is dead, or the account is no longer signed in here: the server was reached, and said no. */
export const SignedOut: Story = { args: { status: { phase: 'failed', at: threeMinutesAgo(), reason: 'signedOut' } } };

export const ServerError: Story = { args: { status: { phase: 'failed', at: threeMinutesAgo(), reason: 'serverError' } } };

/** A bug in the check itself; it is logged as an error. */
export const AppError: Story = { args: { status: { phase: 'failed', at: threeMinutesAgo(), reason: 'error' } } };

/** Changes unsent for a day or more: the device cannot be checked, and says since when. */
export const QueueNotDraining: Story = {
    args: { status: { phase: 'waitingForUnsent', at: threeMinutesAgo(), stuckSince: dayjs().subtract(2, 'day').toISOString() } },
    play: async ({ canvasElement }) => {
        await expect(within(canvasElement).getByTestId('syncCheckStatus')).toHaveTextContent('have been waiting to be sent since');
    },
};

/** Entries were corrected earlier: their previous versions can be downloaded for 30 days. */
export const WithReplacedCopies: Story = {
    args: { status: { phase: 'repaired', at: threeMinutesAgo(), repaired: 3 }, replacedCount: 3, onReplacedDownloadRequested: fn() },
    play: async ({ canvasElement, args }) => {
        const canvas = within(canvasElement);
        await expect(canvas.getByTestId('syncCheckReplaced')).toHaveTextContent(
            'The earlier versions of 3 corrected entries are kept on this device for 30 days.',
        );
        await userEvent.click(canvas.getByTestId('downloadReplacedButton'));
        await expect(args.onReplacedDownloadRequested).toHaveBeenCalledTimes(1);
    },
};

export const WithOneReplacedCopy: Story = { args: { status: { phase: 'verified', at: threeMinutesAgo() }, replacedCount: 1 } };

/** A server deployed before the check existed. */
export const UnsupportedByServer: Story = { args: { status: { phase: 'unsupported', at: threeMinutesAgo() } } };
