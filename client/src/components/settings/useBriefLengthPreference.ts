import { useCallback, useEffect, useRef, useState, useTransition } from 'react';
import { fetchBriefLength, saveBriefLength } from '../../api/briefPreferencesApi';
import { useAppData } from '../../contexts/AppDataProvider';
import { useIsMounted } from '../../hooks/useIsMounted';
import { useOnline } from '../../hooks/useOnline';
import { setCachedBriefLength, useCachedBriefLength } from '../../lib/briefDisplayLength';
import type { BriefLength } from '../../lib/briefLength';
import { choiceToSave, describeBriefLengthLoadError, describeBriefLengthSaveError, displayedBriefLength, shouldAdoptLoad } from './briefLengthSectionLogic';

/** The Settings section's view of the active account's brief length preset. */
export interface BriefLengthPreferenceState {
    /** `null` while the first read for the current account is in flight (or failed). */
    briefLength: BriefLength | null;
    loadError: string | null;
    saveError: string | null;
    isPending: boolean;
    isOnline: boolean;
    /** The default was saved during this visit. */
    isSaved: boolean;
    retryLoad: () => void;
    choose: (briefLength: BriefLength) => void;
}

/**
 * Reads and writes the ACTIVE account's default brief length. Every call is pinned with
 * `withActiveAccountSession`: the cookie can drift to another signed-in account, and the default
 * would then land on the wrong one. Each answer also refreshes this device's cached copy, which
 * is what the briefs on every page read (`BriefLengthProvider`).
 */
export function useBriefLengthPreference(): BriefLengthPreferenceState {
    const { account, withActiveAccountSession } = useAppData();
    const accountId = account?.id;
    const isOnline = useOnline();
    const isMounted = useIsMounted();
    const cachedBriefLength = useCachedBriefLength(accountId);
    const [briefLength, setBriefLength] = useState<BriefLength | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [saveError, setSaveError] = useState<string | null>(null);
    const [isSaved, setIsSaved] = useState(false);
    const [isPending, startTransition] = useTransition();
    // A response that lands after an account switch belongs to the previous account — drop it.
    const currentAccountIdRef = useRef(accountId);
    // Declared before the load effect so the ref already names the new account when it runs.
    useEffect(() => {
        currentAccountIdRef.current = accountId;
    }, [accountId]);

    // Account switch: forget the previous account's preset during render (no flash of its choice).
    const [shownAccountId, setShownAccountId] = useState(accountId);
    if (shownAccountId !== accountId) {
        setShownAccountId(accountId);
        setBriefLength(null);
        setLoadError(null);
        setSaveError(null);
        setIsSaved(false);
    }

    // Counts saves started, so a read that began before one can tell its answer is out of date.
    const savesStartedRef = useRef(0);

    const isStillShowing = useCallback((forAccountId: string | undefined) => isMounted() && currentAccountIdRef.current === forAccountId, [isMounted]);

    const load = useCallback(async () => {
        const forAccountId = currentAccountIdRef.current;
        const savesAtStart = savesStartedRef.current;
        const isCurrent = () =>
            shouldAdoptLoad({
                isMounted: isMounted(),
                forAccountId,
                currentAccountId: currentAccountIdRef.current,
                savesAtStart,
                savesNow: savesStartedRef.current,
            });
        setLoadError(null);
        try {
            const stored = await withActiveAccountSession(() => fetchBriefLength());
            if (isCurrent() && forAccountId) {
                setBriefLength(stored);
                setCachedBriefLength(forAccountId, stored);
            }
        } catch (err) {
            if (isStillShowing(forAccountId)) {
                setLoadError(describeBriefLengthLoadError(err));
            }
        }
    }, [withActiveAccountSession, isStillShowing, isMounted]);

    // Re-read on account switch and when the connection comes back (the first read may have run offline).
    useEffect(() => {
        if (!accountId || !isOnline) {
            return;
        }
        void load();
    }, [accountId, isOnline, load]);

    /** Saves `next`; the radio shows it at once and falls back to `previous` if the server refuses. */
    async function save(next: BriefLength, previous: BriefLength) {
        const forAccountId = currentAccountIdRef.current;
        try {
            const stored = await withActiveAccountSession(() => saveBriefLength(next));
            if (forAccountId) {
                // Cached even if the user navigated away meanwhile: the server holds the new default.
                setCachedBriefLength(forAccountId, stored);
            }
            if (isStillShowing(forAccountId)) {
                setBriefLength(stored);
                setIsSaved(true);
            }
        } catch (err) {
            if (isStillShowing(forAccountId)) {
                setBriefLength(previous);
                setSaveError(describeBriefLengthSaveError(err));
            }
        }
    }

    function choose(picked: BriefLength) {
        const next = choiceToSave(briefLength, picked);
        if (next === null || briefLength === null) {
            return;
        }
        const previous = briefLength;
        savesStartedRef.current += 1;
        setSaveError(null);
        setBriefLength(next);
        startTransition(() => save(next, previous));
    }

    return {
        briefLength: displayedBriefLength({ loaded: briefLength, cached: cachedBriefLength, isOnline }),
        loadError,
        saveError,
        isPending,
        isOnline,
        isSaved,
        retryLoad: () => void load(),
        choose,
    };
}
