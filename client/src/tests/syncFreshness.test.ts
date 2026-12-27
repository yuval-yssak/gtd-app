import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    _resetSyncFreshnessForTests,
    entityFreshness,
    forgetNetworkVerification,
    forgetNetworkVerificationFor,
    forgetReplicaMatch,
    hasReplicaMatched,
    isAnyAccountVerified,
    isReplicaVerified,
    isVerifiedWithNetwork,
    markReplicaCheckUnsupported,
    markReplicaMatched,
    markVerifiedWithNetwork,
    notifySyncQueueChanged,
    subscribeToSyncFreshness,
    syncFreshnessVersion,
} from '../lib/syncFreshness';

afterEach(() => {
    vi.unstubAllGlobals();
    _resetSyncFreshnessForTests();
});

describe('network verification', () => {
    it('treats every account as unverified until a pull from the server lands', () => {
        expect(isVerifiedWithNetwork('user-A')).toBe(false);
    });

    it('verifies only the account whose pull landed', () => {
        markVerifiedWithNetwork('user-A');

        expect(isVerifiedWithNetwork('user-A')).toBe(true);
        expect(isVerifiedWithNetwork('user-B')).toBe(false);
    });

    it('ignores a pull that lands after the browser went offline', () => {
        vi.stubGlobal('navigator', { onLine: false });

        markVerifiedWithNetwork('user-A');

        expect(isVerifiedWithNetwork('user-A')).toBe(false);
    });

    it("forgets one account's verification when its pull fails, keeping the others", () => {
        markVerifiedWithNetwork('user-A');
        markVerifiedWithNetwork('user-B');

        forgetNetworkVerificationFor('user-A');

        expect(isVerifiedWithNetwork('user-A')).toBe(false);
        expect(isVerifiedWithNetwork('user-B')).toBe(true);
    });

    it('forgets every verification when the network is lost', () => {
        markVerifiedWithNetwork('user-A');
        markVerifiedWithNetwork('user-B');

        forgetNetworkVerification();

        expect(isVerifiedWithNetwork('user-A')).toBe(false);
        expect(isVerifiedWithNetwork('user-B')).toBe(false);
    });
});

describe('isAnyAccountVerified — the status bar\'s "waiting for server"', () => {
    it('is false until some account has been checked with the server, and again after the network is lost', () => {
        expect(isAnyAccountVerified()).toBe(false);

        markVerifiedWithNetwork('user-A');
        expect(isAnyAccountVerified()).toBe(true);

        forgetNetworkVerification();
        expect(isAnyAccountVerified()).toBe(false);
    });
});

describe('change notifications', () => {
    it.each([
        ['a pull landing', () => markVerifiedWithNetwork('user-A')],
        ['the network being lost', () => forgetNetworkVerification()],
        ['a pull failing', () => forgetNetworkVerificationFor('user-A')],
        ['the sync queue changing', () => notifySyncQueueChanged()],
    ])('notifies subscribers and bumps the version on %s', (_event, change) => {
        const listener = vi.fn();
        subscribeToSyncFreshness(listener);
        const versionBefore = syncFreshnessVersion();

        change();

        expect(listener).toHaveBeenCalledTimes(1);
        expect(syncFreshnessVersion()).toBeGreaterThan(versionBefore);
    });

    it('stops notifying after unsubscribe', () => {
        const listener = vi.fn();
        const unsubscribe = subscribeToSyncFreshness(listener);

        unsubscribe();
        notifySyncQueueChanged();

        expect(listener).not.toHaveBeenCalled();
    });
});

describe('entityFreshness', () => {
    it('is current when the owner is verified and nothing is queued', () => {
        expect(entityFreshness({ isOwnerVerified: true, hasPendingLocalChanges: false })).toBe('current');
    });

    it('is unverified when the owner has not been checked with the server', () => {
        expect(entityFreshness({ isOwnerVerified: false, hasPendingLocalChanges: false })).toBe('unverified');
    });

    it('reports unsynced local changes ahead of verification — they are what the server lacks', () => {
        expect(entityFreshness({ isOwnerVerified: true, hasPendingLocalChanges: true })).toBe('unsynced');
        expect(entityFreshness({ isOwnerVerified: false, hasPendingLocalChanges: true })).toBe('unsynced');
    });
});

// The badge's question. A finished pull says the server was reached; only a matching fingerprint
// says the device holds what the server holds.
describe('replica verification', () => {
    it('a pull that landed is not enough: the fingerprint has not matched yet', () => {
        markVerifiedWithNetwork('user-A');

        expect(isReplicaVerified('user-A')).toBe(false);
    });

    it('a match that is not followed by a landed pull is not enough either (offline, or the pull failed)', () => {
        markVerifiedWithNetwork('user-A');
        markReplicaMatched('user-A');

        forgetNetworkVerificationFor('user-A');

        expect(isReplicaVerified('user-A')).toBe(false);
        expect(hasReplicaMatched('user-A')).toBe(true);
    });

    it('holds once the pull landed and the fingerprint matched, for that account only', () => {
        markVerifiedWithNetwork('user-A');
        markVerifiedWithNetwork('user-B');
        markReplicaMatched('user-A');

        expect(isReplicaVerified('user-A')).toBe(true);
        expect(isReplicaVerified('user-B')).toBe(false);
    });

    it('is lost when a later check finds the account different', () => {
        markVerifiedWithNetwork('user-A');
        markReplicaMatched('user-A');

        forgetReplicaMatch('user-A');

        expect(isReplicaVerified('user-A')).toBe(false);
        expect(isVerifiedWithNetwork('user-A')).toBe(true);
    });

    // A server without the routes: no match is claimed (`hasReplicaMatched` stays false), and the
    // badge means what it meant before the check existed.
    it('falls back to "a pull landed" against a server that has no replica check', () => {
        markVerifiedWithNetwork('user-A');

        markReplicaCheckUnsupported();

        expect(isReplicaVerified('user-A')).toBe(true);
        expect(isReplicaVerified('user-B')).toBe(false);
        expect(hasReplicaMatched('user-A')).toBe(false);
    });

    it('a server that starts answering ends the fallback for accounts that have not matched', () => {
        markVerifiedWithNetwork('user-A');
        markVerifiedWithNetwork('user-B');
        markReplicaCheckUnsupported();

        markReplicaMatched('user-A');

        expect(isReplicaVerified('user-B')).toBe(false);
    });

    it('announces each change to subscribers', () => {
        const listener = vi.fn();
        subscribeToSyncFreshness(listener);

        markReplicaMatched('user-A');
        forgetReplicaMatch('user-A');
        markReplicaCheckUnsupported();

        expect(listener).toHaveBeenCalledTimes(3);
    });
});
