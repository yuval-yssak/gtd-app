import dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import { fetchUserStatus } from '#api/accountApi';
import { BootstrapRequiredError, SyncAuthError } from '../api/syncClient';
import { clearAccountReauthAfterSuccessfulSync, dispatchAccountNeedsReauth, isAccountFlaggedForReauth } from '../contexts/accountReauthEvents';
import { enterCase2Recovery } from '../contexts/syncRecoveryStore';
import { authClient } from '../lib/authClient';
import { hasAtLeastOne } from '../lib/typeUtils';
import type { MyDB } from '../types/MyDB';
import {
    type ActiveAccountPivot,
    getActiveAccount,
    getIntendedActiveAccount,
    getLoggedInUserIds,
    isPassPivotingElsewhere,
    pivotActiveAccount,
    setActiveAccount,
} from './accountHelpers';
import { accountToRestore, isPivotAllowed, isPivotInFlight, whilePivoting } from './activeAccountChoice';
import { evaporateUserAndRecover } from './evaporateUser';
import { bootstrapFromServerUnguarded, flushSyncQueue, pullFromServer, withSessionGate } from './syncHelpers';
import { countQueuedOpsForUser, isDeviceUnregistered, recoverFromBootstrapRequiredUnderGate } from './syncRecovery';

/** The auth server answered with an error rather than an answer: treat as unreachable, retry later. */
class AuthServerUnreachableError extends Error {
    constructor(call: string, status: number) {
        super(`[multi-sync] ${call} answered ${status}`);
        this.name = 'AuthServerUnreachableError';
    }
}

/** Optional callbacks: what the caller wants to learn, or decide, about each account's pass. */
export interface SyncAllLoggedInUsersOptions {
    /** Called once per pass after pull settles, with the userId being synced. */
    onUserSynced?: (userId: string) => Promise<void> | void;
    /**
     * Called for every logged-in account the server reports as deleted (tombstoned): before the
     * loop for accounts the pre-loop probe caught (they are not synced), and after the loop — once
     * the user's real active session is restored — for accounts whose dead session turned out to be
     * a deletion mid-pass. Returns whether a full-page navigation was scheduled (the active account
     * went away). Defaults to `evaporateUserAndRecover`; injectable so tests can observe the
     * decision without the default's `window.location` navigation.
     */
    onUserDeleted?: OnUserDeleted;
}

type OnUserDeleted = (userId: string) => Promise<{ navigated: boolean }>;

/**
 * Minimum gap between two tombstone probes for the same account. The sync pass runs on boot,
 * online, resume, SW push and catch-up — and every probe is a billed request through the Cloudflare
 * Worker in front of the API, whose free-tier daily cap this project has hit before. A deletion is
 * rare and a live device learns of it over SSE anyway, so a 10-minute probe cadence costs nothing
 * in practice; the one case that must not wait is a `SyncAuthError` (see `syncOneUser`), where the
 * probe is forced because "401" is exactly the ambiguous signal the tombstone exists to resolve.
 */
const USER_STATUS_PROBE_INTERVAL_MS = 10 * 60_000;
const lastProbedMs = new Map<string, number>();

/** Test-only: forget every probe timestamp so a spec starts from a cold throttle. */
export function resetUserStatusProbeThrottleForTests(): void {
    lastProbedMs.clear();
}

/** Probes the tombstone endpoint, honouring the throttle unless `force` is set. `undefined` ⇒ throttled, nothing asked. */
async function probeUserStatus(userId: string, force: boolean): Promise<'active' | 'deleted' | 'unknown' | undefined> {
    const now = dayjs().valueOf();
    const last = lastProbedMs.get(userId);
    if (!force && last !== undefined && now - last < USER_STATUS_PROBE_INTERVAL_MS) {
        return undefined;
    }
    const { status } = await fetchUserStatus(userId);
    // Only `active` starts the window. `unknown` (offline boot, 429, 5xx, timeout) must not burn it,
    // or the `online` pass that follows an offline boot would skip the real probe. `deleted` is
    // terminal and must stay re-askable — it also CLEARS a window an earlier `active` answer opened
    // (the pre-loop probe runs before the pass whose 401 forces the re-probe): if the evaporation
    // it triggers is lost (a later pass in the same loop throws before the post-restore evaporation
    // runs), the next pre-loop probe has to find it again instead of hiding the account for 10
    // minutes with no reauth flag either.
    if (status === 'active') {
        lastProbedMs.set(userId, now);
    } else if (status === 'deleted') {
        lastProbedMs.delete(userId);
    }
    return status;
}

/** The evaporation hook callers get when they inject none: the ungated wipe + recovery (the orchestrator holds the gate). */
function resolveOnUserDeleted(db: IDBPDatabase<MyDB>, options: SyncAllLoggedInUsersOptions): OnUserDeleted {
    return options.onUserDeleted ?? ((userId) => evaporateUserAndRecover(db, userId));
}

interface DeviceSession {
    sessionToken: string;
    userId: string;
}

/**
 * Runs a per-user sync pass for every logged-in account on this device. Before the loop, every
 * account is checked against the unauthenticated tombstone endpoint (throttled per account — see
 * `USER_STATUS_PROBE_INTERVAL_MS`): an account deleted server-side is evaporated (`onUserDeleted`)
 * and skipped — this is the year-offline path, where the session cookie is long dead and a 401
 * alone could not tell "expired" from "deleted". `active` and `unknown` (endpoint unreachable /
 * rate-limited) proceed as today — fail-open by design. When the evaporated account was the active
 * one a reload is already scheduled, so the pass returns without touching the survivors.
 *
 * Each pass:
 *   1. pivots `multiSession.setActive` to that account so the server reads the right session,
 *   2. flushes the queued ops scoped to that user,
 *   3. pulls (or bootstraps on first run) under that session,
 *   4. invokes `onUserSynced` so the caller knows this account's pass really synced.
 *
 * The loop is strictly serialized — concurrent active-session swaps would race the cookie write,
 * leaving the server reading the wrong session for at least one of the passes.
 *
 * The user's previously-active session is restored after the passes (`.finally`), even when a
 * per-user pass throws. Accounts whose dead session turned out to be a deletion are evaporated
 * only after that restore.
 *
 * Resolves `{ navigated: true }` when an evaporation scheduled a full-page navigation — the caller
 * must then stop (anything it does afterwards, e.g. another `location.href` write, would race or
 * override the reload).
 */
export async function syncAllLoggedInUsers(db: IDBPDatabase<MyDB>, options: SyncAllLoggedInUsersOptions = {}): Promise<{ navigated: boolean }> {
    // The whole loop pivots the active Better Auth session multiple times, so it must serialize
    // against every other pivot. (Pulls outside it need no gate: they name their account.)
    return withSessionGate(async () => {
        const loggedInUserIds = await getLoggedInUserIds(db);
        if (!loggedInUserIds.length) {
            return { navigated: false };
        }
        const resolvedOptions = { ...options, onUserDeleted: resolveOnUserDeleted(db, options) };
        const { survivors, navigated } = await evaporateDeletedUsers(loggedInUserIds, resolvedOptions.onUserDeleted);
        if (navigated || !hasAtLeastOne(survivors)) {
            return { navigated };
        }
        const sessions = await loadDeviceSessionsByUserId();
        const pass: SyncPass = { sessions, startingUserId: await readStartingUserId(db), totalUsers: survivors.length, options: resolvedOptions };
        const deletedMidPass = await whilePivoting(pass.startingUserId, () => syncSurvivors(db, survivors, pass).finally(() => restoreActiveAccount(db, pass)));
        // Evaporate only AFTER the restore: inside a pass, IDB's activeAccount points at the account
        // being synced, so an evaporation there would read `wasActive` for the wrong account, pivot
        // to an arbitrary survivor and reload a tab that had nothing to do with the deletion.
        return { navigated: await evaporateEach(deletedMidPass, resolvedOptions.onUserDeleted) };
    });
}

/** Runs every survivor's pass in order and returns the accounts whose dead session turned out to be a deletion. */
async function syncSurvivors(db: IDBPDatabase<MyDB>, survivors: string[], pass: SyncPass) {
    const outcomes = await mapSequentially(survivors, async (userId) => ({
        userId,
        outcome: await syncOneUser(db, userId, pass),
    }));
    return outcomes.filter(({ outcome }) => outcome === 'deleted').map(({ userId }) => userId);
}

/** Sequential async map — passes pivot the shared session cookie, so they must never overlap. */
async function mapSequentially<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = [];
    for (const item of items) {
        results.push(await fn(item));
    }
    return results;
}

/**
 * Probes the tombstone endpoint for every account (throttled) and evaporates the deleted ones.
 * Returns the ids still worth syncing, plus whether an evaporation scheduled a reload. The probes
 * run in parallel (one cheap unauthenticated GET each) so a multi-account device pays one
 * round-trip, not N.
 */
async function evaporateDeletedUsers(userIds: string[], onUserDeleted: OnUserDeleted): Promise<{ survivors: string[]; navigated: boolean }> {
    const statuses = await Promise.all(userIds.map(async (userId) => ({ userId, status: await probeUserStatus(userId, false) })));
    const deleted = statuses.filter(({ status }) => status === 'deleted').map(({ userId }) => userId);
    if (hasAtLeastOne(deleted)) {
        console.warn(`[multi-sync] account(s) deleted server-side — evaporating local data: ${deleted.join(', ')}`);
    }
    const navigated = await evaporateEach(deleted, onUserDeleted);
    return { survivors: statuses.filter(({ status }) => status !== 'deleted').map(({ userId }) => userId), navigated };
}

/**
 * Sequential on purpose — each evaporation may pivot the active account, which must not interleave.
 * Stops at the first evaporation that scheduled a reload: the page is going away, and the remaining
 * deleted accounts are caught by the next boot's probe.
 */
async function evaporateEach(userIds: string[], onUserDeleted: OnUserDeleted): Promise<boolean> {
    for (const userId of userIds) {
        if ((await onUserDeleted(userId)).navigated) {
            return true;
        }
    }
    return false;
}

/**
 * Pivot, flush, pull, and restore for a single user. Used by the SSE handler when a non-active
 * channel fires — running the full orchestrator there would re-sync every account and run every
 * calendar integration on every event, multiplying network round-trips for no benefit. This helper
 * does just the targeted work and restores the prior active session afterwards.
 *
 * Acquires the session gate, so it serializes correctly against other pulls and `syncAllLoggedInUsers`.
 *
 * **Requires** a Better Auth multi-session entry for `userId` — that's the only signal that a
 * cookie pivot is even possible. Without it we'd authenticate as whoever the cookie currently
 * points at and silently attribute that user's data to `userId`'s cursor. Throws if no entry
 * exists; the SSE channel for a session-less user shouldn't fire in the first place.
 */
export async function syncSingleUser(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    return withSessionGate(async () => {
        const sessions = await loadDeviceSessionsByUserId();
        if (!sessions.has(userId)) {
            throw new Error(
                `syncSingleUser: no Better Auth multi-session entry for ${userId} — cannot pivot the cookie, refusing to pull under the wrong session`,
            );
        }
        // totalUsers > 1 wouldn't matter here because we've already verified the session entry
        // exists — `syncOneUser` will take the pivot branch unconditionally. We pass 2 to
        // signal "multi-user device" so the no-pivot fallback in `syncOneUser` is unreachable
        // by construction (defense-in-depth against future refactors).
        const pass: SyncPass = { sessions, startingUserId: await readStartingUserId(db), totalUsers: 2, options: {} };
        const outcome = await whilePivoting(pass.startingUserId, () => syncOneUser(db, userId, pass).finally(() => restoreActiveAccount(db, pass)));
        // After the restore, for the same reason as in syncAllLoggedInUsers: the pass left IDB's
        // activeAccount on `userId`, which is not necessarily the account the user chose.
        if (outcome === 'deleted') {
            await evaporateEach([userId], resolveOnUserDeleted(db, {}));
        }
    });
}

/**
 * Runs `task` with the Better Auth active session pivoted to `userId`, then restores the previously
 * active session. Use this around any API call that the server scopes to `c.get('session').user.id`
 * but that targets a SPECIFIC account's resource — e.g. the calendar-integration endpoints. Without
 * the pivot, multi-session lets the ambient cookie point at a different signed-in account than the
 * one the app is managing, so the request resolves under the wrong user (404 on the target's
 * integration). Mirrors the sync orchestrator's pivot/restore, under the same session gate so it
 * serializes against pulls and `syncAllLoggedInUsers`.
 *
 * Single-account device (no multi-session entry, only the primary cookie): no pivot needed — the
 * cookie already authenticates as this user — so the task runs as-is.
 */
export async function withAccountSession<T>(db: IDBPDatabase<MyDB>, userId: string, task: () => Promise<T>): Promise<T> {
    return withSessionGate(async () => {
        const sessions = await loadDeviceSessionsByUserId();
        const target = sessions.get(userId);
        if (!target) {
            // No multi-session entry: either a single-account device (primary cookie already this
            // user) or a session-less flow. Run without a pivot — pivoting is impossible and, on a
            // single-account device, unnecessary.
            if (sessions.size > 0) {
                console.warn(`[withAccountSession] no multi-session entry for ${userId} on a multi-account device — running under the ambient session`);
            }
            return task();
        }
        const pivot: AccountPivot = { sessions, startingUserId: await readStartingUserId(db) };
        return whilePivoting(pivot.startingUserId, async () => {
            try {
                await authClient.multiSession.setActive({ sessionToken: target.sessionToken });
                // Skipped once the user has picked an account: the cookie alone then serves the task.
                await pivotActiveAccountForPass(db, { toUserId: userId, fromUserId: pivot.startingUserId });
                return await task();
            } finally {
                await restoreActiveAccount(db, pivot);
            }
        });
    });
}

/**
 * Converges the server-side Better Auth active-session cookie onto IDB's `activeAccount` — IDB is
 * the user's intent (the offline-capable account switch writes ONLY IDB and reloads; see
 * `useAccounts.switchToAccount`). Called by the connection supervisor (before the first
 * `syncAndRefresh`) and from the online-transition path BEFORE the unscoped `flushSyncQueue` —
 * that ordering closes two windows where the drifted cookie caused misattribution: a Service
 * Worker push-driven flush authenticating as the previous account, and the online flush 400-ing
 * on the misroute guard.
 *
 * Alignment already correct → no-op (one cheap getSession call). Misaligned → pivot the cookie
 * via `multiSession.setActive` to match IDB. No session for the IDB-active account at all →
 * dispatch the reauth signal so the user gets the dialog/banner instead of silent stale data.
 * The sync orchestrator's `restorePreviouslyActiveSession` already converges the cookie on every
 * pass — this is a deterministic front-runner.
 *
 * Resolves true once the cookie is settled (aligned, nothing to align, or the account needs a fresh
 * sign-in — which no retry fixes), false when the server could not be reached (offline, a hang, an
 * error answer), so the connection supervisor tries again.
 */
export async function reconcileActiveSessionCookie(db: IDBPDatabase<MyDB>): Promise<boolean> {
    return withSessionGate(async () => {
        const active = await getActiveAccount(db);
        if (!active) {
            return true;
        }
        try {
            await pivotCookieToAccount(active.id);
            return true;
        } catch (err) {
            // Expected on a spotty network, not a failure: the supervisor retries, going online re-runs it.
            console.log('[multi-sync] reconcileActiveSessionCookie skipped (network unreachable)', { err });
            return false;
        }
    });
}

/** How one send of the user's own account treats the session cookie. */
export interface OwnAccountSend {
    /** Ask the server whose cookie it is — and put it back — before pushing. Costs a request, so not on the first send. */
    verifiesCookie: boolean;
    /** Send nothing while a pass in another tab has the cookie on the account it is syncing. */
    yieldsToPassElsewhere: boolean;
}

/**
 * Sends the queued changes of the account the user is on, under the cookie in place. Not
 * `syncSingleUser`: that pivots through the device's session list, and a device with one account
 * has no entry there (only the primary cookie).
 *
 * Behind the session gate: a pass of this page holds it while the cookie is on another account.
 * Once through, it sends only if the cookie can be the account's:
 *   - not while a pass is still pivoting (one that outlived the gate's timeout, or one in another
 *     tab): pushing under its cookie is refused, and moving the cookie would break that pass;
 *   - not when the account is no longer the one the user is on, or has left the device, while this
 *     waited;
 *   - after a pass it waited for, the cookie is checked first: a pass restores it best-effort.
 * Whatever it leaves queued is sent by the schedule in `unsentSends.ts`.
 */
export function sendOwnAccountChanges(db: IDBPDatabase<MyDB>, userId: string, send: OwnAccountSend): Promise<void> {
    const waitsForPass = isPivotInFlight();
    return withSessionGate(async () => {
        if (isPivotInFlight() || (send.yieldsToPassElsewhere && (await isPassPivotingElsewhere(db)))) {
            return;
        }
        if ((await getIntendedActiveAccount(db))?.id !== userId) {
            return;
        }
        if (send.verifiesCookie || waitsForPass) {
            await pivotCookieToAccount(userId);
        }
        await flushSyncQueue(db, { userIdFilter: userId });
    });
}

/** The probe-compare-pivot chain of the cookie reconcile. Caller holds the session gate. */
async function pivotCookieToAccount(activeUserId: string): Promise<void> {
    const { data: session, error } = await authClient.getSession();
    if (error) {
        throw new AuthServerUnreachableError('getSession', error.status);
    }
    if (session?.user.id === activeUserId) {
        return;
    }
    const sessions = await loadDeviceSessionsByUserId();
    const target = sessions.get(activeUserId);
    if (!target) {
        // The IDB-active account has no live Better Auth session on this device (expired or
        // revoked). Cached data still renders; surface the non-silent reauth affordance.
        dispatchAccountNeedsReauth(activeUserId);
        return;
    }
    await authClient.multiSession.setActive({ sessionToken: target.sessionToken });
}

/**
 * Defensive single re-fetch of the device session list to re-resolve a user that was missing from
 * the boot-time snapshot. Covers the stale-snapshot sub-case where a login completed in another tab
 * after `syncAllLoggedInUsers` captured `sessions`. Best-effort — a failed refresh returns undefined
 * so the caller falls through to the skip-and-signal path.
 */
async function refreshSessionForUser(userId: string): Promise<DeviceSession | undefined> {
    try {
        const refreshed = await loadDeviceSessionsByUserId();
        return refreshed.get(userId);
    } catch {
        return undefined;
    }
}

/** Reads every device session and indexes it by user id so the orchestrator can pivot in O(1). */
async function loadDeviceSessionsByUserId(): Promise<Map<string, DeviceSession>> {
    const { data: sessions, error } = await authClient.multiSession.listDeviceSessions();
    // An error answer (a Cloudflare 5xx, an auth-server failure) says nothing about which sessions
    // exist; read as an empty list, it made a working login look signed out.
    if (error) {
        throw new AuthServerUnreachableError('listDeviceSessions', error.status);
    }
    const map = new Map<string, DeviceSession>();
    for (const s of sessions ?? []) {
        map.set(s.user.id, { sessionToken: s.session.token, userId: s.user.id });
    }
    return map;
}

/**
 * One pass of the orchestrator. Pivots the active session when a multi-session entry exists for
 * this user, then runs flush + pull + the caller-supplied per-user hook.
 *
 * When no multi-session entry exists for `userId`:
 * - **Single-user device** (one entry in `userIds` total): proceed without a pivot. The dev-login
 *   bypass and single-account flows only carry the primary `better-auth.session_token` cookie, so
 *   `listDeviceSessions()` returns empty — but the cookie already authenticates as this user.
 * - **Multi-user device** (more than one entry): re-fetch the session list once (the boot-time
 *   snapshot can predate a login completed in another tab) and re-resolve. If now present, pivot
 *   and proceed. If still missing, skip with a warning and hand off to `probeDeadSession` — without
 *   a session token we'd authenticate as whoever the cookie points at and attribute their data to
 *   the wrong account.
 *
 * A 401 from the flush/pull themselves (the pivoted session cookie itself has expired — distinct
 * from the "no multi-session entry" case above, which is caught before any request is made) takes
 * the same `probeDeadSession` path: a forced tombstone probe, because a deleted account's session
 * vanishes / 401s exactly like an expired one and only the probe can tell them apart. Deleted →
 * reported as `'deleted'` for the caller to evaporate once the active session is restored; otherwise
 * flag this user for reauth and skip, so a stale cookie for one account doesn't abort the whole loop
 * or spin retrying against a dead session.
 */
async function syncOneUser(db: IDBPDatabase<MyDB>, userId: string, pass: SyncPass): Promise<'synced' | 'skipped' | 'deleted'> {
    if (!isPivotAllowed()) {
        // The user picked an account and the page is reloading onto it: syncing on would pivot IDB over the pick.
        return 'skipped';
    }
    const session = pass.sessions.get(userId) ?? (pass.totalUsers > 1 ? await refreshSessionForUser(userId) : undefined);
    if (!session && pass.totalUsers > 1) {
        console.warn(`[multi-sync] no multi-session entry for ${userId} on a multi-user device — skipping pass to avoid cross-user data corruption`);
        // A deleted account's session disappears from the device list too — probe before telling
        // the user to re-login to an account that no longer exists.
        return probeDeadSession(userId);
    }
    if (session) {
        await authClient.multiSession.setActive({ sessionToken: session.sessionToken });
    }
    // Single-user case: no cookie pivot is needed, but IDB active must still match so the downstream
    // session-match guard passes (it reads IDB's activeAccount).
    if (!(await pivotActiveAccountForPass(db, { toUserId: userId, fromUserId: pass.startingUserId }))) {
        return 'skipped';
    }
    // Snapshot BEFORE the pass: a success may only clear a reauth flag that predates it. A flag
    // raised mid-pass (SW relay, a concurrent failing path) reports a new failure and must survive.
    const wasFlaggedBeforePass = isAccountFlaggedForReauth(userId);
    try {
        // Probe-before-flush: a reaped device (server dropped its deviceSyncState row) with queued
        // offline ops must NOT auto-flush — the recovery dialog's push-vs-discard choice would be
        // moot once the ops are already on the server. The probe is skipped when the queue is empty
        // (flush is a no-op there; a reap surfaces as the pull's 409 → Case 1 instead). Also skipped
        // for an account with no cursor yet: it never bootstrapped on this device, so the server has
        // no row for it by design — that is not a reap, and pullOrBootstrap bootstraps it after the flush.
        const queuedOpCount = await countQueuedOpsForUser(db, userId);
        if (queuedOpCount > 0 && (await hasSyncCursor(db, userId)) && (await isDeviceUnregistered(db))) {
            console.warn(`[multi-sync] device unregistered server-side with ${queuedOpCount} queued ops for ${userId} — deferring to recovery dialog`);
            enterCase2Recovery(userId, queuedOpCount);
            return 'skipped';
        }
        await flushSyncQueue(db, { userIdFilter: userId });
        await pullOrBootstrap(db, userId);
        // Sync worked, so a pre-existing reauth flag for this user is stale (e.g. the re-login
        // happened in another tab and this tab missed the resolved broadcast) — clear it everywhere.
        if (wasFlaggedBeforePass) {
            clearAccountReauthAfterSuccessfulSync(userId);
        }
    } catch (err) {
        if (err instanceof SyncAuthError) {
            return probeDeadSession(userId);
        }
        if (err instanceof BootstrapRequiredError) {
            // Pull 409'd: this device was reaped and its cursor is worthless. We already hold the
            // session gate here, so the recovery routine uses the unguarded bootstrap internally.
            await recoverFromBootstrapRequiredUnderGate(db, userId);
            return 'skipped';
        }
        throw err;
    }
    if (pass.options.onUserSynced) {
        await pass.options.onUserSynced(userId);
    }
    return 'synced';
}

/**
 * The session for `userId` is unusable (401 mid-pass, or missing from the device's session list):
 * forced tombstone probe. `'deleted'` is only REPORTED here — the evaporation runs once the caller
 * has restored the user's real active session (see syncAllLoggedInUsers). Anything else flags the
 * account for reauth.
 */
async function probeDeadSession(userId: string): Promise<'skipped' | 'deleted'> {
    const status = await probeUserStatus(userId, true);
    if (status === 'deleted') {
        console.warn(`[multi-sync] account ${userId} has no usable session and is tombstoned`);
        return 'deleted';
    }
    console.warn(`[multi-sync] session for ${userId} is unusable — flagging for reauth`);
    dispatchAccountNeedsReauth(userId);
    return 'skipped';
}

/**
 * Gated entry for callers outside the orchestrator that hit a 401 for `userId` (the same-account
 * flush in `dispatchOpFlush`). No pivot happened, so a deletion can be evaporated right here. An
 * account already flagged for reauth is left alone: `dispatchOpFlush` runs once per queued op, and
 * re-probing on every op would burn the Cloudflare request cap — the orchestrator's next pre-loop
 * probe (throttled) still catches a deletion that happens after the flag.
 */
export function handleDeadSessionGated(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    return withSessionGate(async () => {
        if (isAccountFlaggedForReauth(userId)) {
            return;
        }
        if ((await probeDeadSession(userId)) === 'deleted') {
            await evaporateUserAndRecover(db, userId);
        }
    });
}

async function hasSyncCursor(db: IDBPDatabase<MyDB>, userId: string): Promise<boolean> {
    return (await db.get('syncCursors', userId)) !== undefined;
}

/**
 * Bootstraps when this (device, user) pair has never synced (no per-user cursor row); otherwise
 * does an incremental pull. Per-user cursors mean each Better Auth account on this device runs
 * its own bootstrap-or-pull decision — a brand-new account on an existing device still bootstraps
 * even though the device itself has been seen before.
 */
async function pullOrBootstrap(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    if (!(await hasSyncCursor(db, userId))) {
        // Unguarded — `syncAllLoggedInUsers` already holds the session gate. Calling the
        // gated version here would recurse and deadlock (the inner withSessionGate chains on the
        // outer's promise, which can't resolve until the inner completes).
        await bootstrapFromServerUnguarded(db, userId);
        return;
    }
    await pullFromServer(db, userId);
}

/** A run that pivots the active account away and back: the sessions it pivots with and the account it started on. */
interface AccountPivot {
    sessions: Map<string, DeviceSession>;
    startingUserId: string | undefined;
}

/** One run of the sync orchestrator over the device's accounts. */
interface SyncPass extends AccountPivot {
    totalUsers: number;
    options: SyncAllLoggedInUsersOptions;
}

/**
 * The account a pass starts on — the intended one, not the stored pointer: an earlier pass that
 * outlived the gate may still have IDB pivoted, and restoring that pivot would strand the device on
 * the account it was syncing.
 */
async function readStartingUserId(db: IDBPDatabase<MyDB>) {
    return (await getIntendedActiveAccount(db))?.id;
}

/**
 * Points IDB's active account at `userId` for the pass, unless the user has picked an account in
 * this page. The check and the write are issued back to back with no await between them (the write's
 * transaction opens before `pivotActiveAccount` first yields), so IDB orders this write before the
 * write of any pick recorded after the check. The account the pass started on is recorded with it,
 * for a page that dies before the restore (`recoverInterruptedPivot`).
 */
async function pivotActiveAccountForPass(db: IDBPDatabase<MyDB>, pivot: ActiveAccountPivot): Promise<boolean> {
    if (!isPivotAllowed()) {
        return false;
    }
    await pivotActiveAccount(db, pivot);
    return true;
}

/**
 * Restores the active account the user had before the orchestrator ran — or the one they picked
 * while it ran (`accountToRestore`): IDB always, the cookie best-effort. If the cookie pivot fails
 * (offline, or the session is gone) the cookie stays on whichever account ended the loop until
 * `reconcileActiveSessionCookie` re-aligns it to IDB.
 */
async function restoreActiveAccount(db: IDBPDatabase<MyDB>, pivot: AccountPivot): Promise<void> {
    const userId = await resolveAccountToRestore(db, pivot.startingUserId);
    await restorePreviouslyActiveSession(db, userId, userId ? pivot.sessions.get(userId) : undefined);
}

/** A pick of an account removed before the pass ended falls back to the account the pass started on. */
async function resolveAccountToRestore(db: IDBPDatabase<MyDB>, startingUserId: string | undefined) {
    const chosen = accountToRestore(startingUserId);
    const isChosenOnDevice = chosen !== undefined && (await db.get('accounts', chosen)) !== undefined;
    return isChosenOnDevice ? chosen : startingUserId;
}

async function restorePreviouslyActiveSession(
    db: IDBPDatabase<MyDB>,
    previousUserId: string | undefined,
    previouslyActiveSession: DeviceSession | undefined,
): Promise<void> {
    // An account removed while the pass ran (signed out, evaporated) is no one's choice any more;
    // restoring it would point the device at an account with no rows and no session.
    if (!previousUserId || !(await db.get('accounts', previousUserId))) {
        return;
    }
    // IDB first, unconditionally: it is the user's choice and needs no network. Restored only after
    // a successful cookie pivot, a dropped connection — or an account whose session is gone — left
    // the app on whichever account synced last: a silent account switch that persisted across reloads.
    await setActiveAccount(previousUserId, db);
    if (!previouslyActiveSession) {
        // Nothing to pivot back to: the pass's dead-session probe flags it for re-login; the next reconcile re-raises it.
        return;
    }
    try {
        await authClient.multiSession.setActive({ sessionToken: previouslyActiveSession.sessionToken });
    } catch (err) {
        console.warn('[multi-sync] failed to restore previously-active session', err);
    }
}
