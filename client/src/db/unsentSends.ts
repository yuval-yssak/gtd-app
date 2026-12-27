import type { IDBPDatabase } from 'idb';
import { HttpStatusError, SyncAuthError } from '../api/syncClient';
import { isAccountFlaggedForReauth, subscribeAccountReauth } from '../contexts/accountReauthEvents';
import { getSyncRecoveryState, subscribeSyncRecovery } from '../contexts/syncRecoveryStore';
import { isBrowserOffline } from '../lib/onlineStatus';
import type { MyDB } from '../types/MyDB';
import { getIntendedActiveAccount, isAccountOnDevice } from './accountHelpers';
import { isPivotAllowed, onPivotsEnded } from './activeAccountChoice';
import { handleDeadSessionGated, sendOwnAccountChanges, syncSingleUser } from './multiUserSync';
import { countQueuedOpsForUser, readQueuedOpsForUser } from './syncRecovery';

/**
 * THE RULE: while a page is open and online, an account on this device that has unsent changes has
 * a send scheduled.
 *
 * Every send — the one a local write triggers, a retry, the manual check's — goes through
 * `sendUnsentNow`, and every one ends in `settle`: changes still queued → a timer; none → no timer.
 * Why a send left changes behind does not matter to the rule (a pass in another tab had the
 * cookie, the flush lock was held, the server answered 503, a pass of this page outlived the
 * session gate…): the timer is set from the queue, not from the failure, so a new way to fail
 * cannot leave an edit with nobody due to send it.
 *
 * What the failure decides is only WHEN:
 *   - the steps below, growing, for anything that may pass by itself;
 *   - the slowest step at once for a queue the server refused (4xx): asking again changes nothing,
 *     and the API's daily request allowance is shared by everything the user does;
 *   - no timer where time does not help — offline, a dead session, a device the server forgot, a
 *     page reloading onto another account. Each of those has its own wake-up (`startUnsentSends`).
 *
 * In-memory and per page: a Service Worker has no page to keep a timer in (its Background Sync
 * retries by itself), and a page that starts looks at the queue once (`scheduleUnsentSends`).
 */
export const SEND_RETRY_STEPS_MS = [2_000, 5_000, 15_000, 60_000, 5 * 60_000, 15 * 60_000] as const;
const SLOWEST_STEP = SEND_RETRY_STEPS_MS.length - 1;

/**
 * The steps during which a send stands back for a sync pass in ANOTHER tab (which has the session
 * cookie on the account it is syncing): the first send and the retries 2 s and 7 s after it. The
 * one after takes the cookie back — a page that died mid-pass looks the same as one still syncing.
 */
const STEPS_YIELDING_TO_A_PASS_ELSEWHERE = 2;

/** A 4xx the server answered this queue with, and the change that was at its head: the refusal stands for as long as that one is queued. */
interface Refusal {
    status: number;
    headOpId: number | undefined;
}

interface AccountSchedule {
    /** Index into the steps of the next wait. */
    step: number;
    timer?: ReturnType<typeof setTimeout>;
    refusal?: Refusal;
}

const state: { db: IDBPDatabase<MyDB> | null; accounts: Map<string, AccountSchedule> } = { db: null, accounts: new Map() };

/** How this send relates to the ones before it. */
interface SendRequest {
    /** A timer's own send: the only kind that moves the account to the next, longer step. */
    isRetry?: boolean;
    /** Sent although the queue was refused (Settings → "Check sync now"): the user asked. */
    isForced?: boolean;
}

/**
 * Sends the account's unsent changes now and leaves a send scheduled if any remain. Rejects with
 * what the send failed on (a dead session excepted: that is handled here), for callers that report it.
 */
export async function sendUnsentNow(db: IDBPDatabase<MyDB>, userId: string, request: SendRequest = {}): Promise<void> {
    if (!request.isForced && !request.isRetry && (await isStillRefused(db, userId))) {
        // A refused queue is the timer's: an edit behind the refused change cannot go before it.
        return;
    }
    const known = state.accounts.get(userId);
    // An edit's own send asks nothing about the cookie: one request per edit, also while sends are
    // failing. The timer's send and the one the user asked for check it first, so what the server
    // answers them is about the changes and not about the route.
    const isVerified = request.isRetry === true || request.isForced === true;
    try {
        await sendOnce(db, userId, { verifiesCookie: isVerified, yieldsToPassElsewhere: (known?.step ?? 0) < STEPS_YIELDING_TO_A_PASS_ELSEWHERE });
    } catch (err) {
        await settle(db, userId, { ...request, failure: err, isVerified });
        await reportUnlessDeadSession(db, userId, err);
        return;
    }
    await settle(db, userId, { ...request, isVerified });
}

/**
 * Sync passes, the reconnect flush, the recovery dialog and the Service Worker send without telling
 * the schedule, so the refused change may be gone: the refusal is then forgotten, or it would hold
 * back edits that have nothing in front of them.
 */
async function isStillRefused(db: IDBPDatabase<MyDB>, userId: string): Promise<boolean> {
    const refusal = state.accounts.get(userId)?.refusal;
    if (!refusal) {
        return false;
    }
    if ((await headOpIdOf(db, userId)) === refusal.headOpId) {
        return true;
    }
    forget(userId);
    return false;
}

const headOpIdOf = async (db: IDBPDatabase<MyDB>, userId: string) => (await readQueuedOpsForUser(db, userId)).at(0)?.id;

/** One send, by the route the account needs: the user's own goes out under the cookie in place, another's under a pivot. */
async function sendOnce(db: IDBPDatabase<MyDB>, userId: string, attempt: Parameters<typeof sendOwnAccountChanges>[2]): Promise<void> {
    const isOwn = (await getIntendedActiveAccount(db))?.id === userId;
    await (isOwn ? sendOwnAccountChanges(db, userId, attempt) : syncSingleUser(db, userId));
}

async function reportUnlessDeadSession(db: IDBPDatabase<MyDB>, userId: string, err: unknown): Promise<void> {
    if (!(err instanceof SyncAuthError)) {
        throw err;
    }
    // 401 is ambiguous (expired vs deleted account) — the forced tombstone probe decides between
    // the reauth flag and evaporation, same as the orchestrator's own passes.
    await handleDeadSessionGated(db, userId);
}

interface SettledSend extends SendRequest {
    failure?: unknown;
    /** The cookie was checked right before the push, so a 4xx is about the changes and not the route. */
    isVerified: boolean;
}

const refusedStatusOf = ({ failure, isVerified }: SettledSend) =>
    isVerified && failure instanceof HttpStatusError && failure.status >= 400 && failure.status < 500 ? failure.status : undefined;

/** After every send: no changes left → nothing scheduled; changes left → exactly one timer, where a timer helps. */
async function settle(db: IDBPDatabase<MyDB>, userId: string, sent: SettledSend): Promise<void> {
    if ((await countQueuedOpsForUser(db, userId)) === 0) {
        forget(userId);
        return;
    }
    const refusedStatus = refusedStatusOf(sent);
    const newRefusal = refusedStatus === undefined ? undefined : { status: refusedStatus, headOpId: await headOpIdOf(db, userId) };
    // Read after the last wait: a second send settling meanwhile must not leave a timer nobody holds.
    const known = state.accounts.get(userId);
    if (known?.timer !== undefined && !newRefusal) {
        // A send beside the timer (an edit) failed: the timer stands, at the pace it had.
        return;
    }
    clearTimeout(known?.timer);
    const refusal = newRefusal ?? known?.refusal;
    const step = newRefusal ? SLOWEST_STEP : nextStep(known, sent);
    state.accounts.set(userId, { step, ...(refusal ? { refusal } : {}) });
    if (!(await isWaitingForSomethingElse(db, userId, sent.failure))) {
        arm(db, userId);
    }
}

/** A timer's own failed send moves on to the next step; a send beside the timer (an edit) leaves the pace alone. */
function nextStep(known: AccountSchedule | undefined, sent: SettledSend): number {
    if (!known) {
        return 0;
    }
    return sent.isRetry ? Math.min(known.step + 1, SLOWEST_STEP) : known.step;
}

/**
 * Time does not help these, so no timer runs; each has a wake-up in `startUnsentSends`:
 * offline → the `online` event; a dead session → the reauth store (sign-in); a device the server
 * forgot → the recovery store (the user's choice); a page reloading onto a picked account, or an
 * account that left → the next page.
 */
async function isWaitingForSomethingElse(db: IDBPDatabase<MyDB>, userId: string, failure?: unknown): Promise<boolean> {
    if (!state.db || isBrowserOffline() || !isPivotAllowed() || getSyncRecoveryState().phase !== 'idle') {
        return true;
    }
    return failure instanceof SyncAuthError || isAccountFlaggedForReauth(userId) || !(await isAccountOnDevice(db, userId));
}

function arm(db: IDBPDatabase<MyDB>, userId: string): void {
    const known = state.accounts.get(userId);
    // Never a second timer: two callers can both have found the account without one a moment ago.
    if (known && known.timer === undefined) {
        known.timer = setTimeout(() => void retry(db, userId), SEND_RETRY_STEPS_MS[known.step]);
    }
}

async function retry(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    const known = state.accounts.get(userId);
    if (known) {
        delete known.timer;
    }
    if (await isWaitingForSomethingElse(db, userId)) {
        return;
    }
    // Expected, and already scheduled again by the send itself; the queue's own channels report it.
    await sendUnsentNow(db, userId, { isRetry: true }).catch((err: unknown) => console.log('[unsent-sends] a scheduled send failed', { userId, err }));
}

function forget(userId: string): void {
    clearTimeout(state.accounts.get(userId)?.timer);
    state.accounts.delete(userId);
}

/** The status the server last refused this account's queue with (a 4xx on a push whose route was verified), if it did. */
export function unsentSendRefusalOf(userId: string): number | undefined {
    return state.accounts.get(userId)?.refusal?.status;
}

async function userIdsWithUnsentChanges(db: IDBPDatabase<MyDB>): Promise<string[]> {
    const queued = await db.getAll('syncOperations');
    return [...new Set(queued.map((op) => op.userId))];
}

/**
 * Looks at the queue and schedules a send for every account that has changes and no timer. Called
 * wherever something that was in the way may be gone: the page started, a sync pass ended, the
 * device came back online, an account signed in again, a recovery finished, a pick was withdrawn.
 */
export async function scheduleUnsentSends(db: IDBPDatabase<MyDB>): Promise<void> {
    const userIds = await userIdsWithUnsentChanges(db);
    // Sent by something other than the schedule: nothing is left to time, nor to call refused.
    [...state.accounts.keys()].filter((userId) => !userIds.includes(userId)).forEach(forget);
    await Promise.all(userIds.filter((userId) => state.accounts.get(userId)?.timer === undefined).map((userId) => scheduleFirstSend(db, userId)));
}

async function scheduleFirstSend(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    if (await isWaitingForSomethingElse(db, userId)) {
        return;
    }
    state.accounts.set(userId, state.accounts.get(userId) ?? { step: 0 });
    arm(db, userId);
}

/** Back online: what failed for want of a network starts again from the shortest step (a refused queue keeps its pace). */
function restartAfterReconnect(db: IDBPDatabase<MyDB>): Promise<void> {
    for (const [userId, known] of state.accounts) {
        if (known.refusal === undefined) {
            forget(userId);
        }
    }
    return scheduleUnsentSends(db);
}

/**
 * Turns the rule on for this page — the app calls it once; a Service Worker never does. Returns
 * the stop function. Until it is called, sends are made and nothing is scheduled.
 */
export function startUnsentSends(db: IDBPDatabase<MyDB>): () => void {
    state.db = db;
    const look = () => void scheduleUnsentSends(db).catch((err: unknown) => console.warn('[unsent-sends] could not read the queue', { err }));
    const onOnline = () => void restartAfterReconnect(db).catch((err: unknown) => console.warn('[unsent-sends] could not read the queue', { err }));
    const stops = [onPivotsEnded(look), subscribeAccountReauth(look), subscribeSyncRecovery(look)];
    globalThis.addEventListener?.('online', onOnline);
    look();
    return () => {
        globalThis.removeEventListener?.('online', onOnline);
        for (const stop of stops) {
            stop();
        }
        _resetUnsentSendsForTests();
    };
}

/** Test-only (and the stop function's): no timers, no memory, the rule off. */
export function _resetUnsentSendsForTests(): void {
    for (const userId of [...state.accounts.keys()]) {
        forget(userId);
    }
    state.db = null;
}
