import { useSyncExternalStore } from 'react';
import { type BriefLength, DEFAULT_BRIEF_LENGTH, parseBriefLength } from './briefLength';

/**
 * The account's default brief display length, cached on this device per account so briefs show at
 * the right length offline and before the server answers. The server copy
 * (`/account/brief-preferences`) is the source of truth; `BriefLengthProvider` refreshes this cache
 * from it. Storage access is wrapped like `briefPreference.ts`: localStorage can throw (private
 * mode, blocked site data) and briefs must still render.
 */
const CACHE_KEY_PREFIX = 'gtd:briefLength:';

export function briefLengthCacheKey(accountId: string): string {
    return `${CACHE_KEY_PREFIX}${accountId}`;
}

/** The raw stored string, or null when absent or unreadable — compared, never interpreted. */
function readRawCache(accountId: string): string | null {
    try {
        return localStorage.getItem(briefLengthCacheKey(accountId));
    } catch {
        return null;
    }
}

export function getCachedBriefLength(accountId: string | undefined): BriefLength {
    if (!accountId) {
        return DEFAULT_BRIEF_LENGTH;
    }
    try {
        return parseBriefLength(localStorage.getItem(briefLengthCacheKey(accountId))) ?? DEFAULT_BRIEF_LENGTH;
    } catch {
        return DEFAULT_BRIEF_LENGTH;
    }
}

// Counts writes in this tab, so a background read can tell a newer write landed while it was in flight.
// Module state by design: it must outlive the components that start and finish a refresh.
let writesInThisTab = 0;

export function setCachedBriefLength(accountId: string, length: BriefLength): void {
    writesInThisTab += 1;
    const key = briefLengthCacheKey(accountId);
    try {
        localStorage.setItem(key, length);
    } catch {
        // Storage unavailable — the in-tab listeners below still see the new value for this session.
    }
    // The native `storage` event only fires in OTHER tabs; dispatch one so this tab's hooks react.
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: length }));
}

/** Sign-out / account evaporation: the cached default is the account's data and leaves with it. */
export function clearCachedBriefLength(accountId: string): void {
    try {
        localStorage.removeItem(briefLengthCacheKey(accountId));
    } catch {
        // Storage unavailable — nothing was persisted to clear.
    }
}

function subscribe(onChange: () => void): () => void {
    const onStorage = (event: StorageEvent) => {
        if (event.key?.startsWith(CACHE_KEY_PREFIX)) {
            onChange();
        }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
}

/** The cached default for `accountId`, re-rendering when any tab changes it. */
export function useCachedBriefLength(accountId: string | undefined): BriefLength {
    return useSyncExternalStore(
        subscribe,
        () => getCachedBriefLength(accountId),
        () => DEFAULT_BRIEF_LENGTH,
    );
}

/**
 * Starts a background read of the account default. `adopt` stores the server's answer unless
 * something else wrote the cache meanwhile — a Settings save racing the reconnect read carries the
 * NEWER value, and the older read must not put the old one back. Two signals, because neither is
 * complete alone: the stored value catches another tab's save (shared storage), and this tab's
 * write count catches a same-tab save when storage is unavailable.
 */
export function beginBriefLengthRefresh(accountId: string) {
    const writesAtStart = writesInThisTab;
    const storedAtStart = readRawCache(accountId);
    return {
        adopt: (length: BriefLength) => {
            if (writesInThisTab === writesAtStart && readRawCache(accountId) === storedAtStart) {
                setCachedBriefLength(accountId, length);
            }
        },
    };
}

/** A length the user picked on one page; it lapses when they navigate elsewhere. */
export interface PageBriefLengthOverride {
    length: BriefLength;
    pathname: string;
}

interface DisplayLengthInput {
    accountDefault: BriefLength;
    override: PageBriefLengthOverride | null;
    pathname: string;
}

/**
 * Whether a page override still applies at `pathname`. Once the user leaves the page the override
 * is dropped for good (the provider clears it), so coming back shows the account default again.
 */
export function overrideStillApplies(override: PageBriefLengthOverride | null, pathname: string): boolean {
    return override?.pathname === pathname;
}

/** The length briefs show at on `pathname`: the page's own pick while the user stays on it, else the account default. */
export function resolveBriefDisplayLength({ accountDefault, override, pathname }: DisplayLengthInput): BriefLength {
    return override && overrideStillApplies(override, pathname) ? override.length : accountDefault;
}
