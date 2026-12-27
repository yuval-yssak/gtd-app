import type { Page } from '@playwright/test';
import type { NextActionFilters } from '../../client/src/db/itemHelpers';
import type { CalendarMeta, NextActionMeta, ReorderRequest, SomedayMaybeMeta, WaitingForMeta } from '../../client/src/db/itemMutations';
import type { ReplacedRow } from '../../client/src/db/replicaCheckStore';
import type { EntityStoreName } from '../../client/src/lib/entityStores';
import type { ReplicaCheckStatus } from '../../client/src/lib/replicaCheckStatus';
import type {
    StoredDeviceMeta,
    StoredItem,
    StoredItemBrief,
    StoredPerson,
    StoredReviewInbox,
    StoredRoutine,
    StoredSyncCursor,
    StoredWorkContext,
    SyncOperation,
} from '../../client/src/types/MyDB';
import { API_URL } from './env';

/**
 * Awaits the dev-tools harness on the given page. mountDevTools() runs after the async
 * `await openAppDB()` in main.tsx, so a `page.goto(<route>)` that resolves on the `load`
 * event can race the assignment to `window.__gtd`. Every gtd.* helper below funnels through
 * this guard via the Proxy at the bottom — call sites don't need to remember to wait.
 *
 * The 5s timeout is the default Playwright matches; if the harness still isn't there it's a
 * real bug (mountDevTools didn't run, e.g. wrong host/env) and we want a clear failure.
 */
async function waitForHarness(page: Page): Promise<void> {
    await page.waitForFunction(() => typeof (window as unknown as { __gtd?: unknown }).__gtd !== 'undefined');
}

/**
 * `page.evaluate` for inline `window.__gtd` access in a spec: the same harness wait as the Proxy
 * below, for code the Proxy cannot wrap. Matters after every full-page navigation (reload, the
 * sign-out redirect, an account switch): a bare evaluate there throws "Cannot read properties of
 * undefined", and an `expect.poll` callback that throws fails outright instead of retrying.
 */
export async function evaluateWithHarness<R, Arg>(page: Page, pageFunction: (arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>;
export async function evaluateWithHarness<R>(page: Page, pageFunction: () => R | Promise<R>): Promise<R>;
export async function evaluateWithHarness(page: Page, pageFunction: (arg: unknown) => unknown, arg?: unknown): Promise<unknown> {
    await waitForHarness(page);
    return page.evaluate(pageFunction, arg);
}

// Typed wrappers around window.__gtd.* that hide the page.evaluate() boilerplate.
// All functions accept a Page as the first argument and run the corresponding __gtd
// method in the browser context, returning a typed result.

const gtdImpl = {
    // ── List / query ─────────────────────────────────────────────────────────
    listItems: (page: Page): Promise<StoredItem[]> =>
        page.evaluate(() => (window as unknown as { __gtd: { listItems(): Promise<StoredItem[]> } }).__gtd.listItems()),

    getItem: (page: Page, itemId: string): Promise<StoredItem | undefined> =>
        page.evaluate((id) => (window as unknown as { __gtd: { getItem(id: string): Promise<StoredItem | undefined> } }).__gtd.getItem(id), itemId),

    listNextActions: (page: Page, filters: NextActionFilters = {}): Promise<StoredItem[]> =>
        page.evaluate(
            (f) =>
                (
                    window as unknown as {
                        __gtd: { listNextActions(f: NextActionFilters): Promise<StoredItem[]> };
                    }
                ).__gtd.listNextActions(f),
            filters,
        ),

    listCalendar: (page: Page): Promise<StoredItem[]> =>
        page.evaluate(() => (window as unknown as { __gtd: { listCalendar(): Promise<StoredItem[]> } }).__gtd.listCalendar()),

    listPeople: (page: Page): Promise<StoredPerson[]> =>
        page.evaluate(() => (window as unknown as { __gtd: { listPeople(): Promise<StoredPerson[]> } }).__gtd.listPeople()),

    listWorkContexts: (page: Page): Promise<StoredWorkContext[]> =>
        page.evaluate(() => (window as unknown as { __gtd: { listWorkContexts(): Promise<StoredWorkContext[]> } }).__gtd.listWorkContexts()),

    listRoutines: (page: Page): Promise<StoredRoutine[]> =>
        page.evaluate(() => (window as unknown as { __gtd: { listRoutines(): Promise<StoredRoutine[]> } }).__gtd.listRoutines()),

    listReviewInboxes: (page: Page): Promise<StoredReviewInbox[]> =>
        page.evaluate(() => (window as unknown as { __gtd: { listReviewInboxes(): Promise<StoredReviewInbox[]> } }).__gtd.listReviewInboxes()),

    // ── Collect ──────────────────────────────────────────────────────────────
    collect: (page: Page, title: string): Promise<StoredItem> =>
        page.evaluate((t) => (window as unknown as { __gtd: { collect(t: string): Promise<StoredItem> } }).__gtd.collect(t), title),

    // ── Clarify ──────────────────────────────────────────────────────────────
    clarifyToNextAction: (page: Page, item: StoredItem, meta: NextActionMeta = {}): Promise<StoredItem> =>
        page.evaluate(
            ([i, m]) =>
                (
                    window as unknown as {
                        __gtd: { clarifyToNextAction(i: StoredItem, m: NextActionMeta): Promise<StoredItem> };
                    }
                ).__gtd.clarifyToNextAction(i as StoredItem, m as NextActionMeta),
            [item, meta] as const,
        ),

    clarifyToCalendar: (page: Page, item: StoredItem, meta: CalendarMeta): Promise<StoredItem> =>
        page.evaluate(
            ([i, m]) =>
                (
                    window as unknown as {
                        __gtd: { clarifyToCalendar(i: StoredItem, m: CalendarMeta): Promise<StoredItem> };
                    }
                ).__gtd.clarifyToCalendar(i as StoredItem, m as CalendarMeta),
            [item, meta] as const,
        ),

    clarifyToWaitingFor: (page: Page, item: StoredItem, meta: WaitingForMeta): Promise<StoredItem> =>
        page.evaluate(
            ([i, m]) =>
                (
                    window as unknown as {
                        __gtd: { clarifyToWaitingFor(i: StoredItem, m: WaitingForMeta): Promise<StoredItem> };
                    }
                ).__gtd.clarifyToWaitingFor(i as StoredItem, m as WaitingForMeta),
            [item, meta] as const,
        ),

    clarifyToDone: (page: Page, item: StoredItem): Promise<StoredItem> =>
        page.evaluate(
            (i) =>
                (
                    window as unknown as {
                        __gtd: { clarifyToDone(i: StoredItem): Promise<StoredItem> };
                    }
                ).__gtd.clarifyToDone(i as StoredItem),
            item,
        ),

    clarifyToTrash: (page: Page, item: StoredItem): Promise<StoredItem> =>
        page.evaluate(
            (i) =>
                (
                    window as unknown as {
                        __gtd: { clarifyToTrash(i: StoredItem): Promise<StoredItem> };
                    }
                ).__gtd.clarifyToTrash(i as StoredItem),
            item,
        ),

    clarifyToInbox: (page: Page, item: StoredItem): Promise<StoredItem> =>
        page.evaluate(
            (i) =>
                (
                    window as unknown as {
                        __gtd: { clarifyToInbox(i: StoredItem): Promise<StoredItem> };
                    }
                ).__gtd.clarifyToInbox(i as StoredItem),
            item,
        ),

    clarifyToSomedayMaybe: (page: Page, item: StoredItem, meta: SomedayMaybeMeta = {}): Promise<StoredItem> =>
        page.evaluate(
            ([i, m]) =>
                (
                    window as unknown as {
                        __gtd: { clarifyToSomedayMaybe(i: StoredItem, m: SomedayMaybeMeta): Promise<StoredItem> };
                    }
                ).__gtd.clarifyToSomedayMaybe(i as StoredItem, m as SomedayMaybeMeta),
            [item, meta] as const,
        ),

    // ── Update / remove ──────────────────────────────────────────────────────
    updateItem: (page: Page, item: StoredItem): Promise<StoredItem> =>
        page.evaluate(
            (i) =>
                (
                    window as unknown as {
                        __gtd: { updateItem(i: StoredItem): Promise<StoredItem> };
                    }
                ).__gtd.updateItem(i as StoredItem),
            item,
        ),

    removeItem: (page: Page, itemId: string): Promise<void> =>
        page.evaluate((id) => (window as unknown as { __gtd: { removeItem(id: string): Promise<void> } }).__gtd.removeItem(id), itemId),

    /** Slows the app's items snapshot read by `ms` (a stand-in for a large account); 0 restores it. */
    setItemsReadDelay: (page: Page, ms: number): Promise<void> =>
        page.evaluate((delay) => (window as unknown as { __gtd: { setItemsReadDelay(d: number): void } }).__gtd.setItemsReadDelay(delay), ms),

    /** Programmatic reorder — the same `reorderItem` commit the drag gesture runs. */
    reorderItem: (page: Page, request: ReorderRequest): Promise<StoredItem | null> =>
        page.evaluate(
            (r) => (window as unknown as { __gtd: { reorderItem(r: ReorderRequest): Promise<StoredItem | null> } }).__gtd.reorderItem(r as ReorderRequest),
            request,
        ),

    // ── Item briefs ──────────────────────────────────────────────────────────
    getItemBrief: (page: Page, itemId: string): Promise<StoredItemBrief | undefined> =>
        page.evaluate(
            (id) => (window as unknown as { __gtd: { getItemBrief(id: string): Promise<StoredItemBrief | undefined> } }).__gtd.getItemBrief(id),
            itemId,
        ),

    setUserBrief: (page: Page, item: StoredItem, text: string): Promise<StoredItemBrief | null> =>
        page.evaluate(
            ([i, t]) =>
                (
                    window as unknown as {
                        __gtd: { setUserBrief(i: StoredItem, t: string): Promise<StoredItemBrief | null> };
                    }
                ).__gtd.setUserBrief(i as StoredItem, t as string),
            [item, text] as const,
        ),

    clearBrief: (page: Page, itemId: string): Promise<void> =>
        page.evaluate((id) => (window as unknown as { __gtd: { clearBrief(id: string): Promise<void> } }).__gtd.clearBrief(id), itemId),

    /**
     * Seeds the text-less brief row a server generation would deliver, hashed against the item's
     * current text so it renders as `declined`. Seeded rather than generated: `model` / `skipped`
     * rows are server-written only, and under `BRIEF_FAKE_MODEL=1` the fake model always returns
     * text, so generating can never produce one.
     */
    seedDeclinedBrief: (page: Page, item: StoredItem, origin: 'model' | 'skipped'): Promise<StoredItemBrief> =>
        page.evaluate(
            ([i, o]) =>
                (
                    window as unknown as {
                        __gtd: { seedDeclinedBrief(i: StoredItem, o: 'model' | 'skipped'): Promise<StoredItemBrief> };
                    }
                ).__gtd.seedDeclinedBrief(i as StoredItem, o as 'model' | 'skipped'),
            [item, origin] as const,
        ),

    // ── People ───────────────────────────────────────────────────────────────
    createPerson: (page: Page, fields: { name: string; email?: string; phone?: string }): Promise<StoredPerson> =>
        page.evaluate(
            (f) =>
                (
                    window as unknown as {
                        __gtd: { createPerson(f: { name: string; email?: string; phone?: string }): Promise<StoredPerson> };
                    }
                ).__gtd.createPerson(f),
            fields,
        ),

    // ── Work Contexts ────────────────────────────────────────────────────────
    createWorkContext: (page: Page, name: string): Promise<StoredWorkContext> =>
        page.evaluate(
            (n) =>
                (
                    window as unknown as {
                        __gtd: { createWorkContext(n: string): Promise<StoredWorkContext> };
                    }
                ).__gtd.createWorkContext(n),
            name,
        ),

    // ── Routines ─────────────────────────────────────────────────────────────
    createRoutine: (page: Page, fields: Omit<StoredRoutine, '_id' | 'userId' | 'createdTs' | 'updatedTs'>): Promise<StoredRoutine> =>
        page.evaluate(
            (f) =>
                (
                    window as unknown as {
                        __gtd: {
                            createRoutine(f: Omit<StoredRoutine, '_id' | 'userId' | 'createdTs' | 'updatedTs'>): Promise<StoredRoutine>;
                        };
                    }
                ).__gtd.createRoutine(f),
            fields,
        ),

    updateRoutine: (page: Page, routine: StoredRoutine): Promise<StoredRoutine> =>
        page.evaluate(
            (r) =>
                (
                    window as unknown as {
                        __gtd: { updateRoutine(r: StoredRoutine): Promise<StoredRoutine> };
                    }
                ).__gtd.updateRoutine(r as StoredRoutine),
            routine,
        ),

    removeRoutine: (page: Page, routineId: string): Promise<void> =>
        page.evaluate((id) => (window as unknown as { __gtd: { removeRoutine(id: string): Promise<void> } }).__gtd.removeRoutine(id), routineId),

    pauseRoutine: (page: Page, routineId: string): Promise<StoredRoutine> =>
        page.evaluate((id) => (window as unknown as { __gtd: { pauseRoutine(id: string): Promise<StoredRoutine> } }).__gtd.pauseRoutine(id), routineId),

    materializePendingNextActionRoutines: (page: Page): Promise<void> =>
        page.evaluate(() =>
            (
                window as unknown as {
                    __gtd: { materializePendingNextActionRoutines(): Promise<void> };
                }
            ).__gtd.materializePendingNextActionRoutines(),
        ),

    generateCalendarItemsToHorizon: (page: Page, routineId: string): Promise<void> =>
        page.evaluate(
            (id) =>
                (
                    window as unknown as {
                        __gtd: { generateCalendarItemsToHorizon(id: string): Promise<void> };
                    }
                ).__gtd.generateCalendarItemsToHorizon(id),
            routineId,
        ),

    reconcileFutureItemsWithSchedule: (page: Page, routineId: string): Promise<void> =>
        page.evaluate(
            (id) =>
                (
                    window as unknown as {
                        __gtd: { reconcileFutureItemsWithSchedule(id: string): Promise<void> };
                    }
                ).__gtd.reconcileFutureItemsWithSchedule(id),
            routineId,
        ),

    // ── Sync controls ────────────────────────────────────────────────────────
    flush: (page: Page): Promise<void> => page.evaluate(() => (window as unknown as { __gtd: { flush(): Promise<void> } }).__gtd.flush()),

    pull: (page: Page): Promise<void> => page.evaluate(() => (window as unknown as { __gtd: { pull(): Promise<void> } }).__gtd.pull()),

    /** Pull for the active account without the orchestrator's flush-first — see devTools `pullOnly`. */
    pullOnly: (page: Page): Promise<void> => page.evaluate(() => (window as unknown as { __gtd: { pullOnly(): Promise<void> } }).__gtd.pullOnly()),

    queuedOps: (page: Page): Promise<SyncOperation[]> =>
        page.evaluate(() => (window as unknown as { __gtd: { queuedOps(): Promise<SyncOperation[]> } }).__gtd.queuedOps()),

    // After the v3→v4 split, `syncState` returns the device singleton plus every per-user cursor row.
    // E2e specs use this to assert that each Better Auth account's pull cursor advances independently.
    syncState: (page: Page): Promise<{ deviceMeta: StoredDeviceMeta | undefined; syncCursors: StoredSyncCursor[] }> =>
        page.evaluate(() =>
            (
                window as unknown as {
                    __gtd: { syncState(): Promise<{ deviceMeta: StoredDeviceMeta | undefined; syncCursors: StoredSyncCursor[] }> };
                }
            ).__gtd.syncState(),
        ),

    // ── Server verification ──────────────────────────────────────────────────
    fetchBootstrap: (page: Page): Promise<{ items: StoredItem[]; routines: StoredRoutine[]; people: StoredPerson[]; workContexts: StoredWorkContext[] }> =>
        // Runs in the browser (the session cookie rides along), so the API URL is passed in.
        page.evaluate(async (apiUrl) => {
            // A bootstrap must name the account it reads — here, whichever one the session cookie points at.
            const session = (await (await fetch(`${apiUrl}/auth/get-session`, { credentials: 'include' })).json()) as { user: { id: string } };
            const res = await fetch(`${apiUrl}/sync/bootstrap?expectUserId=${encodeURIComponent(session.user.id)}`, { credentials: 'include' });
            if (!res.ok) {
                throw new Error(`bootstrap failed: ${res.status}`);
            }
            return res.json() as Promise<{
                items: StoredItem[];
                routines: StoredRoutine[];
                people: StoredPerson[];
                workContexts: StoredWorkContext[];
            }>;
        }, API_URL),

    // ── Device + notifications introspection (Step 1 multi-account work) ─────
    getDeviceId: (page: Page): Promise<string> => page.evaluate(() => (window as unknown as { __gtd: { getDeviceId(): Promise<string> } }).__gtd.getDeviceId()),

    /** Shrinks the ops per /sync/pull page (default PULL_PAGE_SIZE) — see devTools `setPullPageSize`. */
    setPullPageSize: (page: Page, size: number): Promise<void> =>
        page.evaluate((pageSize) => (window as unknown as { __gtd: { setPullPageSize(size: number): void } }).__gtd.setPullPageSize(pageSize), size),

    // ── Replica check (client/src/db/verifyReplica.ts) ───────────────────────
    /** Pulls and checks every account now, as Settings → "Check sync now" does; resolves with each account's status. */
    checkSync: (page: Page): Promise<Record<string, ReplicaCheckStatus>> =>
        page.evaluate(() => (window as unknown as { __gtd: { checkSync(): Promise<Record<string, ReplicaCheckStatus>> } }).__gtd.checkSync()),

    /** Shrinks the wait between the check's two looks (default 8s) and before a pending check looks again. */
    setReplicaCheckTimings: (page: Page, timings: { settleMs?: number; pendingRetryMs?: number }): Promise<void> =>
        page.evaluate(
            (t) =>
                (
                    window as unknown as { __gtd: { setReplicaCheckTimings(t: { settleMs?: number; pendingRetryMs?: number }): void } }
                ).__gtd.setReplicaCheckTimings(t),
            timings,
        ),

    /** Writes (or, with `null`, removes) a row with NO op — a device that differs from the server, as a sync bug leaves it. */
    corruptRow: (page: Page, store: EntityStoreName, entityId: string, row: object | null): Promise<void> =>
        page.evaluate(
            ([s, id, r]) =>
                (window as unknown as { __gtd: { corruptRow(s: EntityStoreName, id: string, r: object | null): Promise<void> } }).__gtd.corruptRow(s, id, r),
            [store, entityId, row] as const,
        ),

    /** The copies the check kept of rows it replaced, for the active account. */
    replacedRows: (page: Page): Promise<ReplacedRow[]> =>
        page.evaluate(() => (window as unknown as { __gtd: { replacedRows(): Promise<ReplacedRow[]> } }).__gtd.replacedRows()),

    /** Shrinks how long the page must be backgrounded before its data counts as unverified (default 5 min). */
    setLongAwayMs: (page: Page, ms: number): Promise<void> =>
        page.evaluate((thresholdMs) => (window as unknown as { __gtd: { setLongAwayMs(ms: number): void } }).__gtd.setLongAwayMs(thresholdMs), ms),
    /** Shrinks the page's session-gate timeout (default 10s) — see devTools `setSessionGateTimeoutMs`. */
    setSessionGateTimeoutMs: (page: Page, ms: number): Promise<void> =>
        page.evaluate(
            (timeoutMs) => (window as unknown as { __gtd: { setSessionGateTimeoutMs(ms: number): void } }).__gtd.setSessionGateTimeoutMs(timeoutMs),
            ms,
        ),

    getActiveAccountId: (page: Page): Promise<string | null> =>
        page.evaluate(() => (window as unknown as { __gtd: { getActiveAccountId(): Promise<string | null> } }).__gtd.getActiveAccountId()),

    /**
     * `getActiveAccountId` for an `expect.poll` spanning an account switch: the switch reloads the page,
     * and an evaluate caught by that reload reads as "not yet" (null) instead of failing the whole poll.
     */
    getActiveAccountIdAcrossReload: (page: Page): Promise<string | null> =>
        gtd.getActiveAccountId(page).catch((err: unknown) => {
            if (err instanceof Error && /Execution context was destroyed|navigating/.test(err.message)) {
                return null;
            }
            throw err;
        }),

    getPushStatus: (page: Page): Promise<{ registered: boolean }> =>
        page.evaluate(() => (window as unknown as { __gtd: { getPushStatus(): Promise<{ registered: boolean }> } }).__gtd.getPushStatus()),

    /**
     * Returns the userIds with an open SSE channel right now. The multi-account-sync spec asserts
     * the device opens one channel per signed-in account.
     */
    sseChannelUserIds: (page: Page): Promise<string[]> =>
        page.evaluate(() => (window as unknown as { __gtd: { sseChannelUserIds(): string[] } }).__gtd.sseChannelUserIds()),

    /**
     * The userIds whose SSE channel has finished connecting. A change another device makes before
     * then is never delivered live (opening a channel does not pull) — wait on this before one.
     */
    sseConnectedUserIds: (page: Page): Promise<string[]> =>
        page.evaluate(() => (window as unknown as { __gtd: { sseConnectedUserIds(): string[] } }).__gtd.sseConnectedUserIds()),

    // ── Reassign (Step 5) ────────────────────────────────────────────────────
    /** Calls /sync/reassign via the harness. Returns the discriminated server response. */
    reassign: (
        page: Page,
        params: {
            entityType: 'item' | 'routine' | 'person' | 'workContext';
            entityId: string;
            fromUserId: string;
            toUserId: string;
            targetCalendar?: { integrationId: string; syncConfigId: string };
            // Mirrors ReassignItemEditPatch / ReassignRoutineEditPatch on the client. Optional —
            // most reassign-only e2es leave both undefined; the cross-account edit specs use them.
            editPatch?: Record<string, unknown>;
            editRoutinePatch?: Record<string, unknown>;
        },
    ): Promise<{ ok: true; crossUserReferences?: { peopleIds?: string[]; workContextIds?: string[] } } | { ok: false; status: number; error: string }> =>
        page.evaluate(
            (p) =>
                (
                    window as unknown as {
                        __gtd: {
                            reassign(p: unknown): Promise<{ ok: true } | { ok: false; status: number; error: string }>;
                        };
                    }
                ).__gtd.reassign(p),
            params,
        ),

    /** Calls /dev/calendar/simulate-event-move so an e2e can move a calendar-linked item without the session-membership guard. */
    simulateCalendarMove: (
        page: Page,
        body: {
            entityType: 'item';
            entityId: string;
            fromUserId: string;
            toUserId: string;
            targetCalendar: { integrationId: string; syncConfigId: string };
            // Cross-account "edit + move" patch — mirrors ReassignItemEditPatch on the client.
            editPatch?: Record<string, unknown>;
        },
    ): Promise<{ ok: boolean; alreadyMoved?: boolean; error?: string }> =>
        page.evaluate(
            (b) =>
                (
                    window as unknown as {
                        __gtd: { simulateCalendarMove(b: unknown): Promise<{ ok: boolean; alreadyMoved?: boolean; error?: string }> };
                    }
                ).__gtd.simulateCalendarMove(b),
            body,
        ),

    /**
     * Returns the multi-account calendar bundles — wraps `GET /calendar/all-sync-configs`.
     * Used by the unified-view spec to assert the server returns one bundle per signed-in account.
     */
    getAllSyncConfigs: (
        page: Page,
    ): Promise<
        Array<{
            userId: string;
            accountEmail: string;
            integrations: Array<{ _id: string; syncConfigs: Array<{ _id: string; calendarId: string; displayName?: string }> }>;
        }>
    > =>
        page.evaluate(() =>
            (
                window as unknown as {
                    __gtd: {
                        getAllSyncConfigs(): Promise<
                            Array<{
                                userId: string;
                                accountEmail: string;
                                integrations: Array<{ _id: string; syncConfigs: Array<{ _id: string; calendarId: string; displayName?: string }> }>;
                            }>
                        >;
                    };
                }
            ).__gtd.getAllSyncConfigs(),
        ),
};

/**
 * Wraps every method on gtdImpl so the dev-tools harness is awaited before the page.evaluate
 * fires. Without this, helpers called shortly after page.goto() can race the async
 * mountDevTools() in main.tsx and see `window.__gtd === undefined`.
 */
export const gtd = new Proxy(gtdImpl, {
    get(target, prop) {
        const fn = (target as Record<string | symbol, unknown>)[prop];
        if (typeof fn !== 'function') {
            return fn;
        }
        return async (page: Page, ...rest: unknown[]) => {
            await waitForHarness(page);
            return (fn as (page: Page, ...args: unknown[]) => Promise<unknown>)(page, ...rest);
        };
    },
}) as typeof gtdImpl;
