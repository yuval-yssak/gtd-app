import dayjs from 'dayjs';
import { describe, expect, it } from 'vitest';
import { describeSyncCheck, overallSyncCheck } from '../components/settings/syncCheckSectionLogic';
import type { ReplicaCheckStatus } from '../lib/replicaCheckStatus';

const NOW = dayjs('2026-12-26T10:00:00.000Z');
const AT = '2026-12-26T09:57:00.000Z';

describe('describeSyncCheck', () => {
    it.each<[ReplicaCheckStatus, string, string]>([
        [
            { phase: 'idle' },
            'This device is compared with the server automatically, about once an hour. No check has finished since the app was opened.',
            'secondary',
        ],
        [{ phase: 'checking' }, 'Checking…', 'secondary'],
        [{ phase: 'verified', at: AT }, 'Everything on this device matches the server.', 'success'],
        [{ phase: 'repaired', at: AT, repaired: 1 }, '1 entry on this device differed from the server and was corrected.', 'success'],
        [{ phase: 'repaired', at: AT, repaired: 4 }, '4 entries on this device differed from the server and were corrected.', 'success'],
        [{ phase: 'pending', at: AT }, 'Some entries were still changing during the check. It runs again in a minute.', 'secondary'],
        [{ phase: 'waitingForUnsent', at: AT }, 'This device has changes the server has not received yet. The check runs once they are sent.', 'secondary'],
        [{ phase: 'failed', at: AT }, 'The server could not be reached. Try again when you are online.', 'error'],
        [{ phase: 'failed', at: AT, reason: 'unreachable' }, 'The server could not be reached. Try again when you are online.', 'error'],
        [{ phase: 'failed', at: AT, reason: 'signedOut' }, 'An account on this device is signed out. Sign in again, then check.', 'error'],
        [{ phase: 'failed', at: AT, reason: 'serverError' }, 'The server answered with an error. Try again in a few minutes.', 'error'],
        [{ phase: 'failed', at: AT, reason: 'error' }, 'The check stopped because of an error in the app. Reload the page and try again.', 'error'],
        [{ phase: 'unsupported', at: AT }, 'This server does not support the sync check yet.', 'secondary'],
    ])('%o', (status, text, tone) => {
        expect(describeSyncCheck(status, NOW)).toMatchObject({ text, tone });
    });

    it('never speaks of "rows": that is the database’s word, not the user’s', () => {
        const phases: ReplicaCheckStatus['phase'][] = ['idle', 'checking', 'verified', 'repaired', 'unresolved', 'pending', 'waitingForUnsent', 'failed'];
        for (const phase of phases) {
            expect(describeSyncCheck({ phase, at: AT, repaired: 3 }, NOW).text).not.toMatch(/\brows?\b/i);
        }
    });

    // Apart from the result, so the result's live region is not announced again every minute.
    it('gives the time of the check apart from the result, for the results that have one', () => {
        expect(describeSyncCheck({ phase: 'verified', at: AT }, NOW).checkedAgo).toBe('Checked 3 minutes ago.');
        expect(describeSyncCheck({ phase: 'repaired', at: AT, repaired: 1 }, NOW).checkedAgo).toBe('Checked 3 minutes ago.');
        expect(describeSyncCheck({ phase: 'failed', at: AT }, NOW).checkedAgo).toBeUndefined();
        expect(describeSyncCheck({ phase: 'verified' }, NOW).checkedAgo).toBeUndefined();
    });

    it('says since when changes have been waiting, once that is long enough to be a problem', () => {
        const stuck = describeSyncCheck({ phase: 'waitingForUnsent', at: AT, stuckSince: '2026-12-24T08:00:00.000Z' }, NOW);

        expect(stuck).toMatchObject({
            text: 'Changes on this device have been waiting to be sent since 24 December. It cannot be checked until they are sent. If they stay unsent, contact support.',
            tone: 'error',
        });
    });

    it('says that entries still differ, and that nothing was lost, when the check could not make the device match', () => {
        const unresolved = describeSyncCheck({ phase: 'unresolved', at: AT, repaired: 2 }, NOW);

        expect(unresolved.tone).toBe('error');
        expect(unresolved.text).toBe(
            'Some entries on this device still differ from the server (2 were corrected). Nothing was discarded. Check again, and if it stays this way, contact support.',
        );
        expect(describeSyncCheck({ phase: 'unresolved', at: AT }, NOW).text).toContain('still differ from the server.');
    });
});

describe('overallSyncCheck — several accounts on the device, one line', () => {
    const of = (...phases: ReplicaCheckStatus['phase'][]) => overallSyncCheck(phases.map((phase) => ({ phase, at: AT }))).phase;

    it('is idle with no account', () => {
        expect(overallSyncCheck([])).toEqual({ phase: 'idle' });
    });

    it('shows the account that most needs attention', () => {
        expect(of('verified', 'checking')).toBe('checking');
        expect(of('verified', 'unresolved', 'failed')).toBe('unresolved');
        expect(of('repaired', 'failed')).toBe('failed');
        expect(of('verified', 'waitingForUnsent')).toBe('waitingForUnsent');
        expect(of('verified', 'pending', 'repaired')).toBe('pending');
        expect(of('verified', 'idle')).toBe('idle');
        expect(of('verified', 'verified')).toBe('verified');
    });

    it('adds up the entries corrected across accounts', () => {
        expect(
            overallSyncCheck([
                { phase: 'repaired', at: AT, repaired: 2 },
                { phase: 'repaired', at: AT, repaired: 3 },
                { phase: 'verified', at: AT },
            ]),
        ).toEqual({
            phase: 'repaired',
            at: AT,
            repaired: 5,
        });
    });
});
