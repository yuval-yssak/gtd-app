import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    beginBriefLengthRefresh,
    briefLengthCacheKey,
    clearCachedBriefLength,
    getCachedBriefLength,
    overrideStillApplies,
    resolveBriefDisplayLength,
    setCachedBriefLength,
} from '../lib/briefDisplayLength';
import { installBrowserGlobals, installLocalStorage, store } from './browserStorageStubs';

beforeEach(() => {
    installBrowserGlobals();
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('cached account default', () => {
    it('is standard until the account has a cached value', () => {
        expect(getCachedBriefLength('acct-1')).toBe('standard');
        expect(getCachedBriefLength(undefined)).toBe('standard');
    });

    it('keeps one value per account', () => {
        setCachedBriefLength('acct-1', 'short');
        setCachedBriefLength('acct-2', 'detailed');
        expect(getCachedBriefLength('acct-1')).toBe('short');
        expect(getCachedBriefLength('acct-2')).toBe('detailed');
        expect(store.get(briefLengthCacheKey('acct-1'))).toBe('short');
    });

    it('notifies this tab’s listeners, since the native storage event only reaches other tabs', () => {
        setCachedBriefLength('acct-1', 'short');
        expect(window.dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ key: briefLengthCacheKey('acct-1') }));
    });

    it('ignores a corrupt stored value', () => {
        store.set(briefLengthCacheKey('acct-1'), 'enormous');
        expect(getCachedBriefLength('acct-1')).toBe('standard');
    });

    it('survives storage that throws (private mode, blocked site data)', () => {
        installLocalStorage({
            getItem: () => {
                throw new Error('blocked');
            },
            setItem: () => {
                throw new Error('blocked');
            },
        });
        expect(() => setCachedBriefLength('acct-1', 'short')).not.toThrow();
        expect(getCachedBriefLength('acct-1')).toBe('standard');
    });
});

describe('resolveBriefDisplayLength', () => {
    it('uses the account default when the page has no override', () => {
        expect(resolveBriefDisplayLength({ accountDefault: 'short', override: null, pathname: '/review' })).toBe('short');
    });

    it('uses the override on the page it was set on', () => {
        const override = { length: 'detailed' as const, pathname: '/review' };
        expect(resolveBriefDisplayLength({ accountDefault: 'short', override, pathname: '/review' })).toBe('detailed');
    });

    it('drops the override once the user is on another page', () => {
        const override = { length: 'detailed' as const, pathname: '/review' };
        expect(resolveBriefDisplayLength({ accountDefault: 'short', override, pathname: '/next-actions' })).toBe('short');
    });
});

describe('beginBriefLengthRefresh', () => {
    it('stores what the server answered', () => {
        const refresh = beginBriefLengthRefresh('acct-1');
        refresh.adopt('detailed');
        expect(getCachedBriefLength('acct-1')).toBe('detailed');
    });

    it('drops an answer that started before a newer write (a Settings save racing a reconnect read)', () => {
        const refresh = beginBriefLengthRefresh('acct-1');
        setCachedBriefLength('acct-1', 'short');
        refresh.adopt('standard');
        expect(getCachedBriefLength('acct-1')).toBe('short');
    });
});

describe('beginBriefLengthRefresh across tabs', () => {
    it('drops an answer when another tab saved a newer default while it was in flight', () => {
        setCachedBriefLength('acct-1', 'standard');
        const refresh = beginBriefLengthRefresh('acct-1');
        // Another tab's save reaches this tab only through shared storage, not this tab's writes.
        store.set(briefLengthCacheKey('acct-1'), 'short');
        refresh.adopt('standard');
        expect(getCachedBriefLength('acct-1')).toBe('short');
    });
});

describe('overrideStillApplies', () => {
    const override = { length: 'short' as const, pathname: '/item/x' };

    it('holds while the user stays on the page it was set on', () => {
        expect(overrideStillApplies(override, '/item/x')).toBe(true);
    });

    it('lapses for good once the user moves on, so returning to the page shows the default', () => {
        expect(overrideStillApplies(override, '/next-actions')).toBe(false);
    });

    it('has nothing to keep when there is no override', () => {
        expect(overrideStillApplies(null, '/item/x')).toBe(false);
    });
});

describe('clearCachedBriefLength', () => {
    it('forgets one account’s cached default and leaves the others', () => {
        setCachedBriefLength('acct-1', 'short');
        setCachedBriefLength('acct-2', 'detailed');
        clearCachedBriefLength('acct-1');
        expect(store.has(briefLengthCacheKey('acct-1'))).toBe(false);
        expect(getCachedBriefLength('acct-2')).toBe('detailed');
    });

    it('survives storage that throws', () => {
        installLocalStorage({
            removeItem: () => {
                throw new Error('blocked');
            },
        });
        expect(() => clearCachedBriefLength('acct-1')).not.toThrow();
    });
});
