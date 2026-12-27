// THE RULE (db/unsentSends.ts): while a page is open and online, an account on this device that has
// unsent changes has a send scheduled. Each case below is one way a send leaves a change behind;
// what is asserted is the rule — the change goes out, by a timer nobody else had to start.
import dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));
vi.mock('#api/accountApi', async () => await import('../api/accountApi.mock.ts'));
vi.mock('../lib/authClient', () => ({
    authClient: { getSession: vi.fn(), multiSession: { setActive: vi.fn(), listDeviceSessions: vi.fn() } },
}));

// Loaded before anything that reaches it through the module graph (see announcedAccountSync.test.ts).
import '#api/accountApi';
import { fetchDeviceStatus, fetchSyncOps, HttpStatusError, pushSyncOps, SessionUserMismatchError, SyncAuthError } from '#api/syncClient';
import { clearAccountReauth, flagAccountNeedsReauth, resetAccountReauthStore } from '../contexts/accountReauthEvents';
import { resetSyncRecoveryStoreForTests, SYNC_RECOVERY_IDLE, setSyncRecoveryState } from '../contexts/syncRecoveryStore';
import { pivotActiveAccount, setActiveAccount } from '../db/accountHelpers';
import { recordAccountChoice, resetAccountChoicesForTests, whilePivoting, withdrawAccountChoice } from '../db/activeAccountChoice';
import { dispatchOpFlush } from '../db/dispatchOpFlush';
import { DEFAULT_SESSION_GATE_TIMEOUT_MS, flushSyncQueue, setSessionGateTimeoutMs, withSessionGate } from '../db/syncHelpers';
import { countQueuedOpsForUser } from '../db/syncRecovery';
import { _resetUnsentSendsForTests, SEND_RETRY_STEPS_MS, sendUnsentNow, startUnsentSends, unsentSendRefusalOf } from '../db/unsentSends';
import { authClient } from '../lib/authClient';
import type { MyDB, SyncOperation } from '../types/MyDB';
import { deferred } from './deferred';
import { openTestDB, seedAccountOnDevice } from './openTestDB';

const OWN = 'user-a';
const OTHER = 'user-b';
const [FIRST_WAIT, SECOND_WAIT, THIRD_WAIT] = SEND_RETRY_STEPS_MS;
const SLOWEST_WAIT = Math.max(...SEND_RETRY_STEPS_MS);

let db: IDBPDatabase<MyDB>;

/**
 * The server as these tests need it: one session cookie shared by every tab, sessions for the
 * accounts signed in, and a push that is refused — like the real misroute guard — when the cookie
 * is not the account the ops belong to.
 */
const server = {
    cookie: OWN,
    sessions: [OWN, OTHER],
    /** The account each accepted push was stored under. */
    pushed: [] as string[],
    /** Answers every push with this instead, while set. */
    pushFailure: undefined as Error | undefined,
    pushRequests: 0,
};

function installServer() {
    Object.assign(server, { cookie: OWN, sessions: [OWN, OTHER], pushed: [], pushFailure: undefined, pushRequests: 0 });
    vi.mocked(authClient.getSession).mockImplementation(async () => ({ data: { user: { id: server.cookie } } }) as never);
    vi.mocked(authClient.multiSession.listDeviceSessions).mockImplementation(
        async () => ({ data: server.sessions.map((id) => ({ user: { id }, session: { token: `token-${id}` } })) }) as never,
    );
    vi.mocked(authClient.multiSession.setActive).mockImplementation((async ({ sessionToken }: { sessionToken: string }) => {
        server.cookie = sessionToken.replace('token-', '');
    }) as never);
    vi.mocked(pushSyncOps).mockImplementation(async (_deviceId: string, ops: SyncOperation[]) => {
        server.pushRequests += 1;
        if (server.pushFailure) {
            throw server.pushFailure;
        }
        if (ops.some((op) => op.userId !== server.cookie)) {
            throw new HttpStatusError('POST /sync/push', 400);
        }
        server.pushed.push(server.cookie);
        return [];
    });
    vi.mocked(fetchSyncOps).mockResolvedValue({ ops: [], serverTs: '2025-01-02T00:00:00.000Z', serverId: '' });
    vi.mocked(fetchDeviceStatus).mockResolvedValue({ registered: true });
}

const queueEdit = (userId = OWN, entityId = 'item-1') =>
    db.add('syncOperations', { userId, opType: 'update', entityType: 'item', entityId, queuedAt: '2025-01-01T00:00:00.000Z', snapshot: null });

const unsentCount = (userId = OWN) => countQueuedOpsForUser(db, userId);

/** IndexedDB and promises run on real time here; only `setTimeout` is faked. Lets everything in flight finish. */
async function settled() {
    for (const _turn of Array.from({ length: 40 })) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

/** Moves the clock and lets whatever a timer started run to its end. */
async function after(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
    await settled();
}

/** The send a local write triggers; a failure is the caller's to log, as in `commitLocalChanges`. */
async function editIsDispatched(userId = OWN) {
    await dispatchOpFlush(db, userId).catch(() => undefined);
    await settled();
}

/** Starts the rule again with a window that has events, as in a browser. Returns what fires `online`. */
function restartWithWindowEvents() {
    const windowEvents = new EventTarget();
    vi.stubGlobal('addEventListener', windowEvents.addEventListener.bind(windowEvents));
    vi.stubGlobal('removeEventListener', windowEvents.removeEventListener.bind(windowEvents));
    _resetUnsentSendsForTests();
    startUnsentSends(db);
    return () => windowEvents.dispatchEvent(new Event('online'));
}

/** A sync pass of THIS page: registered as pivoting and holding the session gate until `end()`. */
function passOfThisPage() {
    const pass = deferred();
    const ended = withSessionGate(() => whilePivoting(OWN, () => pass.promise));
    return {
        end: async () => {
            pass.resolve();
            await ended;
            await settled();
        },
    };
}

/** A sync pass of ANOTHER tab, syncing the other account: the shared pointer and cookie are on it, with the record of where the user is. */
async function passOfAnotherTab() {
    await pivotActiveAccount(db, { toUserId: OTHER, fromUserId: OWN });
    server.cookie = OTHER;
    return {
        end: async () => {
            await setActiveAccount(OWN, db);
            server.cookie = OWN;
        },
    };
}

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    db = await openTestDB();
    await db.put('deviceMeta', { _id: 'local', deviceId: 'dev-test', flushingTs: null });
    await seedAccountOnDevice(db, OWN);
    await seedAccountOnDevice(db, OTHER);
    await db.put('syncCursors', { userId: OTHER, lastSyncedTs: '2025-01-01T00:00:00.000Z', lastSyncedId: '' });
    await setActiveAccount(OWN, db);
    installServer();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
    _resetUnsentSendsForTests();
    await settled();
    resetAccountChoicesForTests();
    resetAccountReauthStore();
    resetSyncRecoveryStoreForTests();
    setSessionGateTimeoutMs(DEFAULT_SESSION_GATE_TIMEOUT_MS);
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    db.close();
});

describe('an edit that goes out at once', () => {
    beforeEach(() => {
        startUnsentSends(db);
    });

    it('the user’s own account: one push, no question about the cookie, nothing left scheduled', async () => {
        await queueEdit();

        await editIsDispatched();

        expect(server.pushed).toEqual([OWN]);
        expect(authClient.getSession).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('another account: sent under its own session, and the cookie is the user’s again afterwards', async () => {
        await queueEdit(OTHER);

        await editIsDispatched(OTHER);

        expect(server.pushed).toEqual([OTHER]);
        expect(server.cookie).toBe(OWN);
        expect(vi.getTimerCount()).toBe(0);
    });

    // "The account the user is on" is never the bare pointer: mid-pass it names the account being synced.
    it('an edit of the account a pass is syncing right now is still another account’s: sent under its own session after the pass', async () => {
        await queueEdit(OTHER);
        const pass = passOfThisPage();
        await db.put('activeAccount', { userId: OTHER }, 'active');

        const dispatched = dispatchOpFlush(db, OTHER);
        await settled();
        expect(server.pushRequests).toBe(0);
        await db.put('activeAccount', { userId: OWN }, 'active');
        await pass.end();
        await dispatched;

        expect(server.pushed).toEqual([OTHER]);
        expect(server.cookie).toBe(OWN);
    });

    it('a device with one account and no session list: the edit made during a pass is sent when the pass ends', async () => {
        server.sessions = [];
        await queueEdit();
        const pass = passOfThisPage();

        const dispatched = dispatchOpFlush(db, OWN);
        await settled();
        // Not during the pass: the cookie may be on another account.
        expect(server.pushRequests).toBe(0);
        await pass.end();
        await dispatched;

        expect(server.pushed).toEqual([OWN]);
        expect(await unsentCount()).toBe(0);
    });

    it('a pass that left the cookie on another account: the cookie is put back before the edit is sent', async () => {
        await queueEdit();
        const pass = passOfThisPage();
        const dispatched = dispatchOpFlush(db, OWN);
        await settled();
        server.cookie = OTHER;

        await pass.end();
        await dispatched;

        // One push, accepted: the cookie was asked about, and moved, first.
        expect(server.pushRequests).toBe(1);
        expect(server.pushed).toEqual([OWN]);
    });

    it('rejects with what the push failed on, for the caller to report', async () => {
        await queueEdit();
        server.pushFailure = new HttpStatusError('POST /sync/push', 500);

        await expect(dispatchOpFlush(db, OWN)).rejects.toThrow('POST /sync/push 500');
    });
});

describe('a send that leaves the edit queued is followed by another', () => {
    beforeEach(() => {
        startUnsentSends(db);
    });

    // R1. The cookie is shared by every tab; the pass that moved it is another tab's.
    it('a sync pass in another tab has the cookie: nothing is pushed under it, and the edit goes out seconds after that pass ends', async () => {
        const passElsewhere = await passOfAnotherTab();
        await queueEdit();

        await editIsDispatched();
        expect(server.pushRequests).toBe(0);
        expect(server.cookie).toBe(OTHER);

        await passElsewhere.end();
        await after(FIRST_WAIT);

        expect(server.pushed).toEqual([OWN]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('…a pass elsewhere that never ends (its page died) is stood back for three times, then the cookie is taken back', async () => {
        await passOfAnotherTab();
        await queueEdit();

        await editIsDispatched();
        await after(FIRST_WAIT);
        await after(SECOND_WAIT);
        expect(server.pushRequests).toBe(0);

        await after(THIRD_WAIT);

        expect(server.pushed).toEqual([OWN]);
    });

    it('the pass started between the look and the push: refused as misrouted, and sent again with the cookie checked', async () => {
        await queueEdit();
        // Nothing tells this page: no pivot of its own, no record yet. The push finds out.
        server.cookie = OTHER;

        await editIsDispatched();
        expect(server.pushed).toEqual([]);

        await after(FIRST_WAIT);

        expect(server.pushed).toEqual([OWN]);
        expect(server.pushRequests).toBe(2);
    });

    it('a pass of this page that outlived the session gate: nothing is pushed under its cookie, nor is the cookie moved under it', async () => {
        setSessionGateTimeoutMs(10);
        await queueEdit();
        const pass = passOfThisPage();
        server.cookie = OTHER;

        const dispatched = dispatchOpFlush(db, OWN);
        await after(10);
        await dispatched;
        expect(server.pushRequests).toBe(0);
        expect(server.cookie).toBe(OTHER);

        server.cookie = OWN;
        await pass.end();
        await after(FIRST_WAIT);

        expect(server.pushed).toEqual([OWN]);
    });

    it('the flush lock is held by another context, and the flush gives up', async () => {
        await queueEdit();
        await db.put('deviceMeta', { _id: 'local', deviceId: 'dev-test', flushingTs: dayjs().toISOString() });

        await editIsDispatched();
        expect(server.pushRequests).toBe(0);

        await db.put('deviceMeta', { _id: 'local', deviceId: 'dev-test', flushingTs: null });
        await after(FIRST_WAIT);

        expect(server.pushed).toEqual([OWN]);
    });

    it('the server is failing (5xx): tried again after each step, a longer wait each time, the last one for ever', async () => {
        await queueEdit();
        server.pushFailure = new HttpStatusError('POST /sync/push', 503);
        await editIsDispatched();

        const requestsAfterEachStep: number[] = [];
        for (const wait of [...SEND_RETRY_STEPS_MS, SLOWEST_WAIT]) {
            await after(wait - 1);
            const before = server.pushRequests;
            await after(1);
            requestsAfterEachStep.push(server.pushRequests - before);
        }

        // Nothing in the last millisecond before a step is due; one push when it is.
        expect(requestsAfterEachStep).toEqual([1, 1, 1, 1, 1, 1, 1]);
        expect(server.pushRequests).toBe(8);
        expect(unsentSendRefusalOf(OWN)).toBeUndefined();
    });

    it('…and sent by the first step that finds the server well again', async () => {
        await queueEdit();
        server.pushFailure = new HttpStatusError('POST /sync/push', 503);
        await editIsDispatched();
        await after(FIRST_WAIT);
        server.pushFailure = undefined;

        await after(SECOND_WAIT);

        expect(server.pushed).toEqual([OWN]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('the auth server cannot say whose cookie it is: not a refusal, the steps go on', async () => {
        await queueEdit();
        server.pushFailure = new HttpStatusError('POST /sync/push', 503);
        await editIsDispatched();
        vi.mocked(authClient.getSession).mockImplementation(async () => ({ data: null, error: { status: 500 } }) as never);

        await after(FIRST_WAIT);
        expect(unsentSendRefusalOf(OWN)).toBeUndefined();

        installServer();
        await after(SECOND_WAIT);

        expect(server.pushed).toEqual([OWN]);
    });

    it('another account whose send was refused under the wrong cookie is sent again too', async () => {
        await queueEdit(OTHER);
        server.pushFailure = new HttpStatusError('POST /sync/push', 503);
        await editIsDispatched(OTHER);
        server.pushFailure = undefined;

        await after(FIRST_WAIT);

        expect(server.pushed).toEqual([OTHER]);
        expect(server.cookie).toBe(OWN);
        // The pass that failed ended, and its end also looks at the queue: still one timer, one send.
        expect(server.pushRequests).toBe(2);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('any number of failed edits leave one timer for the account, due when it was due', async () => {
        server.pushFailure = new HttpStatusError('POST /sync/push', 503);
        await queueEdit(OWN, 'item-1');
        await editIsDispatched();
        await after(FIRST_WAIT - 500);
        await queueEdit(OWN, 'item-2');
        await editIsDispatched();
        await queueEdit(OWN, 'item-3');
        await editIsDispatched();
        expect(vi.getTimerCount()).toBe(1);
        const requests = server.pushRequests;

        // The later edits did not push the first one's retry further away…
        await after(499);
        expect(server.pushRequests).toBe(requests);
        await after(1);
        expect(server.pushRequests).toBe(requests + 1);
    });

    it('…nor do failed edits move the account on to longer waits: only the timer’s own sends do', async () => {
        // No timer runs while a recovery dialog is open; the edits fail all the same.
        setSyncRecoveryState({ phase: 'case2Choice', userId: OTHER, queuedOpCount: 1 });
        server.pushFailure = new HttpStatusError('POST /sync/push', 503);
        for (const entityId of ['item-1', 'item-2', 'item-3', 'item-4']) {
            await queueEdit(OWN, entityId);
            await editIsDispatched();
        }
        expect(vi.getTimerCount()).toBe(0);
        server.pushFailure = undefined;

        setSyncRecoveryState(SYNC_RECOVERY_IDLE);
        await settled();
        await after(FIRST_WAIT);

        expect(server.pushed).toEqual([OWN]);
    });

    it('changes found in the queue when the page starts are sent without an edit to start them', async () => {
        _resetUnsentSendsForTests();
        await queueEdit();

        startUnsentSends(db);
        await settled();
        await after(FIRST_WAIT);

        expect(server.pushed).toEqual([OWN]);
    });

    it('changes a sync pass of this page left behind are scheduled when it ends', async () => {
        await queueEdit();
        expect(vi.getTimerCount()).toBe(0);

        const pass = passOfThisPage();
        await pass.end();
        await after(FIRST_WAIT);

        expect(server.pushed).toEqual([OWN]);
    });
});

describe('a queue the server refuses (4xx)', () => {
    const refuse = () => {
        server.pushFailure = new HttpStatusError('POST /sync/push', 400);
    };

    beforeEach(() => {
        startUnsentSends(db);
    });

    it('is not taken for refused on the word of a push whose cookie nobody checked', async () => {
        await queueEdit();
        refuse();

        await editIsDispatched();

        expect(unsentSendRefusalOf(OWN)).toBeUndefined();
    });

    it('refused with the cookie checked: straight to the slowest step — asking again changes nothing', async () => {
        await queueEdit();
        refuse();
        await editIsDispatched();
        await after(FIRST_WAIT);
        expect(unsentSendRefusalOf(OWN)).toBe(400);
        const requests = server.pushRequests;

        await after(SLOWEST_WAIT - 1);
        expect(server.pushRequests).toBe(requests);
        await after(1);

        expect(server.pushRequests).toBe(requests + 1);
    });

    it('edits made meanwhile send nothing: they are behind the refused change', async () => {
        await queueEdit();
        refuse();
        await editIsDispatched();
        await after(FIRST_WAIT);
        const requests = server.pushRequests;

        await queueEdit(OWN, 'item-2');
        await editIsDispatched();
        await queueEdit(OWN, 'item-3');
        await editIsDispatched();

        expect(server.pushRequests).toBe(requests);
        expect(vi.getTimerCount()).toBe(1);
    });

    it('a send the user asked for goes out once all the same', async () => {
        await queueEdit();
        refuse();
        await editIsDispatched();
        await after(FIRST_WAIT);
        const requests = server.pushRequests;

        await sendUnsentNow(db, OWN, { isForced: true }).catch(() => undefined);

        expect(server.pushRequests).toBe(requests + 1);
    });

    it('is forgotten once the queue drains', async () => {
        await queueEdit();
        refuse();
        await editIsDispatched();
        await after(FIRST_WAIT);
        server.pushFailure = undefined;

        await after(SLOWEST_WAIT);

        expect(server.pushed).toEqual([OWN]);
        expect(unsentSendRefusalOf(OWN)).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
    });

    /** What a sync pass, the reconnect flush, the recovery dialog or the Service Worker does: sends without telling the schedule. */
    const drainedByAnotherSender = () => flushSyncQueue(db, { userIdFilter: OWN });

    it('is forgotten when something else drained the queue: the next edit goes out at once', async () => {
        await queueEdit();
        refuse();
        await editIsDispatched();
        await after(FIRST_WAIT);
        server.pushFailure = undefined;
        await drainedByAnotherSender();
        const accepted = server.pushed.length;

        await queueEdit(OWN, 'item-2');
        await editIsDispatched();

        expect(server.pushed).toHaveLength(accepted + 1);
        expect(unsentSendRefusalOf(OWN)).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('…and by the look at the queue a sync pass ends with, when no edit follows', async () => {
        await queueEdit();
        refuse();
        await editIsDispatched();
        await after(FIRST_WAIT);
        server.pushFailure = undefined;

        await whilePivoting(OWN, drainedByAnotherSender);
        await settled();

        expect(unsentSendRefusalOf(OWN)).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('a cookie moved by another tab between the check and the push is not a refusal: the steps go on', async () => {
        await queueEdit();
        server.pushFailure = new SessionUserMismatchError('POST /sync/push');
        await editIsDispatched();
        await after(FIRST_WAIT);
        expect(unsentSendRefusalOf(OWN)).toBeUndefined();

        server.pushFailure = undefined;
        await after(SECOND_WAIT);

        expect(server.pushed).toEqual([OWN]);
    });

    it('a reconnect does not hurry a refused queue', async () => {
        const goOnline = restartWithWindowEvents();
        await queueEdit();
        refuse();
        await editIsDispatched();
        await after(FIRST_WAIT);
        const requests = server.pushRequests;

        goOnline();
        await settled();
        await after(SLOWEST_WAIT - 1);

        expect(server.pushRequests).toBe(requests);
    });

    it('a 401 is not a refusal: it is a session to sign in to again', async () => {
        await queueEdit();
        refuse();
        await editIsDispatched();
        server.pushFailure = new SyncAuthError('POST /sync/push');

        await after(FIRST_WAIT);

        expect(unsentSendRefusalOf(OWN)).toBeUndefined();
    });
});

describe('where time does not help, no timer runs — and what does help starts the send', () => {
    beforeEach(() => {
        startUnsentSends(db);
    });

    it('a dead session (401): handled without a rejection, nothing scheduled, sent once the account is signed in again', async () => {
        await queueEdit();
        server.pushFailure = new SyncAuthError('POST /sync/push');

        await expect(dispatchOpFlush(db, OWN)).resolves.toBeUndefined();
        await settled();
        flagAccountNeedsReauth(OWN);
        await settled();
        expect(vi.getTimerCount()).toBe(0);

        server.pushFailure = undefined;
        clearAccountReauth(OWN);
        await settled();
        await after(FIRST_WAIT);

        expect(server.pushed).toEqual([OWN]);
    });

    it('offline: nothing scheduled, and the `online` event sends', async () => {
        const goOnline = restartWithWindowEvents();
        vi.stubGlobal('navigator', { onLine: false });
        server.pushFailure = new TypeError('Failed to fetch');
        await queueEdit();

        await editIsDispatched();
        expect(vi.getTimerCount()).toBe(0);

        vi.stubGlobal('navigator', { onLine: true });
        server.pushFailure = undefined;
        goOnline();
        await settled();
        await after(FIRST_WAIT);

        expect(server.pushed).toEqual([OWN]);
    });

    it('the account signed out while a send was scheduled: the timer sends nothing and schedules nothing', async () => {
        await queueEdit();
        server.pushFailure = new HttpStatusError('POST /sync/push', 503);
        await editIsDispatched();
        const requests = server.pushRequests;
        // The op is still there: a sign-out wipes it, but the timer must not depend on the order.
        await db.delete('accounts', OWN);

        await after(FIRST_WAIT);

        expect(server.pushRequests).toBe(requests);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('the user picked another account and the page is reloading onto it: nothing more is sent from here', async () => {
        await queueEdit();
        server.pushFailure = new HttpStatusError('POST /sync/push', 503);
        await editIsDispatched();
        const requests = server.pushRequests;
        recordAccountChoice(OTHER);

        await after(FIRST_WAIT);

        expect(server.pushRequests).toBe(requests);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('…and once that pick is withdrawn (the switch failed), the edit is sent from here after all', async () => {
        await queueEdit();
        recordAccountChoice(OTHER);
        await editIsDispatched();
        const accepted = server.pushed.length;
        await queueEdit(OWN, 'item-2');

        withdrawAccountChoice();
        await settled();
        await after(FIRST_WAIT);

        expect(server.pushed.length).toBeGreaterThan(accepted);
        expect(await unsentCount()).toBe(0);
    });

    it('a device the server forgot waits for the user’s choice in the recovery dialog', async () => {
        vi.mocked(fetchDeviceStatus).mockResolvedValue({ registered: false });
        await queueEdit(OTHER);

        await editIsDispatched(OTHER);

        expect(server.pushRequests).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('outside a page (the rule not started)', () => {
    it('a send is made, and nothing is scheduled', async () => {
        await queueEdit();
        server.pushFailure = new HttpStatusError('POST /sync/push', 503);

        await editIsDispatched();

        expect(server.pushRequests).toBe(1);
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('the user’s own account, once the session gate is through', () => {
    beforeEach(() => {
        startUnsentSends(db);
    });

    it('the account left the device while the send waited for a pass: nothing is sent', async () => {
        await queueEdit();
        const pass = passOfThisPage();
        const dispatched = dispatchOpFlush(db, OWN);
        await settled();
        await db.delete('accounts', OWN);

        await pass.end();
        await dispatched;

        expect(server.pushRequests).toBe(0);
        expect(authClient.multiSession.setActive).not.toHaveBeenCalled();
    });

    it('the user is on another account by the time the pass ends: the cookie is not moved for this one', async () => {
        await queueEdit();
        const pass = passOfThisPage();
        const dispatched = dispatchOpFlush(db, OWN);
        await settled();
        recordAccountChoice(OTHER);
        server.cookie = OTHER;

        await pass.end();
        await dispatched;

        expect(server.pushRequests).toBe(0);
        expect(server.cookie).toBe(OTHER);
    });
});
