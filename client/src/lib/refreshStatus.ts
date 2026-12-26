/**
 * Whether the app is still bringing itself up to date — what the phone's top bar shows. The screen
 * renders the copy saved on the device at once, so the user needs to know when that copy is being
 * replaced, and when it could not be. Says nothing once the data is current: no timestamp to judge.
 */

import { isAccountFlaggedForReauth, subscribeAccountReauth } from '../contexts/accountReauthEvents';
import { isVerifiedWithNetwork, subscribeToSyncFreshness } from './syncFreshness';

export type RefreshStatus = 'updating' | 'unreachable' | 'current';

export interface RefreshOutcome {
    /** Accounts whose refresh got no answer from the server. */
    unreachableUserIds: string[];
}

type Listener = () => void;

const listeners = new Set<Listener>();
// `hasSettled` false = page just loaded: what is on screen is only what was saved last time.
const initialState = { inFlight: 0, hasSettled: false, unreachableUserIds: [] as string[] };
const state = { ...initialState };

function announceChange(): void {
    for (const listener of listeners) {
        listener();
    }
}

/** Shows `refresh` as in progress until it settles, then what came of it. */
export async function trackRefresh(refresh: Promise<RefreshOutcome>): Promise<void> {
    state.inFlight += 1;
    announceChange();
    try {
        state.unreachableUserIds = (await refresh).unreachableUserIds;
    } finally {
        state.inFlight -= 1;
        state.hasSettled = true;
        announceChange();
    }
}

/**
 * A failed refresh of the account is old news once any later sync reached the server for it — or found
 * that it needs a new sign-in, which has its own notice.
 */
function isSettledSince(userId: string) {
    return isVerifiedWithNetwork(userId) || isAccountFlaggedForReauth(userId);
}

export function refreshStatus(): RefreshStatus {
    if (state.inFlight > 0 || !state.hasSettled) {
        return 'updating';
    }
    return state.unreachableUserIds.every(isSettledSince) ? 'current' : 'unreachable';
}

export function subscribeToRefreshStatus(listener: Listener): () => void {
    listeners.add(listener);
    const unsubscribeFromFreshness = subscribeToSyncFreshness(listener);
    const unsubscribeFromReauth = subscribeAccountReauth(listener);
    return () => {
        listeners.delete(listener);
        unsubscribeFromFreshness();
        unsubscribeFromReauth();
    };
}

export function _resetRefreshStatusForTests(): void {
    listeners.clear();
    Object.assign(state, initialState);
}
