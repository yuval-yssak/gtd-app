import { beforeEach, describe, expect, it } from 'vitest';
import { flagAccountNeedsReauth, resetAccountReauthStore } from '../contexts/accountReauthEvents';
import { _resetRefreshStatusForTests, refreshStatus, trackRefresh } from '../lib/refreshStatus';
import { _resetSyncFreshnessForTests, markVerifiedWithNetwork } from '../lib/syncFreshness';

const REACHED = { unreachableUserIds: [] };

function pendingRefresh() {
    const control: { finish?: (outcome: { unreachableUserIds: string[] }) => void } = {};
    const refresh = new Promise<{ unreachableUserIds: string[] }>((resolve) => {
        control.finish = resolve;
    });
    return { refresh, finish: (outcome: { unreachableUserIds: string[] }) => control.finish?.(outcome) };
}

beforeEach(() => {
    _resetRefreshStatusForTests();
    _resetSyncFreshnessForTests();
    resetAccountReauthStore();
});

describe('refreshStatus', () => {
    // Until something has been checked, what the app shows is only the copy saved last time.
    it('is updating from the start of the page, before any refresh began', () => {
        expect(refreshStatus()).toBe('updating');
    });

    it('is current once the refresh lands', async () => {
        await trackRefresh(Promise.resolve(REACHED));
        expect(refreshStatus()).toBe('current');
    });

    it('stays updating until the last of several overlapping refreshes lands', async () => {
        const first = pendingRefresh();
        const second = pendingRefresh();
        const tracked = [trackRefresh(first.refresh), trackRefresh(second.refresh)];

        first.finish(REACHED);
        await tracked[0];
        expect(refreshStatus()).toBe('updating');

        second.finish(REACHED);
        await tracked[1];
        expect(refreshStatus()).toBe('current');
    });

    it('is unreachable after a failed refresh, until a later sync reaches the server for that account', async () => {
        await trackRefresh(Promise.resolve({ unreachableUserIds: ['user-a'] }));
        expect(refreshStatus()).toBe('unreachable');

        markVerifiedWithNetwork('user-a');
        expect(refreshStatus()).toBe('current');
    });

    // Such an account fails every pull until the user signs in, and has its own notice.
    it('is current when the only account it could not reach turns out to need a new sign-in', async () => {
        await trackRefresh(Promise.resolve({ unreachableUserIds: ['user-a'] }));
        flagAccountNeedsReauth('user-a');
        expect(refreshStatus()).toBe('current');
    });
});
