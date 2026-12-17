import { useLocation } from '@tanstack/react-router';
import { createContext, type PropsWithChildren, useContext, useEffect, useMemo, useState } from 'react';
import { fetchBriefLength } from '../api/briefPreferencesApi';
import { useOnline } from '../hooks/useOnline';
import {
    beginBriefLengthRefresh,
    overrideStillApplies,
    type PageBriefLengthOverride,
    resolveBriefDisplayLength,
    useCachedBriefLength,
} from '../lib/briefDisplayLength';
import { type BriefLength, DEFAULT_BRIEF_LENGTH } from '../lib/briefLength';
import { useAppData } from './AppDataProvider';

export interface BriefDisplayLength {
    /** The length every brief on the current page shows at. */
    length: BriefLength;
    /** Overrides the account default for the current page only; navigating away lets it lapse. */
    setPageLength: (length: BriefLength) => void;
}

/** Outside the provider (stories, isolated tests) briefs show at the standard length and the switch is inert. */
const BriefLengthContext = createContext<BriefDisplayLength>({ length: DEFAULT_BRIEF_LENGTH, setPageLength: () => {} });

export function useBriefDisplayLength(): BriefDisplayLength {
    return useContext(BriefLengthContext);
}

/**
 * Refreshes this device's cached copy of the account default from the server whenever the account
 * changes or the connection comes back. A failure keeps the cached value — briefs still render.
 * Pinned with `withActiveAccountSession` so a cookie that drifted to another signed-in account
 * cannot hand this account someone else's default.
 */
function useRefreshAccountDefault(accountId: string | undefined) {
    const { withActiveAccountSession } = useAppData();
    const isOnline = useOnline();
    useEffect(() => {
        if (!accountId || !isOnline) {
            return;
        }
        const refresh = beginBriefLengthRefresh(accountId);
        withActiveAccountSession(() => fetchBriefLength())
            .then(refresh.adopt)
            .catch((err: unknown) => console.warn('[briefLength] could not refresh the default brief length', err));
    }, [accountId, isOnline, withActiveAccountSession]);
}

/**
 * The brief display length for the page on show: the account default (Settings → Briefs), unless
 * the user flipped the page's own switch. The override lapses when the user navigates away, and
 * on reload (it is only React state).
 */
export function BriefLengthProvider({ children }: PropsWithChildren) {
    const accountId = useAppData().account?.id;
    const accountDefault = useCachedBriefLength(accountId);
    const { pathname } = useLocation();
    const [override, setOverride] = useState<PageBriefLengthOverride | null>(null);
    // Leaving the page drops its override during render (no effect, no flash of the old length),
    // so returning to the same page later shows the account default again.
    if (override && !overrideStillApplies(override, pathname)) {
        setOverride(null);
    }
    useRefreshAccountDefault(accountId);

    const value = useMemo(
        () => ({
            length: resolveBriefDisplayLength({ accountDefault, override, pathname }),
            setPageLength: (length: BriefLength) => setOverride({ length, pathname }),
        }),
        [accountDefault, override, pathname],
    );
    return <BriefLengthContext value={value}>{children}</BriefLengthContext>;
}
