import dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import { HttpStatusError, ReplicaCheckUnsupportedError, reportReplicaCheck, SessionUserMismatchError, SyncAuthError } from '#api/syncClient';
import { isNetworkFailure } from '../lib/networkFailure';
import { type ReplicaCheckFailureReason, setReplicaCheckStatus } from '../lib/replicaCheckStatus';
import { forgetReplicaMatch, hasReplicaMatched, markReplicaCheckUnsupported, markReplicaMatched } from '../lib/syncFreshness';
import type { MyDB } from '../types/MyDB';
import { getLoggedInUserIds } from './accountHelpers';
import { withCrossContextLock } from './crossContextLock';
import { getOrCreateDeviceId } from './deviceId';
import { onPullCompleted } from './pullCompleted';
import {
    dropReplicaCheckDataOfOtherUsers,
    expireReplacedRows,
    mayHoldReplicaCheckData,
    type ReplicaCheckOutcome,
    type ReplicaCheckState,
    readReplicaCheckState,
    wipeReplicaCheckData,
    writeReplicaCheckState,
} from './replicaCheckStore';
import { pullFromServer } from './syncHelpers';
import { countQueuedOpsForUser } from './syncRecovery';
import { sendUnsentNow, unsentSendRefusalOf } from './unsentSends';
import { isReplicaMatch, ledgerAfter, REPLICA_SETTLE_MS, type ReplicaCheckResult, verifyReplica } from './verifyReplica';

/**
 * When the replica check runs, and in which context.
 *
 *   - After a complete pull, in a window context: once per page load, then when the last check of
 *     the account — by ANY tab; the time is shared in the check's own database — is an hour old.
 *   - From Settings → "Check sync now", for every account, at once.
 *   - Never in the Service Worker: a push event has seconds, not the settle wait, and nobody is
 *     looking. It registers no listener (`startReplicaChecks` is called by the app only).
 *
 * One check per origin at a time (a Web Lock), so two tabs that load together do not both ask;
 * the second finds the first one's fresh result and adopts it.
 */

export const REPLICA_CHECK_LOCK = 'gtd-replica-verify';
export const REPLICA_CHECK_INTERVAL_MS = 60 * 60_000;
/** A result this fresh, written by another tab, stands for this tab's own first check. */
const ADOPT_WITHIN_MS = 60_000;
/** Differences still moving are looked at again this soon, this many times; then the hourly rhythm takes over. */
const PENDING_RETRY_MS = 60_000;
const PENDING_RETRIES_MAX = 3;
/** After a failure the next attempt waits this long, doubling per failure up to the regular interval. */
const FAILURE_RETRY_MS = 60_000;
/** Changes unsent this long are no longer ordinary offline work: the device cannot be checked, and someone must hear of it. */
export const QUEUE_STUCK_AFTER_HOURS = 24;

interface AccountSchedule {
    /** Epoch ms before which a pull does not start a check. */
    notBefore: number;
    hasCheckedThisStart: boolean;
    failures: number;
    pendingRetries: number;
    /** The server was told, in this page load, that the account's queue does not drain. */
    hasReportedStuckQueue?: boolean;
    running?: Promise<void> | undefined;
    retryTimer?: ReturnType<typeof setTimeout> | undefined;
}

// Per-context module state, mutated only through the functions below.
const schedules = new Map<string, AccountSchedule>();
const runner = { settleMs: REPLICA_SETTLE_MS, pendingRetryMs: PENDING_RETRY_MS, isUnsupported: false, hasTidiedThisStart: false };
const repairListeners = new Set<() => void>();
const REPAIRS_CHANNEL = 'gtd-replica-repairs';

function scheduleOf(userId: string): AccountSchedule {
    const existing = schedules.get(userId);
    if (existing) {
        return existing;
    }
    const created: AccountSchedule = { notBefore: 0, hasCheckedThisStart: false, failures: 0, pendingRetries: 0 };
    schedules.set(userId, created);
    return created;
}

/** Test and e2e-harness seam: the wait between the check's two looks, and before a pending check looks again. */
export function setReplicaCheckTimings(timings: { settleMs?: number; pendingRetryMs?: number }): void {
    Object.assign(runner, timings);
}

// ─── Telling the UI ─────────────────────────────────────────────────────────

/** Rows were replaced under the UI: every list read from IndexedDB is stale until re-read. */
export function onReplicaRepaired(listener: () => void): () => void {
    repairListeners.add(listener);
    return () => {
        repairListeners.delete(listener);
    };
}

function notifyRepairListeners(): void {
    for (const listener of repairListeners) {
        listener();
    }
}

/** This tab's lists, and — through the channel — every other tab's: they share the database that was repaired. */
function announceRepair(): void {
    notifyRepairListeners();
    if (typeof BroadcastChannel === 'undefined') {
        return;
    }
    const channel = new BroadcastChannel(REPAIRS_CHANNEL);
    channel.postMessage('repaired');
    channel.close();
}

function listenForRepairsElsewhere(): () => void {
    if (typeof BroadcastChannel === 'undefined') {
        return () => {};
    }
    const channel = new BroadcastChannel(REPAIRS_CHANNEL);
    channel.onmessage = notifyRepairListeners;
    return () => channel.close();
}

// ─── Recording a result ─────────────────────────────────────────────────────

type Concluded = Extract<ReplicaCheckResult, { outcome: ReplicaCheckOutcome }>;

/**
 * What is stored for other tabs. A repair that left rows uncompared is stored as `pending`: the
 * stored outcome is what another tab adopts as a match, and this one is not a match.
 */
const storedOutcomeOf = (result: Concluded): ReplicaCheckOutcome => (result.outcome === 'repaired' && !isReplicaMatch(result) ? 'pending' : result.outcome);

/** The stored outcomes that mean the device's fingerprint equalled the server's when the check ended. */
const isStoredMatch = (outcome: ReplicaCheckOutcome) => outcome === 'verified' || outcome === 'repaired';

function stateAfter(userId: string, previous: ReplicaCheckState | undefined, result: Concluded, now: string): ReplicaCheckState {
    const repairedRows = 'rows' in result ? result.rows.filter((row) => row.result === 'repaired') : [];
    const lastMatchedAt = isReplicaMatch(result) ? now : previous?.lastMatchedAt;
    return {
        userId,
        lastCheckedAt: now,
        lastOutcome: storedOutcomeOf(result),
        ...(lastMatchedAt === undefined ? {} : { lastMatchedAt }),
        rowsRepaired: (previous?.rowsRepaired ?? 0) + repairedRows.length,
        repairs: ledgerAfter(previous?.repairs ?? [], repairedRows, now),
    };
}

/** When a pull may next start a check, given how this one ended. */
function rescheduleAfter(db: IDBPDatabase<MyDB>, userId: string, outcome: ReplicaCheckOutcome): void {
    const schedule = scheduleOf(userId);
    schedule.hasCheckedThisStart = true;
    schedule.failures = 0;
    schedule.notBefore = dayjs().valueOf() + REPLICA_CHECK_INTERVAL_MS;
    if (outcome !== 'pending') {
        schedule.pendingRetries = 0;
        return;
    }
    if (schedule.pendingRetries >= PENDING_RETRIES_MAX) {
        return;
    }
    schedule.pendingRetries += 1;
    clearTimeout(schedule.retryTimer);
    // No pull may come for a long time on a quiet account, so the second look is timed, not awaited.
    schedule.retryTimer = setTimeout(() => void runCheck(db, userId, { isForced: true }), runner.pendingRetryMs);
}

/**
 * Stores the account's check state — unless the account left the device while the check ran: its
 * sign-out wiped the state, and a row written back now would have nothing left to remove it but
 * the next start's sweep. Looked at again after the write, for a sign-out that ran beside it.
 */
async function storeCheckState(db: IDBPDatabase<MyDB>, state: ReplicaCheckState): Promise<void> {
    const isOnDevice = async () => (await db.get('accounts', state.userId)) !== undefined;
    if (!(await isOnDevice())) {
        return;
    }
    await writeReplicaCheckState(state);
    if (!(await isOnDevice())) {
        await wipeReplicaCheckData(state.userId);
    }
}

async function recordConclusion(db: IDBPDatabase<MyDB>, userId: string, previous: ReplicaCheckState | undefined, result: Concluded): Promise<void> {
    const now = dayjs().toISOString();
    const state = stateAfter(userId, previous, result, now);
    await storeCheckState(db, state).catch((err: unknown) => console.warn('[replica-check] could not store the check state', { userId, err }));
    if (isReplicaMatch(result)) {
        markReplicaMatched(userId);
    } else {
        forgetReplicaMatch(userId);
    }
    const repaired = 'repaired' in result ? result.repaired : 0;
    setReplicaCheckStatus(userId, { phase: result.outcome, at: now, ...(repaired > 0 ? { repaired } : {}) });
    rescheduleAfter(db, userId, state.lastOutcome);
    if (repaired > 0) {
        console.log('[replica-check] repaired rows that differed from the server', { userId, outcome: result.outcome, repaired });
        announceRepair();
    }
}

/** Why a check did not complete — in the user's terms, and so that only the unexpected is an error. */
function failureReasonOf(err: unknown): ReplicaCheckFailureReason {
    if (err instanceof SyncAuthError || err instanceof SessionUserMismatchError) {
        return 'signedOut';
    }
    if (isNetworkFailure(err)) {
        return 'unreachable';
    }
    return err instanceof HttpStatusError ? 'serverError' : 'error';
}

function logFailure(userId: string, reason: ReplicaCheckFailureReason, err: unknown): void {
    if (reason === 'unreachable' || reason === 'signedOut') {
        // Offline, a dead session, an account signed out elsewhere: each has its own handling in
        // the sync pass. Here it only means "not checked this time".
        console.log('[replica-check] the check could not be completed', { userId, reason, err });
        return;
    }
    console.error('[replica-check] the check failed unexpectedly', { userId, err });
}

function recordFailure(userId: string, err: unknown): void {
    if (err instanceof ReplicaCheckUnsupportedError) {
        runner.isUnsupported = true;
        markReplicaCheckUnsupported();
        setReplicaCheckStatus(userId, { phase: 'unsupported', at: dayjs().toISOString() });
        // Expected against an older server: a note, not a warning.
        console.log('[replica-check] this server has no replica check; nothing is verified against it', { userId });
        return;
    }
    const schedule = scheduleOf(userId);
    schedule.notBefore = dayjs().valueOf() + Math.min(FAILURE_RETRY_MS * 2 ** schedule.failures, REPLICA_CHECK_INTERVAL_MS);
    schedule.failures += 1;
    const reason = failureReasonOf(err);
    setReplicaCheckStatus(userId, { phase: 'failed', at: dayjs().toISOString(), reason });
    logFailure(userId, reason, err);
}

// ─── A queue that does not drain ────────────────────────────────────────────

const isLongUnsent = (unsentSince: string) => dayjs().diff(dayjs(unsentSince), 'hour') >= QUEUE_STUCK_AFTER_HOURS;

/**
 * An account with unsent changes is not checked, which is right for minutes or hours offline — or
 * days: old is not stuck. A queue is stuck when the server REFUSED it: a push whose route was
 * verified was answered with a 4xx (`unsentSendRefusalOf`; a 401 is a sign-in matter and not one
 * of those). Offline, a 5xx, a dead session and "nothing has tried yet" are plain waiting. The
 * check sends nothing itself — the schedule in `unsentSends.ts` does, at its own pace. A stuck
 * queue a day old is told to the user in Settings, and to the server once per page load (it logs
 * once a day per device): a device that cannot be checked drifts unseen.
 */
const isStuck = (userId: string, unsentSince: string) => isLongUnsent(unsentSince) && unsentSendRefusalOf(userId) !== undefined;

async function recordUnsentChanges(db: IDBPDatabase<MyDB>, userId: string, unsentSince: string): Promise<void> {
    const stuck = isStuck(userId, unsentSince);
    setReplicaCheckStatus(userId, { phase: 'waitingForUnsent', at: dayjs().toISOString(), ...(stuck ? { stuckSince: unsentSince } : {}) });
    const schedule = scheduleOf(userId);
    if (!stuck || schedule.hasReportedStuckQueue) {
        return;
    }
    schedule.hasReportedStuckQueue = true;
    const account = { deviceId: await getOrCreateDeviceId(db), expectUserId: userId };
    await reportReplicaCheck(account, { outcome: 'blocked', rows: [], rowsOmitted: 0, oldestUnsentAt: unsentSince }).catch((err: unknown) => {
        schedule.hasReportedStuckQueue = false;
        console.log('[replica-check] could not tell the server that the queue does not drain', { userId, err });
    });
}

// ─── Running ────────────────────────────────────────────────────────────────

/** Another tab concluded a match moments ago: that result stands for this tab too. */
function isFreshMatch(state: ReplicaCheckState | undefined): state is ReplicaCheckState {
    return state !== undefined && isStoredMatch(state.lastOutcome) && dayjs().diff(dayjs(state.lastCheckedAt)) < ADOPT_WITHIN_MS;
}

function adopt(db: IDBPDatabase<MyDB>, userId: string, state: ReplicaCheckState): void {
    markReplicaMatched(userId);
    setReplicaCheckStatus(userId, { phase: 'verified', at: state.lastCheckedAt });
    rescheduleAfter(db, userId, 'verified');
}

/**
 * Once per page load: drops kept copies past their 30 days, and everything of accounts no longer
 * on the device. Run when the app starts — not only before a check — because the copies of an
 * account that signed out (or whose sign-out crashed half-way) have no check left to tidy them.
 */
export async function sweepKeptCopies(db: IDBPDatabase<MyDB>): Promise<void> {
    if (runner.hasTidiedThisStart) {
        return;
    }
    runner.hasTidiedThisStart = true;
    if (!(await mayHoldReplicaCheckData())) {
        return;
    }
    await expireReplacedRows(dayjs().toISOString());
    await dropReplicaCheckDataOfOtherUsers(await getLoggedInUserIds(db));
}

async function checkUnderLock(db: IDBPDatabase<MyDB>, userId: string, isForced: boolean): Promise<void> {
    await sweepKeptCopies(db).catch((err: unknown) => console.warn('[replica-check] could not tidy the kept copies', { err }));
    const previous = await readReplicaCheckState(userId).catch(() => undefined);
    if (!isForced && isFreshMatch(previous)) {
        adopt(db, userId, previous);
        return;
    }
    setReplicaCheckStatus(userId, { phase: 'checking' });
    const result = await verifyReplica(db, userId, { settleMs: runner.settleMs, ledger: previous?.repairs ?? [] });
    if (result.outcome === 'skipped') {
        // Nothing concluded: the next complete pull asks again.
        await (result.reason === 'unsentChanges' ? recordUnsentChanges(db, userId, result.unsentSince) : setReplicaCheckStatus(userId, { phase: 'idle' }));
        return;
    }
    await recordConclusion(db, userId, previous, result);
}

/**
 * The manual check's start: without the send, an account with unsent changes could never be
 * checked by hand. One send, also of a queue the server has refused — the user asked.
 */
async function sendThenPull(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    if ((await countQueuedOpsForUser(db, userId)) > 0) {
        // Expected while offline or signed out; the check that follows sees what is still queued.
        await sendUnsentNow(db, userId, { isForced: true }).catch((err: unknown) =>
            console.log('[replica-check] the unsent changes could not be sent', { userId, err }),
        );
    }
    await pullFromServer(db, userId);
}

interface CheckRequest {
    /** Run whatever the schedule and another tab's recent result say. */
    isForced: boolean;
    /** Send what is unsent and pull first, so the check starts from what the server has now (the manual check). */
    pullsFirst?: boolean;
}

function runCheck(db: IDBPDatabase<MyDB>, userId: string, { isForced, pullsFirst }: CheckRequest): Promise<void> {
    const schedule = scheduleOf(userId);
    if (schedule.running && !pullsFirst) {
        return schedule.running;
    }
    // A manual check queues behind a running one. Registered as running BEFORE its pull, so that
    // pull's own "completed" announcement does not start a second check.
    const running = (schedule.running ?? Promise.resolve())
        .then(() => (pullsFirst ? sendThenPull(db, userId) : undefined))
        .then(() => withCrossContextLock(REPLICA_CHECK_LOCK, () => checkUnderLock(db, userId, isForced)))
        .catch((err: unknown) => recordFailure(userId, err))
        .finally(() => {
            if (schedule.running === running) {
                schedule.running = undefined;
            }
        });
    schedule.running = running;
    return running;
}

/**
 * A complete pull just landed for `userId`: runs the check when one is due. Resolves when the
 * check (if any) has ended; never rejects.
 */
export function checkReplicaIfDue(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    const schedule = scheduleOf(userId);
    // The check's own fresh pull announces itself here too; a running check is not started twice.
    if (runner.isUnsupported || schedule.running || dayjs().valueOf() < schedule.notBefore) {
        return schedule.running ?? Promise.resolve();
    }
    return schedule.hasCheckedThisStart ? runCheckUnlessAnotherTabDid(db, userId) : runCheck(db, userId, { isForced: false });
}

/** The hourly turn: skipped when another tab's check of this account is younger than the interval. */
async function runCheckUnlessAnotherTabDid(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    const state = await readReplicaCheckState(userId).catch(() => undefined);
    const age = state ? dayjs().diff(dayjs(state.lastCheckedAt)) : Number.POSITIVE_INFINITY;
    if (age >= REPLICA_CHECK_INTERVAL_MS || !state) {
        return runCheck(db, userId, { isForced: true });
    }
    scheduleOf(userId).notBefore = dayjs(state.lastCheckedAt).valueOf() + REPLICA_CHECK_INTERVAL_MS;
    if (isStoredMatch(state.lastOutcome) && !hasReplicaMatched(userId)) {
        markReplicaMatched(userId);
    }
}

/**
 * Settings → "Check sync now": sends what is unsent, pulls and checks every account on the device, whatever the schedule
 * says — including against a server that answered "unsupported" earlier (it may have been upgraded).
 */
export async function checkReplicaNow(db: IDBPDatabase<MyDB>): Promise<void> {
    runner.isUnsupported = false;
    const userIds = await getLoggedInUserIds(db);
    await Promise.all(
        userIds.map((userId) => {
            setReplicaCheckStatus(userId, { phase: 'checking' });
            return runCheck(db, userId, { isForced: true, pullsFirst: true });
        }),
    );
}

/** Starts checking after complete pulls, in this context. Returns the function that stops it. */
export function startReplicaChecks(): () => void {
    const stopListeningToPulls = onPullCompleted((db, userId) => void checkReplicaIfDue(db, userId));
    const stopListeningToRepairs = listenForRepairsElsewhere();
    return () => {
        stopListeningToPulls();
        stopListeningToRepairs();
        // A pending check's timed second look must not fire into a context that stopped checking.
        for (const schedule of schedules.values()) {
            clearTimeout(schedule.retryTimer);
        }
    };
}

export function _resetReplicaCheckRunnerForTests(): void {
    for (const schedule of schedules.values()) {
        clearTimeout(schedule.retryTimer);
    }
    schedules.clear();
    repairListeners.clear();
    Object.assign(runner, { settleMs: REPLICA_SETTLE_MS, pendingRetryMs: PENDING_RETRY_MS, isUnsupported: false, hasTidiedThisStart: false });
}
