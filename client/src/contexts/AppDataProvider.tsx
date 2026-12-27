import dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import {
    createContext,
    type PropsWithChildren,
    type ReactNode,
    use,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
} from 'react';
import { type CalendarSyncTrigger, syncAccountCalendars } from '../api/calendarApi';
import { BootstrapRequiredError, SyncAuthError } from '../api/syncClient';
import { AppResourceProvider, useAppResource } from '../data/AppResourceProvider';
import { triggerAppResourceRefresh } from '../data/appResource';
import { getInitialAuthBundle } from '../data/initialAuthBundle';
import { getActiveAccount, getLoggedInAccounts, getLoggedInUserIds, upsertAccount } from '../db/accountHelpers';
import { syncAnnouncedAccount } from '../db/announcedAccountSync';
import { getOrCreateDeviceId } from '../db/deviceId';
import { evaporateUserAndRecoverGated } from '../db/evaporateUser';
import { reconcileActiveSessionCookie, syncAllLoggedInUsers, withAccountSession } from '../db/multiUserSync';
import { registerPushSubscriptionIfPermitted } from '../db/pushSubscription';
import { refreshAccountsFromServer } from '../db/refreshAccounts';
import { onReplicaRepaired, startReplicaChecks } from '../db/replicaCheckRunner';
import { areLiveChannelsUp, closeSseConnections, openSseConnections, reopenSseConnections } from '../db/sseClient';
import { flushSyncQueue } from '../db/syncHelpers';
import { recoverFromBootstrapRequired } from '../db/syncRecovery';
import { syncThenSeedRoutines } from '../db/syncThenSeedRoutines';
import { startUnsentSends } from '../db/unsentSends';
import { refreshCalendarOptions } from '../hooks/useCalendarOptions';
import { useConnectionSupervisor } from '../hooks/useConnectionSupervisor';
import { useOnline } from '../hooks/useOnline';
import { isAwayLongEnoughToDoubtData, subscribeToAppResume } from '../lib/appResume';
import { authClient } from '../lib/authClient';
import { coalesceAsync } from '../lib/coalesceAsync';
import { areAccountsCaughtUp, nextSyncAction } from '../lib/connectionSupervisor';
import { isBrowserOffline } from '../lib/onlineStatus';
import { trackRefresh } from '../lib/refreshStatus';
import { logSyncFailure } from '../lib/syncFailureLog';
import { forgetNetworkVerification, isVerifiedWithNetwork } from '../lib/syncFreshness';
import { shouldRaiseInitialSync } from '../lib/syncIndicators';
import type {
    MyDB,
    OAuthProvider,
    StoredAccount,
    StoredClaudeAsk,
    StoredItem,
    StoredItemBrief,
    StoredPerson,
    StoredReviewInbox,
    StoredRoutine,
    StoredWorkContext,
} from '../types/MyDB';
import { ACCOUNT_EVAPORATED_EVENT, type AccountEvaporatedDetail, subscribeToEvaporationBroadcast } from './accountEvaporatedEvents';
import { type ReloadDestination, refreshAfterAccountEvaporation, reloadIfTabAccountGone, shouldReloadOnEvaporation } from './accountEvaporatedRecovery';
import { dispatchAccountNeedsReauth, isAccountFlaggedForReauth } from './accountReauthEvents';
import { filterOutHiddenAccounts, getHiddenAccountIds, subscribeHiddenAccounts } from './hiddenAccounts';
import { applyOverrideToItem, applyOverrideToRoutine, usePendingReassignMaps } from './PendingReassignProvider';
import { dispatchSyncIssuesRefresh } from './syncIssuesEvents';

/** Full-page navigation used by every "this tab's account is gone" path (see accountEvaporatedRecovery). */
function navigate(destination: ReloadDestination): void {
    window.location.href = destination;
}

export interface AppData {
    /** The active session's account — the default-owner for newly created entities. */
    account: StoredAccount | null;
    /**
     * Every account currently signed in on this device. Reads in unified-view paths span all of
     * these, but mutations still write under `account.id`. Stays empty until the boot effect
     * loads accounts from IDB.
     */
    loggedInAccounts: StoredAccount[];
    /** Convenience: same as `loggedInAccounts.map(a => a.id)`. Memoized at the provider level. */
    loggedInUserIds: string[];
    /**
     * Display sets — entities from every signed-in account MINUS accounts the user has toggled
     * out of view (see `hiddenAccounts.ts`). All list pages, pickers, and management pages read
     * these so one filter covers the whole app.
     */
    items: StoredItem[];
    workContexts: StoredWorkContext[];
    people: StoredPerson[];
    routines: StoredRoutine[];
    reviewInboxes: StoredReviewInbox[];
    itemBriefs: StoredItemBrief[];
    claudeAsks: StoredClaudeAsk[];
    /**
     * Unfiltered variants — include entities owned by hidden accounts. Use for by-id resolution
     * (deep-linked /item/:id and /routine/:id pages, editors' live-row lookups) so an existing
     * reference never dangles just because its owner account is currently hidden.
     */
    allItems: StoredItem[];
    allWorkContexts: StoredWorkContext[];
    allPeople: StoredPerson[];
    allRoutines: StoredRoutine[];
    allReviewInboxes: StoredReviewInbox[];
    allItemBriefs: StoredItemBrief[];
    allClaudeAsks: StoredClaudeAsk[];
    refreshItems: () => Promise<void>;
    refreshWorkContexts: () => Promise<void>;
    refreshPeople: () => Promise<void>;
    refreshRoutines: () => Promise<void>;
    refreshReviewInboxes: () => Promise<void>;
    refreshItemBriefs: () => Promise<void>;
    refreshClaudeAsks: () => Promise<void>;
    /** Re-reads accounts from IDB after a sign-in/out. Triggers refreshes for unified-view consumers. */
    refreshAccounts: () => Promise<void>;
    syncAndRefresh: () => Promise<void>;
    /**
     * True while the very first bootstrap for this device is in flight — the ~20s window where the
     * server is shipping the full entity snapshot and IDB is empty. List pages render a skeleton
     * during this window instead of a misleading "empty" state. Flips to false once any sync has
     * established a cursor (subsequent incremental pulls don't re-raise it).
     */
    isInitialSyncing: boolean;
    /**
     * True while a Google Calendar integration sync is in flight. Only the calendar + routines
     * pages surface this (those are the only views GCal data affects).
     */
    isCalendarSyncing: boolean;
    /**
     * Runs `task` with the Better Auth active session pinned to the active account, restoring the
     * prior session afterwards. Wrap calendar-integration MUTATIONS in this so they resolve under
     * the managed account even when the ambient cookie session has drifted to a different signed-in
     * account (Bug A: 404 "Failed to save calendar selection"). No-op pivot on a single-account
     * device, and an identity passthrough when there is no active account.
     */
    withActiveAccountSession: <T>(task: () => Promise<T>) => Promise<T>;
    /**
     * Like `withActiveAccountSession`, but pins the session to a SPECIFIC owner `userId` rather than
     * the active account. Wrap API calls that target an entity owned by a possibly-non-active account
     * — e.g. "Generate brief" on an item that belongs to a different signed-in account, where the
     * ambient cookie session would otherwise resolve as the wrong owner (404 not_found). No-op pivot
     * on a single-account device.
     */
    withOwnerSession: <T>(userId: string, task: () => Promise<T>) => Promise<T>;
}

// Exported so Storybook stories can provide a mock AppData value directly.
// biome-ignore lint/style/noNonNullAssertion: Context is initialized with a non-null default value and only used within the provider, so this is safe.
export const AppDataContext = createContext<AppData>(undefined!);

export function useAppData(): AppData {
    return useContext(AppDataContext);
}

interface AuthBundle {
    account: StoredAccount | null;
    loggedInAccounts: StoredAccount[];
    loggedInUserIds: string[];
    refreshItems: () => Promise<void>;
    refreshWorkContexts: () => Promise<void>;
    refreshPeople: () => Promise<void>;
    refreshRoutines: () => Promise<void>;
    refreshReviewInboxes: () => Promise<void>;
    refreshItemBriefs: () => Promise<void>;
    refreshClaudeAsks: () => Promise<void>;
    refreshAccounts: () => Promise<void>;
    syncAndRefresh: () => Promise<void>;
    isInitialSyncing: boolean;
    isCalendarSyncing: boolean;
    withActiveAccountSession: <T>(task: () => Promise<T>) => Promise<T>;
    withOwnerSession: <T>(userId: string, task: () => Promise<T>) => Promise<T>;
}

export function AppDataProvider({ db, children }: PropsWithChildren<{ db: IDBPDatabase<MyDB> }>) {
    // Suspends on first mount until IDB hands back the active account + multi-session list.
    // Initializing state from this resolved bundle (rather than from null/[] and patching later
    // in a useEffect) avoids the boot-time flash where the resource snapshot built for an empty
    // userIds set, returned [], and the UI rendered empty-state until the boot effect settled.
    const initial = use(getInitialAuthBundle(db));
    // The active account is sticky to whatever IDB had at boot — switching accounts triggers a
    // page reload (see useAccounts), so a setter would be dead code here.
    const account = initial.account;
    const [loggedInAccounts, setLoggedInAccounts] = useState<StoredAccount[]>(initial.loggedInAccounts);
    // Drives the list-page skeletons. Raised at mount only when the active account has no sync
    // cursor yet (first launch on this device), and cleared once the first sync settles. Returning
    // devices already have cached items + a cursor, so they never see the skeleton.
    const [isInitialSyncing, setIsInitialSyncing] = useState(false);
    // Raised around syncCalendars so the calendar + routines pages can show a "Syncing calendar…"
    // chip. Independent of isInitialSyncing — a GCal sync follows every full sync, not just the first.
    const [isCalendarSyncing, setIsCalendarSyncing] = useState(false);
    const isOnline = useOnline();
    const isFirstOnlineRender = useRef(true); // Skips the first render of the isOnline effect — the connection supervisor handles mount

    // Cached id list — stable identity when the account ids didn't change so consumers
    // memoizing on it don't re-run for every accounts-array re-creation.
    const loggedInUserIds = useMemo(() => loggedInAccounts.map((a) => a.id), [loggedInAccounts]);

    // Mirror state into a ref so callbacks can read the freshest list without depending on
    // `loggedInUserIds` (whose change would re-create every callback and ripple through memos).
    const loggedInUserIdsRef = useRef<string[]>([]);
    useEffect(() => {
        loggedInUserIdsRef.current = loggedInUserIds;
    }, [loggedInUserIds]);

    // Each refreshXxx now just invalidates the resource for that scope; the AppResourceProvider's
    // module-level handler swaps the snapshot inside startTransition so consumers re-suspend on
    // the new promise rather than seeing a stale-then-fresh flicker. async signature kept so
    // existing callers like `await refreshItems()` after a mutation continue to compile.
    const refreshItems = useCallback(async () => triggerAppResourceRefresh('items'), []);
    const refreshWorkContexts = useCallback(async () => triggerAppResourceRefresh('workContexts'), []);
    const refreshPeople = useCallback(async () => triggerAppResourceRefresh('people'), []);
    const refreshRoutines = useCallback(async () => triggerAppResourceRefresh('routines'), []);
    const refreshReviewInboxes = useCallback(async () => triggerAppResourceRefresh('reviewInboxes'), []);
    const refreshItemBriefs = useCallback(async () => triggerAppResourceRefresh('itemBriefs'), []);
    const refreshClaudeAsks = useCallback(async () => triggerAppResourceRefresh('claudeAsks'), []);

    // Mirrors Better Auth's device-multi-session list into the IDB `accounts` store before
    // reading from it. Without this seed, only the active session's account row exists at boot
    // (auth.callback.tsx hydrates one), so SSE would open only one channel on a multi-account
    // device. Resolves false when the server could not be reached (the IDB cache then stands for the
    // last known state) so the connection supervisor tries again.
    const seedAccountsFromMultiSession = useCallback(async (): Promise<boolean> => {
        try {
            const { data: sessions } = await authClient.multiSession.listDeviceSessions();
            if (!sessions) {
                return false;
            }
            await Promise.all(
                sessions.map((s) =>
                    upsertAccount(
                        {
                            id: s.user.id,
                            email: s.user.email,
                            name: s.user.name,
                            image: s.user.image ?? null,
                            // Better Auth's session type omits provider — cast to access the field persisted at sign-in.
                            provider: (s.user as { provider?: OAuthProvider }).provider ?? 'google',
                            addedAt: dayjs(s.session.createdAt).valueOf(),
                        },
                        db,
                    ),
                ),
            );
            return true;
        } catch {
            // Offline or server unreachable — fall through to load from IDB cache.
            return false;
        }
    }, [db]);

    // Re-reads accounts from IDB so add/remove-account flows can drive a unified-view
    // refresh without driving a full sync round-trip. Returns the freshly read list so
    // consumers (e.g. boot/online effects) can chain entity refreshes off the new ids.
    const reloadAccountsFromDevice = useCallback(async (): Promise<StoredAccount[]> => {
        const accounts = await getLoggedInAccounts(db);
        setLoggedInAccounts(accounts);
        loggedInUserIdsRef.current = accounts.map((a) => a.id);
        return accounts;
    }, [db]);
    const refreshAccountsInternal = useCallback(async (): Promise<StoredAccount[]> => {
        await seedAccountsFromMultiSession();
        return reloadAccountsFromDevice();
    }, [seedAccountsFromMultiSession, reloadAccountsFromDevice]);

    // Guards against concurrent invocations from three independent paths: boot effect,
    // SSE callback, and SW push message. flushSyncQueue/pullFromServer have their own
    // module-level guards, but this prevents redundant entity-reads.
    const isSyncingRef = useRef(false);
    // When an SSE/push event arrives while syncAndRefresh is already running, setting this
    // flag ensures a follow-up sync runs after the current one finishes. Without it, the
    // incoming event would be silently dropped and the user wouldn't see the update.
    const syncRequestedWhileBusy = useRef(false);
    // Calendar sync passes in flight; the "Syncing calendar…" chip is up while there is any.
    const calendarSyncsInFlightRef = useRef(0);
    // Whether the latest full sync (flush, pull, routine seeding) succeeded. Until it did the
    // connection supervisor retries the full sync, not just a catch-up pull: the quick refresh can
    // have pulled every account while the user's own changes still failed to go out.
    const hasFullSyncSucceededRef = useRef(false);
    // Wakes the connection supervisor's retries; assigned once its hook has run, below.
    const ensureRepairingRef = useRef<() => void>(() => {});
    // True while a catch-up pull pass runs (a live channel's first open, an SSE update mid-sync). The
    // supervisor starts no second orchestrator pass meanwhile — see nextSyncAction.
    const isCatchingUpRef = useRef(false);
    // Prevents resource-refresh calls from in-flight syncAndRefresh after unmount (e.g.
    // React Strict Mode double-mount, or fast navigation away during a network round-trip).
    const unmountedRef = useRef(false);

    // When an SSE/push event arrives mid-sync, runs a single lightweight orchestrated pull rather
    // than a full syncAndRefresh (which would re-run calendar integration + extra pulls and race
    // concurrent pushes). Clears isInitialSyncing here too: when the boot syncAndRefresh lost the
    // isSyncingRef race and bailed early, this catch-up is the run that actually populates IDB.
    // Coalesced: requests landing mid-pull (several SSE channels connecting at once) share one
    // follow-up pass instead of one pass each.
    const runCatchUpPull = useMemo(
        () =>
            coalesceAsync(() => {
                isCatchingUpRef.current = true;
                return syncAllLoggedInUsers(db)
                    .then(() => {
                        if (unmountedRef.current) {
                            return;
                        }
                        setIsInitialSyncing(false);
                        triggerAppResourceRefresh('all');
                        dispatchSyncIssuesRefresh();
                        void refreshCalendarOptions(db);
                    })
                    .catch((err) => logSyncFailure('[sync] catch-up pull failed', err))
                    .finally(() => {
                        isCatchingUpRef.current = false;
                    });
            }),
        [db],
    );

    // Fresh data on screen as fast as the network allows: one pull per account, all at once, each
    // painted as it lands. Runs beside the full sync, which takes seconds to work through the
    // accounts one by one and would otherwise be the first thing to repaint.
    const refreshNow = useCallback(
        () =>
            trackRefresh(
                refreshAccountsFromServer(db, () => {
                    if (!unmountedRef.current) {
                        triggerAppResourceRefresh('all');
                    }
                }),
            ).catch((err) => console.error('[refresh] could not read the accounts to refresh', { err })),
        [db],
    );

    // Google Calendar sync for every account. Never awaited by a sync pass: one run takes seconds to
    // minutes, and whatever it changes reaches this device as ordinary ops (the server announces them).
    const syncCalendars = useCallback(
        async (trigger: CalendarSyncTrigger) => {
            if (trigger === 'background' && calendarSyncsInFlightRef.current > 0) {
                return;
            }
            calendarSyncsInFlightRef.current += 1;
            setIsCalendarSyncing(true);
            try {
                const userIds = loggedInUserIdsRef.current.filter((userId) => !isAccountFlaggedForReauth(userId));
                await Promise.all(userIds.map((userId) => syncAccountCalendars(userId, trigger)));
            } finally {
                calendarSyncsInFlightRef.current -= 1;
                if (!unmountedRef.current && calendarSyncsInFlightRef.current === 0) {
                    setIsCalendarSyncing(false);
                    // The run repairs failed pushes, or finds new ones, and can change the calendar list.
                    dispatchSyncIssuesRefresh();
                    void refreshCalendarOptions(db);
                }
            }
        },
        [db],
    );

    // Extracted so both the mount effect and the isOnline effect can call it.
    // One deps object for every "this tab's boot account is gone" reload decision (boot sync,
    // post-sync check, cross-tab evaporation). `account` is the sticky boot-time account.
    const tabAccountGoneDeps = useMemo(
        () => ({ tabAccountId: account?.id ?? null, readLoggedInUserIds: () => getLoggedInUserIds(db), navigate }),
        [db, account],
    );

    const runFullSync = useCallback(
        async (calendarTrigger: CalendarSyncTrigger) => {
            if (isSyncingRef.current) {
                syncRequestedWhileBusy.current = true;
                // The running pass may be a background one, whose calendar sync the server can skip.
                if (calendarTrigger === 'user') {
                    void syncCalendars('user');
                }
                return;
            }
            isSyncingRef.current = true;
            hasFullSyncSucceededRef.current = false;
            try {
                const acct = await getActiveAccount(db);
                if (!acct) {
                    // No active pointer. With survivors present this is another tab mid-evaporation (it
                    // moves the pointer, then broadcasts) — its broadcast will route us, so don't race it.
                    // With nobody left, every live signal was missed and only /login makes sense.
                    await reloadIfTabAccountGone({ ...tabAccountGoneDeps, onlyWhenNoneRemain: true });
                    return;
                }
                // Multi-account orchestrator: pivots active session per logged-in user, flushes that
                // user's queue, pulls (or bootstraps), and finally materializes the active account's
                // startDate-due routines so the user sees today's first occurrence without waiting for
                // the next disposal event (skipped when the active account's own pass did not sync — a
                // stale view would seed a duplicate).
                const { navigated } = await syncThenSeedRoutines(db, acct.id);
                if (navigated) {
                    // An evaporation already set location.href (to / or /login). Anything below — the
                    // missing-account check included — would override that navigation.
                    return;
                }

                // Guard after the async work — component may have unmounted while awaiting network.
                if (unmountedRef.current) {
                    return;
                }
                // This tab's boot-time account was removed from IDB by another tab (deleted server-side,
                // or signed out there) and every live signal was missed — reload onto whatever is active.
                if (await reloadIfTabAccountGone(tabAccountGoneDeps)) {
                    return;
                }
                hasFullSyncSucceededRef.current = true;
                triggerAppResourceRefresh('all');
                // Tell the SyncIssuesPanel to re-poll. Every sync round-trip is a candidate for new
                // failed ops (server-side rsvp replay marks `syncFailed` during the pushback step).
                dispatchSyncIssuesRefresh();
                // Background only — the editors read the stored list. Calendars connected or toggled
                // elsewhere reach this device on the same cadence as entity changes (boot, reconnect,
                // resume, push).
                void refreshCalendarOptions(db);
                void syncCalendars(calendarTrigger);
            } catch (err) {
                ensureRepairingRef.current();
                throw err;
            } finally {
                isSyncingRef.current = false;
                if (!unmountedRef.current) {
                    // The first sync (bootstrap or pull) has now populated IDB — drop the skeleton. No-op on
                    // every later sync since it is only raised at mount on a cursor-less first launch.
                    setIsInitialSyncing(false);
                }
                if (syncRequestedWhileBusy.current) {
                    syncRequestedWhileBusy.current = false;
                    void runCatchUpPull();
                }
            }
        },
        [db, runCatchUpPull, syncCalendars, tabAccountGoneDeps],
    );

    // What pages call after an action whose calendar effects the user expects now.
    const syncAndRefresh = useCallback(() => runFullSync('user'), [runFullSync]);

    // Asks for a catch-up pull: a channel (re)connected and missed broadcasts while down, or the retrier
    // found the device still behind. Never a per-channel sync — a pass already running owns the
    // catch-up (and its session pivots), and otherwise concurrent requests share one coalesced pull.
    const requestCatchUpPull = useCallback(() => {
        if (isSyncingRef.current) {
            syncRequestedWhileBusy.current = true;
            return;
        }
        // Until the latest full sync has succeeded, the supervisor is about to run (or retry) it, and
        // it pulls everything a catch-up would. A catch-up now would only start a second orchestrator
        // pass beside it — and delay the full sync, which alone runs the calendar sync and routines.
        if (!hasFullSyncSucceededRef.current) {
            return;
        }
        void runCatchUpPull();
    }, [runCatchUpPull]);

    // SSE callback receives the userId of the channel that fired. Only that account syncs — re-syncing
    // every account on every event would multiply network round-trips by N for no benefit, since
    // changes on user A's channel can't affect user B's data.
    const onSseUpdateForUser = useCallback(
        (userId: string) => {
            void (async () => {
                try {
                    if ((await syncAnnouncedAccount(db, userId)) === 'awaitsBootstrap') {
                        requestCatchUpPull();
                        return;
                    }
                    if (unmountedRef.current) return;
                    triggerAppResourceRefresh('all');
                    dispatchSyncIssuesRefresh();
                } catch (err) {
                    if (err instanceof SyncAuthError) {
                        console.warn(`[sse] session for ${userId} expired mid-sync — flagging for reauth`);
                        dispatchAccountNeedsReauth(userId);
                        return;
                    }
                    if (err instanceof BootstrapRequiredError) {
                        // Device reaped server-side — route into the blocking recovery flow (Case 1
                        // auto-bootstrap or the Case-2 choice dialog, decided by the queue count).
                        await recoverFromBootstrapRequired(db, userId);
                        return;
                    }
                    logSyncFailure('[sse] per-user sync failed', err);
                }
            })();
        },
        [db, requestCatchUpPull],
    );

    // The server announces a deleted account on its own SSE channel (and then closes it). Evaporate
    // that account's local rows right away so a live device drops it within seconds; devices that
    // were offline catch the tombstone on their next `syncAllLoggedInUsers` instead.
    const onAccountDeleted = useCallback(
        (userId: string) => {
            // Gated: the pivot inside writes the active-session cookie and must not interleave with a
            // sync pass's own pivots.
            evaporateUserAndRecoverGated(db, userId).catch((err) => console.error('[sse] account evaporation failed:', err));
        },
        [db],
    );

    const onSseConnected = requestCatchUpPull;

    // One handlers object per channel set — the device id is only known asynchronously at each
    // open site, so this builds the object there instead of threading three positional callbacks.
    const sseHandlersFor = useCallback(
        (deviceId: string) => ({ onUpdate: onSseUpdateForUser, onConnected: onSseConnected, localDeviceId: deviceId, onAccountDeleted }),
        [onSseUpdateForUser, onSseConnected, onAccountDeleted],
    );

    // When the SW handles a push event it updates IndexedDB and then messages open tabs.
    // Without this listener the tab only sees fresh data after the next mount. Re-reading is enough —
    // what the SW failed to pull reaches an open tab over SSE — and a network pass per tab per push adds up. The SW also
    // messages 'account-needs-reauth' when its background pull/flush hits a 401 — the SW has no
    // `window` to call dispatchAccountNeedsReauth itself (see serviceWorker.ts).
    const onSwMessage = useCallback((event: MessageEvent) => {
        const data = event.data as { type?: unknown; userId?: unknown } | undefined;
        if (data?.type === 'sync-complete') {
            triggerAppResourceRefresh('all');
            dispatchSyncIssuesRefresh();
        } else if (data?.type === 'account-needs-reauth' && typeof data.userId === 'string') {
            dispatchAccountNeedsReauth(data.userId);
        }
    }, []);

    // No cursor for the active account ⇒ a first-time bootstrap is coming (the ~20s empty window), so
    // the skeleton/chip goes up at mount, before the supervisor starts the full sync that bootstraps
    // (a channel's first-open catch-up waits for it). Whichever sync lands first clears it.
    // Mirrors pullOrBootstrap's cursor check so the flag tracks the same bootstrap decision.
    const raiseInitialSyncIfNoCursor = useCallback(
        async (userId: string) => {
            const hasCursor = Boolean(await db.get('syncCursors', userId));
            if (shouldRaiseInitialSync({ isOnline: navigator.onLine, hasCursor })) {
                setIsInitialSyncing(true);
            }
        },
        [db],
    );

    // The full sync the supervisor runs until one succeeds: at boot, and again after a failed one.
    // The session cookie was already aligned by the supervisor's preceding step.
    const startFullSync = useCallback(() => runFullSync('background'), [runFullSync]);

    const isEveryAccountCaughtUp = useCallback(
        () => areAccountsCaughtUp(loggedInUserIdsRef.current, { isVerified: isVerifiedWithNetwork, needsReauth: isAccountFlaggedForReauth }),
        [],
    );
    // An account waiting for a fresh sign-in does not count against "channels up": its /sync/events
    // answers 401 until the user signs in again (which reloads the page), so requiring it would keep
    // the supervisor retrying forever. Its channel is still opened — a flag raised in error (a
    // best-effort 401 attribution) must not close a working channel.
    const syncableUserIds = useCallback(() => loggedInUserIdsRef.current.filter((userId) => !isAccountFlaggedForReauth(userId)), []);

    // Connecting to the server is a set of steps the supervisor keeps repairing while online, rather
    // than a one-shot boot chain: a step that fails on a spotty network is retried, and never stops
    // the steps after it (lib/connectionSupervisor.ts).
    const ensureRepairing = useConnectionSupervisor(isOnline && Boolean(initial.account), {
        ensureLiveChannels: async () => {
            const deviceId = await getOrCreateDeviceId(db);
            // A pass still running when the network dropped must not reopen what the offline effect closed.
            if (!unmountedRef.current && !isBrowserOffline()) {
                openSseConnections(sseHandlersFor(deviceId), loggedInUserIdsRef.current);
            }
        },
        areLiveChannelsUp: () => areLiveChannelsUp(syncableUserIds()),
        seedAccounts: async () => {
            const isSeeded = await seedAccountsFromMultiSession();
            await reloadAccountsFromDevice();
            return isSeeded;
        },
        reconcileSessionCookie: () => reconcileActiveSessionCookie(db),
        registerPush: async () => {
            await registerPushSubscriptionIfPermitted(db);
            return true;
        },
        syncIfBehind: () => {
            const action = nextSyncAction({
                isSyncing: isSyncingRef.current,
                isCatchingUp: isCatchingUpRef.current,
                hasFullSyncSucceeded: hasFullSyncSucceededRef.current,
                isCaughtUp: isEveryAccountCaughtUp(),
            });
            if (action === 'fullSync') {
                startFullSync().catch((err) => console.log('[sync] full sync failed; the connection supervisor retries', { err }));
            } else if (action === 'catchUp') {
                void runCatchUpPull();
            }
        },
        isCaughtUp: () => hasFullSyncSucceededRef.current && isEveryAccountCaughtUp(),
    });

    useEffect(() => {
        ensureRepairingRef.current = ensureRepairing;
    }, [ensureRepairing]);

    const refreshAccounts = useCallback(async () => {
        await refreshAccountsInternal();
    }, [refreshAccountsInternal]);
    // The replica check (db/verifyReplica.ts) runs after complete pulls, in window contexts only —
    // this is the registration; the Service Worker makes none. When a check replaces rows (in this
    // tab or another), everything read from IndexedDB is re-read, as after a pull.
    useEffect(() => {
        const stopChecks = startReplicaChecks();
        const stopListening = onReplicaRepaired(() => {
            triggerAppResourceRefresh('all');
            dispatchSyncIssuesRefresh();
        });
        return () => {
            stopChecks();
            stopListening();
        };
    }, []);

    // The rule that an account with unsent changes always has a send scheduled (db/unsentSends.ts)
    // holds while a page is open: this is where it is turned on. The Service Worker never does.
    useEffect(() => startUnsentSends(db), [db]);

    // Pins the active Better Auth session to the active account for the duration of `task`, then
    // restores. Wraps calendar-integration mutations (see CalendarIntegrations.tsx) so they hit the
    // managed account's resources even when the cookie session has drifted. No active account ⇒ run
    // the task as-is (identity passthrough — behaviour unchanged from before this existed).
    const withActiveAccountSession = useCallback(<T,>(task: () => Promise<T>) => (account ? withAccountSession(db, account.id, task) : task()), [db, account]);

    // Pins the active Better Auth session to a specific entity owner (not necessarily the active
    // account) for the duration of `task`. Used by the brief generator and the calendar sweeps, where
    // the target entity may belong to a non-active signed-in account; without the pivot the call
    // resolves under the ambient cookie session and the server rejects it (404 not_found).
    const withOwnerSession = useCallback(<T,>(userId: string, task: () => Promise<T>) => withAccountSession(db, userId, task), [db]);

    const authBundle = useMemo<AuthBundle>(
        () => ({
            account,
            loggedInAccounts,
            loggedInUserIds,
            refreshItems,
            refreshWorkContexts,
            refreshPeople,
            refreshRoutines,
            refreshReviewInboxes,
            refreshItemBriefs,
            refreshClaudeAsks,
            refreshAccounts,
            syncAndRefresh,
            isInitialSyncing,
            isCalendarSyncing,
            withActiveAccountSession,
            withOwnerSession,
        }),
        [
            account,
            loggedInAccounts,
            loggedInUserIds,
            refreshItems,
            refreshWorkContexts,
            refreshPeople,
            refreshRoutines,
            refreshReviewInboxes,
            refreshItemBriefs,
            refreshClaudeAsks,
            refreshAccounts,
            syncAndRefresh,
            isInitialSyncing,
            isCalendarSyncing,
            withActiveAccountSession,
            withOwnerSession,
        ],
    );

    /**
     * Boot effect: wires the SW message listener and tears the live channels down on unmount.
     * Connecting to the server (channels, accounts, cookie, push, sync) is the supervisor's.
     */
    useEffect(() => {
        // Reset for StrictMode's dev remount: the cleanup below set it, and the supervisor's steps read it.
        unmountedRef.current = false;
        navigator.serviceWorker?.addEventListener('message', onSwMessage);
        // Ensure SW messages are dispatched immediately rather than being buffered until
        // the page's load event. Without this, postMessage from the SW push handler can
        // be lost if it fires before the load event completes.
        navigator.serviceWorker?.startMessages();
        if (initial.account && navigator.onLine) {
            // Background only: a device with an empty calendar store gets its list without waiting
            // for the supervisor's first sync. Connecting itself is the supervisor's job (below).
            void refreshNow();
            void refreshCalendarOptions(db);
            void raiseInitialSyncIfNoCursor(initial.account.id);
        }
        return () => {
            unmountedRef.current = true; // guards triggerAppResourceRefresh inside syncAndRefresh (shared scope)
            isFirstOnlineRender.current = true; // reset so the isOnline effect skips correctly on Strict Mode remount
            closeSseConnections();
            navigator.serviceWorker?.removeEventListener('message', onSwMessage);
        };
    }, [initial.account, onSwMessage, db, raiseInitialSyncIfNoCursor, refreshNow]);

    /**
     * Online/offline effect: when the device comes back online, aligns the cookie, flushes the sync
     * queue and runs a full sync (channels and push are the connection supervisor's). Tears down SSE
     * and forgets verification when going offline.
     * Skips the initial render — the connection supervisor handles mount.
     */
    useEffect(() => {
        // Skip the initial render — the connection supervisor handles mount
        if (isFirstOnlineRender.current) {
            isFirstOnlineRender.current = false;
            return;
        }
        if (isOnline) {
            // Cookie reconcile FIRST, then the unscoped flush chained behind it — after an offline
            // account switch the cookie still points at the previous account, and flushing before
            // realignment would either 400 on the misroute guard or attribute the push to the
            // wrong user. Ordering guarantees: (a) relative to syncAndRefresh below, both funnel
            // through withSessionGate, and because this line runs first synchronously it acquires
            // the gate first — the reconcile is the deterministic front-runner ONLY by virtue of
            // this position, so don't reorder or insert an await above it; (b) the chain is
            // intentionally unmount-tolerant (no unmountedRef guard, unlike the other async paths
            // here): flushSyncQueue is module-level with its own cross-context lock, IDB writes
            // survive unmount, and a reconcile cut short by navigation re-runs on the next boot.
            void reconcileActiveSessionCookie(db).then(() => {
                // Flush unconditionally — isSyncingRef may block syncAndRefresh if an SSE-triggered
                // sync was in flight when the device went offline; a blocked syncAndRefresh would
                // silently drop the flush and leave queued ops stranded. flushSyncQueue has its own
                // concurrency guard (flushInFlight) so calling it here alongside syncAndRefresh is safe.
                // This flush is unscoped (no userIdFilter), so a 401 can't be attributed to a single
                // account — best-effort flag the currently active one; syncAndRefresh's per-user pass
                // (via syncOneUser) is the authoritative place that flags the right account regardless.
                flushSyncQueue(db).catch(async (err) => {
                    console.error('[online] flush failed:', err);
                    if (err instanceof SyncAuthError) {
                        const activeAcct = await getActiveAccount(db);
                        if (activeAcct) {
                            dispatchAccountNeedsReauth(activeAcct.id);
                        }
                    }
                });
            });
            // Live channels and push re-registration are the connection supervisor's, which repairs on
            // every return online.
            void refreshNow();
            runFullSync('background').catch((err) => console.error('[online] sync failed:', err));
        } else {
            // Close every SSE channel; they'll be re-opened when online fires
            closeSseConnections();
            // Whatever is on screen can no longer be checked with the server — the badges say so.
            forgetNetworkVerification();
        }
        // No cleanup: the boot effect's cleanup already resets isFirstOnlineRender on unmount
        // for Strict Mode remounts. If this effect returned a cleanup that also reset it, the
        // offline→online transition would set the flag back to true (via the offline run's
        // cleanup), making the online run skip entirely — silently dropping the reconnect flush.
    }, [isOnline, db, runFullSync, refreshNow, sseHandlersFor]);

    // Resume trigger: an installed PWA (iOS especially) is frozen while backgrounded and comes back
    // with no sync of any kind. Boot only fires on a cold launch, `online` never fires because the
    // network didn't actually drop, and the SSE socket was torn down while frozen — so without this
    // the app sits on stale data until the user force-quits it. See lib/appResume.ts.
    useEffect(() => {
        let unmounted = false;
        const stopListening = subscribeToAppResume(({ awayMs }) => {
            // Back from a long background (an iOS PWA is frozen meanwhile, its live channel dead):
            // what is on screen is no longer known to match the server until the resume sync lands.
            if (isAwayLongEnoughToDoubtData(awayMs)) {
                forgetNetworkVerification();
            }
            // The Service Worker may have pulled into IndexedDB while the page was frozen: show that at
            // once, before anything is asked of the network.
            triggerAppResourceRefresh('all');
            if (isBrowserOffline()) {
                // Nothing more to do while offline, and the isOnline effect already owns the reconnect
                // for the moment connectivity returns. A resume that finds the device offline is
                // therefore a no-op by design, not a dropped sync.
                return;
            }
            void refreshNow();
            // Unconditional reopen: a socket frozen with the web view can report OPEN while being
            // attached to a connection the OS already dropped, so its readyState proves nothing.
            getOrCreateDeviceId(db)
                .then((deviceId) => {
                    // The boot cleanup's closeSseConnections() may have run while this IDB read was
                    // in flight; reopening after it would leak channels nothing closes.
                    if (unmounted) {
                        return;
                    }
                    reopenSseConnections(sseHandlersFor(deviceId), loggedInUserIdsRef.current);
                })
                .catch((err) => console.error('[resume] sse reopen failed:', err));
            // The full sync follows for what the quick refresh leaves out: pushing the queue, and the
            // per-account reauth and bootstrap recovery paths.
            // It self-serializes: a call landing mid-sync sets syncRequestedWhileBusy and returns.
            runFullSync('background').catch((err) => console.error('[resume] sync failed:', err));
        });
        return () => {
            unmounted = true;
            stopListening();
        };
    }, [db, runFullSync, refreshNow, sseHandlersFor]);

    // An account was evaporated (deleted server-side) WITHOUT this tab navigating. Usually it was a
    // non-active account: refresh the account list and re-open SSE with the survivors. But it can
    // also be THIS tab's boot-time account, when another tab evaporated it first and already moved
    // the IDB active pointer to a survivor — `account` is sticky for the tab's lifetime, so the only
    // way onto the survivor is a reload (see shouldReloadOnEvaporation).
    // Both the same-tab event and the cross-tab `storage` broadcast land here: a tab that neither
    // received the SSE message (frozen) nor probed the account itself (another tab already removed it
    // from IDB) still learns of the deletion this way.
    useEffect(() => {
        let unmounted = false;
        const onAccountEvaporated = (userId: string) => {
            if (shouldReloadOnEvaporation(userId, account?.id ?? null)) {
                // Async on purpose: the destination depends on whether any account is left, and the
                // other tab (whose broadcast this may be) races us to the same answer.
                reloadIfTabAccountGone(tabAccountGoneDeps).catch((err) => console.error('[evaporate] could not decide where to reload:', err));
                return;
            }
            refreshAfterAccountEvaporation({
                refreshAccounts: refreshAccountsInternal,
                getDeviceId: () => getOrCreateDeviceId(db),
                isStillMounted: () => !unmounted,
                isOnline: () => navigator.onLine,
                reopenSse: (deviceId) => openSseConnections(sseHandlersFor(deviceId), loggedInUserIdsRef.current),
                refreshResources: () => {
                    triggerAppResourceRefresh('all');
                    // Also drops the gone account from the refresh status.
                    void refreshNow();
                },
            }).catch((err) => console.error('[evaporate] account refresh failed:', err));
        };
        const onSameTabEvent = (event: Event) => onAccountEvaporated((event as CustomEvent<AccountEvaporatedDetail>).detail.userId);
        window.addEventListener(ACCOUNT_EVAPORATED_EVENT, onSameTabEvent);
        const unsubscribeBroadcast = subscribeToEvaporationBroadcast(onAccountEvaporated);
        return () => {
            unmounted = true;
            window.removeEventListener(ACCOUNT_EVAPORATED_EVENT, onSameTabEvent);
            unsubscribeBroadcast();
        };
    }, [db, account, refreshAccountsInternal, refreshNow, sseHandlersFor, tabAccountGoneDeps]);

    return (
        <AppResourceProvider db={db} userIds={loggedInUserIds}>
            <AppDataInner authBundle={authBundle}>{children}</AppDataInner>
        </AppResourceProvider>
    );
}

/**
 * Inner consumer of AppResourceProvider. This is where Suspense fires — `use()` on each entity
 * promise either returns the resolved array synchronously (cache hit) or throws to suspend.
 * The reassign overlay is applied here so consumers see the same "items + override" shape.
 */
function AppDataInner({ authBundle, children }: { authBundle: AuthBundle; children: ReactNode }) {
    const { snapshot } = useAppResource();
    const items = use(snapshot.items);
    const workContexts = use(snapshot.workContexts);
    const people = use(snapshot.people);
    const routines = use(snapshot.routines);
    const reviewInboxes = use(snapshot.reviewInboxes);
    const itemBriefs = use(snapshot.itemBriefs);
    const claudeAsks = use(snapshot.claudeAsks);

    // Cross-account reassign overlay: while a /sync/reassign is in flight the source-account row
    // is rewritten to render under the target account. Touches only fields safe to forge (userId
    // + calendar config refs); the underlying IDB row is unchanged. See PendingReassignProvider.
    const { items: itemOverrides, routines: routineOverrides } = usePendingReassignMaps();
    const overlaidItems = useMemo(() => {
        if (itemOverrides.size === 0) {
            return items;
        }
        return items.map((item) => {
            const override = itemOverrides.get(item._id);
            return override ? applyOverrideToItem(item, override) : item;
        });
    }, [items, itemOverrides]);
    const overlaidRoutines = useMemo(() => {
        if (routineOverrides.size === 0) {
            return routines;
        }
        return routines.map((routine) => {
            const override = routineOverrides.get(routine._id);
            return override ? applyOverrideToRoutine(routine, override) : routine;
        });
    }, [routines, routineOverrides]);

    // Account-visibility filter: applied AFTER the reassign overlay so an item mid-reassign to a
    // hidden account disappears like the rest of that account's data. The unfiltered (overlaid)
    // sets stay exposed as all* for by-id resolution — see the AppData interface docs.
    const hiddenUserIds = useSyncExternalStore(subscribeHiddenAccounts, getHiddenAccountIds);
    const visibleItems = useMemo(() => filterOutHiddenAccounts(overlaidItems, hiddenUserIds), [overlaidItems, hiddenUserIds]);
    const visibleRoutines = useMemo(() => filterOutHiddenAccounts(overlaidRoutines, hiddenUserIds), [overlaidRoutines, hiddenUserIds]);
    const visiblePeople = useMemo(() => filterOutHiddenAccounts(people, hiddenUserIds), [people, hiddenUserIds]);
    const visibleWorkContexts = useMemo(() => filterOutHiddenAccounts(workContexts, hiddenUserIds), [workContexts, hiddenUserIds]);
    const visibleReviewInboxes = useMemo(() => filterOutHiddenAccounts(reviewInboxes, hiddenUserIds), [reviewInboxes, hiddenUserIds]);
    const visibleItemBriefs = useMemo(() => filterOutHiddenAccounts(itemBriefs, hiddenUserIds), [itemBriefs, hiddenUserIds]);
    const visibleClaudeAsks = useMemo(() => filterOutHiddenAccounts(claudeAsks, hiddenUserIds), [claudeAsks, hiddenUserIds]);

    const appData: AppData = useMemo(
        () => ({
            ...authBundle,
            items: visibleItems,
            workContexts: visibleWorkContexts,
            people: visiblePeople,
            routines: visibleRoutines,
            reviewInboxes: visibleReviewInboxes,
            itemBriefs: visibleItemBriefs,
            claudeAsks: visibleClaudeAsks,
            allItems: overlaidItems,
            allWorkContexts: workContexts,
            allPeople: people,
            allRoutines: overlaidRoutines,
            allReviewInboxes: reviewInboxes,
            allItemBriefs: itemBriefs,
            allClaudeAsks: claudeAsks,
        }),
        [
            authBundle,
            visibleItems,
            visibleWorkContexts,
            visiblePeople,
            visibleRoutines,
            visibleReviewInboxes,
            visibleItemBriefs,
            visibleClaudeAsks,
            overlaidItems,
            workContexts,
            people,
            overlaidRoutines,
            reviewInboxes,
            itemBriefs,
            claudeAsks,
        ],
    );

    return <AppDataContext.Provider value={appData}>{children}</AppDataContext.Provider>;
}
