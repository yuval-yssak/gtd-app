// Dev-only console testing harness. Mounted on window.__gtd in development.
// Wraps mutation helpers so you don't have to pass db or userId manually each time.
// Not included in production builds (main.tsx guards with import.meta.env.DEV).

import dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import { getAllSyncConfigs } from '../api/calendarApi';
import { getPushStatus } from '../api/pushApi';
import { API_SERVER } from '../constants/globals';
import { announceAccountReauthResolved } from '../contexts/accountReauthEvents';
import { setItemsReadDelayForTesting } from '../data/appResource';
import { setLongAwayMs } from '../lib/appResume';
import { briefSourceHash } from '../lib/briefSource';
import type { EntityStoreName } from '../lib/entityStores';
import { replicaCheckStatusOf } from '../lib/replicaCheckStatus';
import type { MyDB, StoredItem, StoredItemBrief } from '../types/MyDB';
import { getLoggedInUserIds } from './accountHelpers';
import { getClaudeAskById, getClaudeAsksByUser } from './claudeAskHelpers';
import { getOrCreateDeviceId } from './deviceId';
import { getItemBriefById, getItemBriefsByUser } from './itemBriefHelpers';
import { clearBrief, setUserBrief } from './itemBriefMutations';
import type { NextActionFilters } from './itemHelpers';
import { getActiveNextActions, getItemsByUser, getOverdueItems, getUpcomingCalendarItems } from './itemHelpers';
import type { CalendarMeta, NextActionMeta, ReorderRequest, SomedayMaybeMeta, WaitingForMeta } from './itemMutations';
import {
    clarifyToCalendar,
    clarifyToDone,
    clarifyToInbox,
    clarifyToNextAction,
    clarifyToSomedayMaybe,
    clarifyToTrash,
    clarifyToWaitingFor,
    collectItem,
    recordRoutineInstanceModification,
    removeItem,
    reorderItem,
    updateItem,
} from './itemMutations';
import { syncAllLoggedInUsers, withAccountSession } from './multiUserSync';
import { getPeopleByUser } from './personHelpers';
import type { NewPersonFields } from './personMutations';
import { createPerson } from './personMutations';
import { reassignEntity } from './reassignMutations';
import { checkReplicaNow, setReplicaCheckTimings } from './replicaCheckRunner';
import { readReplacedRows } from './replicaCheckStore';
import { getReviewInboxesByUser } from './reviewInboxHelpers';
import { createReviewInbox, removeReviewInbox, seedDefaultReviewInboxesIfEmpty, updateReviewInbox } from './reviewInboxMutations';
import { getRoutinesByUser } from './routineHelpers';
import { generateCalendarItemsToHorizon, materializePendingNextActionRoutines, reconcileFutureItemsWithSchedule } from './routineItemHelpers';
import type { NewRoutineFields } from './routineMutations';
import { createRoutine, pauseRoutine, removeRoutine, updateRoutine } from './routineMutations';
import { simulateConnectionLoss } from './selfHealingDB';
import { closeSseConnections, getConnectedSseUserIds, getOpenSseUserIds } from './sseClient';
import {
    flushSyncQueue,
    pullFromServer,
    readSettledActiveAccount,
    setPullPageSize,
    setSessionGateTimeoutMs,
    waitForPendingFlush,
    withSessionGate,
} from './syncHelpers';
import { getWorkContextsByUser } from './workContextHelpers';
import { createWorkContext } from './workContextMutations';

async function resolveUserId(db: IDBPDatabase<MyDB>): Promise<string> {
    const account = await readSettledActiveAccount(db);
    if (!account) throw new Error('[GTD] No active account — log in first');
    return account.id;
}

/**
 * Writes the text-less brief row a server generation would have delivered (`model` = the model
 * found nothing to condense, `skipped` = notes under the threshold), hashed against the item's
 * CURRENT text so it reads as `declined`.
 *
 * Straight to IDB with NO queued sync op, on purpose: `model` / `skipped` rows are server-written
 * only and the public batch surface rejects them, so this mirrors an inbound pull rather than a
 * local authoring gesture. Under `BRIEF_FAKE_MODEL=1` the fake model always returns text, so a
 * declined row cannot be produced by generating — it has to be seeded.
 */
async function seedDeclinedBrief(db: IDBPDatabase<MyDB>, item: StoredItem, origin: 'model' | 'skipped'): Promise<StoredItemBrief> {
    const now = dayjs().toISOString();
    const brief: StoredItemBrief = {
        _id: item._id,
        itemId: item._id,
        userId: item.userId,
        text: null,
        origin,
        sourceHash: briefSourceHash(item.title, item.notes),
        generatedTs: now,
        createdTs: now,
        updatedTs: now,
    };
    // No op on purpose: this stands in for a server-written brief arriving through a pull.
    await db.put('itemBriefs', brief);
    return brief;
}

/** A row as a sync bug would leave it: written (or removed) with no op, so the server never hears of it. */
interface RowCorruption {
    store: EntityStoreName;
    entityId: string;
    /** The row to store; `null` removes the one that is there. */
    row: Record<string, unknown> | null;
}

async function corruptRow(db: IDBPDatabase<MyDB>, { store, entityId, row }: RowCorruption): Promise<void> {
    // Cast: the row is whatever the spec says a broken device holds.
    await (row ? db.put(store, row as never) : db.delete(store, entityId));
}

export function mountDevTools(db: IDBPDatabase<MyDB>): void {
    const gtd = {
        // ── Inspect ─────────────────────────────────────────────────────────
        db,
        // Surfaces both halves of the v4 split so e2e specs and console debugging can correlate
        // the device identity with each per-user cursor in one read.
        syncState: async () => ({
            deviceMeta: await db.get('deviceMeta', 'local'),
            syncCursors: await db.getAll('syncCursors'),
        }),
        queuedOps: () => db.getAll('syncOperations'),

        // ── List / query ─────────────────────────────────────────────────────
        listItems: () => resolveUserId(db).then((uid) => getItemsByUser(db, uid)),
        // By id, whoever owns it: a multi-account sync pass pivots the active pointer mid-flight, so an
        // active-scoped read can transiently miss the item.
        getItem: (itemId: string) => db.get('items', itemId),
        listNextActions: (filters: NextActionFilters = {}) => resolveUserId(db).then((uid) => getActiveNextActions(db, uid, filters)),
        listCalendar: () => resolveUserId(db).then((uid) => getUpcomingCalendarItems(db, uid)),
        listOverdue: () => resolveUserId(db).then((uid) => getOverdueItems(db, uid)),

        // ── Collect ──────────────────────────────────────────────────────────
        collect: (title: string) => resolveUserId(db).then((uid) => collectItem(db, uid, { title })),

        // ── Clarify ──────────────────────────────────────────────────────────
        clarifyToNextAction: (item: StoredItem, meta: NextActionMeta = {}) => clarifyToNextAction(db, item, meta),
        clarifyToCalendar: (item: StoredItem, meta: CalendarMeta) => clarifyToCalendar(db, item, meta),
        clarifyToWaitingFor: (item: StoredItem, meta: WaitingForMeta) => clarifyToWaitingFor(db, item, meta),
        clarifyToInbox: (item: StoredItem) => clarifyToInbox(db, item),
        clarifyToSomedayMaybe: (item: StoredItem, meta: SomedayMaybeMeta = {}) => clarifyToSomedayMaybe(db, item, meta),
        clarifyToDone: (item: StoredItem) => clarifyToDone(db, item),
        clarifyToTrash: (item: StoredItem) => clarifyToTrash(db, item),
        updateItem: (item: StoredItem) => updateItem(db, item),
        removeItem: (itemId: string) => removeItem(db, itemId),
        // Next Actions priority order — the same commit the drag/keyboard/Move-to gestures run.
        reorderItem: (request: ReorderRequest) => reorderItem(db, request),
        // Slows the items snapshot read (ms) to stand in for a large account — see appResource.ts.
        setItemsReadDelay: (ms: number) => setItemsReadDelayForTesting(ms),
        recordRoutineInstanceModification: (
            routineId: string,
            originalDate: string,
            override: { itemId: string; newTimeStart?: string; newTimeEnd?: string; title?: string; notes?: string },
        ) => recordRoutineInstanceModification(db, routineId, originalDate, override),

        // ── Supporting entities ──────────────────────────────────────────────
        createPerson: (fields: Omit<NewPersonFields, 'userId'>) => resolveUserId(db).then((uid) => createPerson(db, { ...fields, userId: uid })),
        createWorkContext: (name: string) => resolveUserId(db).then((uid) => createWorkContext(db, { userId: uid, name })),
        listPeople: () => resolveUserId(db).then((uid) => getPeopleByUser(db, uid)),
        listWorkContexts: () => resolveUserId(db).then((uid) => getWorkContextsByUser(db, uid)),

        // ── Review inboxes (weekly-review capture buckets) ───────────────────
        listReviewInboxes: () => resolveUserId(db).then((uid) => getReviewInboxesByUser(db, uid)),
        createReviewInbox: (name: string, order: number) => resolveUserId(db).then((uid) => createReviewInbox(db, { userId: uid, name, order })),
        updateReviewInbox: (reviewInbox: Parameters<typeof updateReviewInbox>[1]) => updateReviewInbox(db, reviewInbox),
        removeReviewInbox: (reviewInboxId: string) => removeReviewInbox(db, reviewInboxId),
        seedDefaultReviewInboxes: () => resolveUserId(db).then((uid) => seedDefaultReviewInboxesIfEmpty(db, uid)),

        // ── Item briefs (one-line weekly-review condensations) ───────────────
        listItemBriefs: () => resolveUserId(db).then((uid) => getItemBriefsByUser(db, uid)),
        getItemBrief: (itemId: string) => getItemBriefById(db, itemId),
        setUserBrief: (item: StoredItem, text: string) => setUserBrief(db, item, text),
        clearBrief: (itemId: string) => clearBrief(db, itemId),
        seedDeclinedBrief: (item: StoredItem, origin: 'model' | 'skipped') => seedDeclinedBrief(db, item, origin),

        // ── Claude asks ("Ask Claude" history, server-written) ──────────────
        listClaudeAsks: () => resolveUserId(db).then((uid) => getClaudeAsksByUser(db, uid)),
        getClaudeAsk: (askId: string) => getClaudeAskById(db, askId),

        // ── Routines ─────────────────────────────────────────────────────────
        listRoutines: () => resolveUserId(db).then((uid) => getRoutinesByUser(db, uid)),
        createRoutine: (fields: Omit<NewRoutineFields, 'userId'>) => resolveUserId(db).then((uid) => createRoutine(db, { ...fields, userId: uid })),
        updateRoutine: (routine: Parameters<typeof updateRoutine>[1]) => updateRoutine(db, routine),
        removeRoutine: (routineId: string) => removeRoutine(db, routineId),
        pauseRoutine: async (routineId: string) => {
            const routine = await db.get('routines', routineId);
            if (!routine) {
                throw new Error(`Routine ${routineId} not found`);
            }
            return pauseRoutine(db, routine);
        },
        materializePendingNextActionRoutines: () => resolveUserId(db).then((uid) => materializePendingNextActionRoutines(db, uid)),
        generateCalendarItemsToHorizon: (routineId: string) =>
            resolveUserId(db).then(async (uid) => {
                const routine = await db.get('routines', routineId);
                if (!routine) {
                    throw new Error(`Routine ${routineId} not found`);
                }
                await generateCalendarItemsToHorizon(db, uid, routine);
            }),
        reconcileFutureItemsWithSchedule: (routineId: string) =>
            resolveUserId(db).then(async (uid) => {
                const routine = await db.get('routines', routineId);
                if (!routine) {
                    throw new Error(`Routine ${routineId} not found`);
                }
                await reconcileFutureItemsWithSchedule(db, uid, routine);
            }),

        // ── Sync controls ────────────────────────────────────────────────────
        // Wait for any fire-and-forget flush that a local write kicked off, then flush any
        // remaining ops. This guarantees ALL mutations are on the server when flush resolves.
        // Per owner, under that owner's session (inside the session gate): on a multi-account device
        // an unscoped flush can push while a sync pass has the cookie pivoted to the other account,
        // and the server's misroute guard rejects the batch. Single-account devices run it as-is.
        flush: async () => {
            await waitForPendingFlush();
            const ownerIds = [...new Set((await db.getAll('syncOperations')).map((op) => op.userId))];
            for (const userId of ownerIds) {
                await withAccountSession(db, userId, () => flushSyncQueue(db, { userIdFilter: userId }));
            }
        },
        // Pulls for every logged-in account on this device. Uses the orchestrator so each pass
        // pivots the active session before its pull — without that, only the active account gets
        // fresh data and other accounts' channels are silently missed.
        pull: () => syncAllLoggedInUsers(db),
        // Pull for the active account WITHOUT the flush the orchestrator runs first. Lets a spec
        // observe what a pull does to a row whose own edit is still queued (the orchestrator would
        // push that edit first, and its echo would mask the pull's own effect).
        pullOnly: async () => pullFromServer(db, await resolveUserId(db)),
        // Runs a spec's own session-cookie moves (multi-session set-active / revoke / sign-out)
        // under the same gate every sync pass holds while it pivots the cookie — a revoke landing
        // mid-pivot otherwise revokes the session the pass is about to restore, and the device
        // drops to /login.
        withSessionGate: <T>(task: () => Promise<T>) => withSessionGate(task),
        // Shrinks the gate's 10s hard timeout so a spec can hold a pass past it without waiting 10s
        // per queued task (every gated task behind a held one waits out its own timeout in turn).
        setSessionGateTimeoutMs: (ms: number) => setSessionGateTimeoutMs(ms),
        // Shrinks /sync/pull pages so a spec can page through a handful of ops instead of hundreds.
        setPullPageSize: (size: number) => setPullPageSize(size),
        // ── Replica check ────────────────────────────────────────────────────
        // The same run as Settings → "Check sync now": every account, pulled and checked now.
        checkSync: async () => {
            await checkReplicaNow(db);
            return Object.fromEntries((await getLoggedInUserIds(db)).map((userId) => [userId, replicaCheckStatusOf(userId)]));
        },
        // Shrinks the wait between the check's two looks (production: 8s) and before a pending check looks again.
        setReplicaCheckTimings: (timings: { settleMs?: number; pendingRetryMs?: number }) => setReplicaCheckTimings(timings),
        // Writes a row straight into a synced store with NO op — the way a sync bug leaves a device
        // differing from the server. `null` removes the row. For specs that then watch the check repair it.
        corruptRow: (store: EntityStoreName, entityId: string, row: Record<string, unknown> | null) => corruptRow(db, { store, entityId, row }),
        // The copies the check kept of rows it replaced, for the active account.
        replacedRows: () => resolveUserId(db).then(readReplacedRows),
        // Shrinks how long the app must be backgrounded before its data counts as unverified on return.
        setLongAwayMs: (ms: number) => setLongAwayMs(ms),
        // Closes the IndexedDB connection behind the app's back, the way Safari drops it in the background.
        simulateConnectionLoss: () => simulateConnectionLoss(db),
        // The production resolved-broadcast (same call auth.callback makes after an OAuth
        // re-login) — exposed so e2e can drive the real cross-tab clear path, not a hand-rolled
        // localStorage payload that could drift from the implementation.
        announceReauthResolved: (userId: string) => announceAccountReauthResolved(userId),

        // ── Device + notifications introspection (used by e2e specs) ─────────
        // Stable per-device UUID — exposed so e2e tests can correlate the deviceUsers join
        // collection on the server with the IDB-side state without poking IDB directly.
        getDeviceId: () => getOrCreateDeviceId(db),
        // Active account ID (Better Auth user id) — distinct from getActiveAccount which returns
        // the full StoredAccount. Convenient when the test only needs the user id.
        getActiveAccountId: async () => {
            const account = await readSettledActiveAccount(db);
            return account?.id ?? null;
        },
        // Server-side push registration status for this device — wraps /push/status.
        getPushStatus: async () => {
            const deviceId = await getOrCreateDeviceId(db);
            return getPushStatus(deviceId);
        },
        // Multi-account aggregated calendar bundles — used by Step 3 e2e specs to assert
        // that the unified picker enumerates calendars across every signed-in account.
        getAllSyncConfigs: () => getAllSyncConfigs(),

        // ── Multi-account sync introspection (Step 4) ──────────────────────────
        // Returns the set of userIds with an open SSE channel right now. Used by the
        // multi-account-sync e2e spec to assert the device opened one channel per account.
        sseChannelUserIds: () => getOpenSseUserIds(),
        // The subset whose channel has finished connecting (a broadcast before that is missed).
        sseConnectedUserIds: () => getConnectedSseUserIds(),

        // Test-only: drops every SSE channel without going offline, reproducing the state iOS
        // leaves a PWA in after freezing its web view (socket gone, app still "online"). The
        // pwa-resume-sync spec uses it to prove the resume trigger reconnects and re-syncs.
        closeSse: () => closeSseConnections(),

        // ── Reassign (Step 5) ──────────────────────────────────────────────────
        // Drives the cross-account move via /sync/reassign. Returns the discriminated server
        // response so e2e specs can assert ok/error branches without network introspection.
        reassign: (params: Parameters<typeof reassignEntity>[1]) => reassignEntity(db, params),

        // Test-only: simulates a calendar-linked item move via the dev /simulate-event-move
        // endpoint that stubs out Google Calendar. Used by the calendar-reassign e2e spec.
        simulateCalendarMove: async (body: {
            entityType: 'item';
            entityId: string;
            fromUserId: string;
            toUserId: string;
            targetCalendar: { integrationId: string; syncConfigId: string };
        }) => {
            const res = await fetch(`${API_SERVER}/dev/calendar/simulate-event-move`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            return res.json();
        },
    };

    (window as unknown as { __gtd: typeof gtd }).__gtd = gtd;

    console.info(
        '%c[GTD dev tools] window.__gtd ready',
        'color: #4caf50; font-weight: bold',
        '\n\nQuick reference:',
        '\n  __gtd.collect("Buy milk")              → inbox item',
        '\n  __gtd.listItems()                      → all items',
        '\n  __gtd.getItem(id)                      → one item by id, any owner',
        '\n  __gtd.flush()                          → push queue to server',
        '\n  __gtd.pull()                           → pull from server',
        '\n  __gtd.pullOnly()                       → pull for the active account, no flush first',
        '\n  __gtd.syncState()                      → device cursor + deviceId',
        '\n  __gtd.sseChannelUserIds()              → userIds with a live SSE channel',
        '\n  __gtd.sseConnectedUserIds()            → userIds whose SSE channel has connected',
        '\n  __gtd.closeSse()                       → drop SSE channels (simulates an OS freeze)',
        '\n  __gtd.queuedOps()                      → pending offline queue',
    );
}
