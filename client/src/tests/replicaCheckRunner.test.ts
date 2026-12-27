// When the replica check runs, in which context, and what it tells the rest of the app.
import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));
vi.mock('#api/accountApi', async () => await import('../api/accountApi.mock.ts'));
// The session cookie is this account's whenever a send asks.
vi.mock('../lib/authClient', () => ({
    authClient: {
        getSession: vi.fn(async () => ({ data: { user: { id: 'user-1' } } })),
        multiSession: { setActive: vi.fn(async () => undefined), listDeviceSessions: vi.fn(async () => ({ data: [] })) },
    },
}));

// Loaded before anything that reaches it through the module graph (see announcedAccountSync.test.ts).
import '#api/accountApi';
import dayjs from 'dayjs';
import { fetchReplicaDigest, HttpStatusError, pushSyncOps, ReplicaCheckUnsupportedError, SessionUserMismatchError, SyncAuthError } from '#api/syncClient';
import { commitLocalChange, rowUpdated } from '../db/localWrite';
import {
    _resetReplicaCheckRunnerForTests,
    checkReplicaIfDue,
    checkReplicaNow,
    onReplicaRepaired,
    REPLICA_CHECK_INTERVAL_MS,
    setReplicaCheckTimings,
    startReplicaChecks,
    sweepKeptCopies,
} from '../db/replicaCheckRunner';
import { keepReplacedRows, readReplacedRows, readReplicaCheckState, wipeReplicaCheckData, writeReplicaCheckState } from '../db/replicaCheckStore';
import { flushSyncQueue, pullFromServer } from '../db/syncHelpers';
import { _resetUnsentSendsForTests, sendUnsentNow } from '../db/unsentSends';
import { REPAIRS_PER_ROW_MAX } from '../db/verifyReplica';
import { _resetReplicaCheckStatusForTests, replicaCheckStatusOf } from '../lib/replicaCheckStatus';
import { _resetSyncFreshnessForTests, hasReplicaMatched, isReplicaVerified } from '../lib/syncFreshness';
import type { MyDB, StoredItem } from '../types/MyDB';
import { FakeReplicaServer, type ServerRow } from './fakeReplicaServer';
import { openTestDB } from './openTestDB';

const USER = 'user-1';
const OTHER_USER = 'user-2';
const T1 = '2026-11-10T08:30:47.000Z';
const T2 = '2026-11-10T12:37:04.000Z';
const START = '2026-12-26T10:00:00.000Z';

let db: IDBPDatabase<MyDB>;
let server: FakeReplicaServer;
let stopChecks: () => void = () => {};

const localItem = (id: string, overrides: Partial<StoredItem> = {}): StoredItem => ({
    _id: id,
    userId: USER,
    status: 'inbox',
    title: id,
    createdTs: T1,
    updatedTs: T1,
    ...overrides,
});
const serverItem = (id: string, overrides: Partial<ServerRow> = {}): ServerRow => ({
    _id: id,
    user: USER,
    status: 'inbox',
    title: id,
    createdTs: T1,
    updatedTs: T1,
    ...overrides,
});

async function addAccount(userId: string) {
    await db.put('accounts', { id: userId, email: `${userId}@example.com`, name: userId, image: null, provider: 'google', addedAt: 1 });
    await db.put('syncCursors', { userId, lastSyncedTs: '2026-12-01T00:00:00.000Z', lastSyncedId: '' });
}

/** Moves the clock; only `Date` is faked, so IndexedDB and promises run for real. */
function advanceClock(ms: number) {
    vi.setSystemTime(dayjs().add(ms, 'millisecond').toDate());
}

/** A complete pull, and the check it may have started, run to the end. */
async function pullAndSettle(userId = USER) {
    await pullFromServer(db, userId);
    await checkReplicaIfDue(db, userId);
}

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(dayjs(START).toDate());
    db = await openTestDB();
    await wipeReplicaCheckData();
    await db.put('deviceMeta', { _id: 'local', deviceId: 'device-test', flushingTs: null });
    await addAccount(USER);
    await db.put('activeAccount', { userId: USER }, 'active');
    server = new FakeReplicaServer();
    server.install();
    // A push is accepted unless a test says otherwise (an implementation set by one test outlives it).
    vi.mocked(pushSyncOps).mockResolvedValue([]);
    setReplicaCheckTimings({ settleMs: 0 });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    stopChecks = startReplicaChecks();
});

afterEach(() => {
    stopChecks();
    _resetReplicaCheckRunnerForTests();
    _resetUnsentSendsForTests();
    _resetReplicaCheckStatusForTests();
    _resetSyncFreshnessForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

describe('after a complete pull', () => {
    it('checks the account, and the badge may then call its copy verified', async () => {
        await pullFromServer(db, USER);
        expect(isReplicaVerified(USER)).toBe(false);

        await checkReplicaIfDue(db, USER);

        expect(server.requests.digest).toBe(1);
        expect(isReplicaVerified(USER)).toBe(true);
        expect(replicaCheckStatusOf(USER)).toEqual({ phase: 'verified', at: START });
        expect(await readReplicaCheckState(USER)).toMatchObject({ lastOutcome: 'verified', lastCheckedAt: START, lastMatchedAt: START, rowsRepaired: 0 });
    });

    it('checks once per page load, not once per pull', async () => {
        await pullAndSettle();
        await pullAndSettle();
        await pullAndSettle();

        expect(server.requests.digest).toBe(1);
    });

    it('checks again once the last check is an hour old', async () => {
        await pullAndSettle();
        advanceClock(REPLICA_CHECK_INTERVAL_MS - 1000);
        await pullAndSettle();
        expect(server.requests.digest).toBe(1);

        advanceClock(1000);
        await pullAndSettle();

        expect(server.requests.digest).toBe(2);
    });

    it('checks each account on its own', async () => {
        await addAccount(OTHER_USER);

        await pullAndSettle(USER);
        await pullAndSettle(OTHER_USER);

        expect(server.verifiedUserIds).toEqual([USER, OTHER_USER]);
        expect(isReplicaVerified(OTHER_USER)).toBe(true);
    });

    // The Service Worker pulls too, and must never run the check: it never calls startReplicaChecks.
    it('runs nothing in a context that did not start the checks', async () => {
        stopChecks();

        await pullFromServer(db, USER);
        await new Promise((resolve) => setImmediate(resolve));

        expect(fetchReplicaDigest).not.toHaveBeenCalled();
        expect(isReplicaVerified(USER)).toBe(false);
    });

    it('does not start a second check from the check’s own fresh pull', async () => {
        await db.put('items', localItem('item-ghost'));

        await pullAndSettle();

        // Two looks and the final one — one check. A re-entered check would add its own.
        expect(server.requests.digest).toBe(3);
        expect(server.requests.pulls).toBe(2);
    });
});

describe('several tabs', () => {
    const stateFrom = (ago: number, lastOutcome: 'verified' | 'unresolved' = 'verified') => {
        const at = dayjs().subtract(ago, 'millisecond').toISOString();
        return { userId: USER, lastCheckedAt: at, lastOutcome, ...(lastOutcome === 'verified' ? { lastMatchedAt: at } : {}), rowsRepaired: 0, repairs: [] };
    };

    it('a tab opened beside one that just matched adopts that result without asking the server', async () => {
        await writeReplicaCheckState(stateFrom(10_000));

        await pullAndSettle();

        expect(fetchReplicaDigest).not.toHaveBeenCalled();
        expect(isReplicaVerified(USER)).toBe(true);
        expect(replicaCheckStatusOf(USER).phase).toBe('verified');
    });

    it('…but not a result older than a minute: each page load checks for itself', async () => {
        await writeReplicaCheckState(stateFrom(61_000));

        await pullAndSettle();

        expect(server.requests.digest).toBe(1);
    });

    it('…and never another tab’s failure to match', async () => {
        await writeReplicaCheckState(stateFrom(10_000, 'unresolved'));

        await pullAndSettle();

        expect(server.requests.digest).toBe(1);
    });

    it('the hourly turn is taken by one tab: the others see its check and wait out the hour', async () => {
        await pullAndSettle();
        advanceClock(REPLICA_CHECK_INTERVAL_MS + 1000);
        // Another tab checked ten minutes ago.
        await writeReplicaCheckState(stateFrom(10 * 60_000));

        await pullAndSettle();
        advanceClock(49 * 60_000);
        await pullAndSettle();
        expect(server.requests.digest).toBe(1);

        advanceClock(2 * 60_000);
        await pullAndSettle();
        expect(server.requests.digest).toBe(2);
    });
});

describe('a server without the replica check', () => {
    beforeEach(() => {
        vi.mocked(fetchReplicaDigest).mockRejectedValue(new ReplicaCheckUnsupportedError('GET /sync/digest'));
    });

    it('is asked once, quietly, and no match is claimed', async () => {
        const [warn, error] = [vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];

        await pullAndSettle();
        await pullAndSettle();

        expect(fetchReplicaDigest).toHaveBeenCalledTimes(1);
        expect(hasReplicaMatched(USER)).toBe(false);
        expect(replicaCheckStatusOf(USER).phase).toBe('unsupported');
        expect(await readReplicaCheckState(USER)).toBeUndefined();
        expect(warn).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
    });

    it('leaves the badge meaning what it meant before the check existed: a pull landed', async () => {
        await pullAndSettle();

        expect(isReplicaVerified(USER)).toBe(true);
    });

    it('is asked again by "Check sync now" — it may have been upgraded since', async () => {
        await pullAndSettle();
        server.install();

        await checkReplicaNow(db);

        expect(replicaCheckStatusOf(USER).phase).toBe('verified');
        expect(hasReplicaMatched(USER)).toBe(true);
    });
});

describe('a check that cannot be completed', () => {
    it.each([
        ['the network fails', new TypeError('fetch failed')],
        ['the session is dead', new SyncAuthError('GET /sync/digest')],
    ])('%s: nothing is claimed, nothing is logged as an error, and the next pull does not hammer the server', async (_name, failure) => {
        const [warn, error] = [vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
        vi.mocked(fetchReplicaDigest).mockRejectedValue(failure);

        await pullAndSettle();
        await pullAndSettle();

        expect(fetchReplicaDigest).toHaveBeenCalledTimes(1);
        expect(isReplicaVerified(USER)).toBe(false);
        expect(replicaCheckStatusOf(USER).phase).toBe('failed');
        expect(warn).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
    });

    // What the user is told must be what happened: "could not be reached" only when it could not.
    it.each<[string, unknown, string]>([
        ['no network', new TypeError('Failed to fetch'), 'unreachable'],
        ['no answer in time', new DOMException('No answer within 30000ms', 'TimeoutError'), 'unreachable'],
        ['a dead session', new SyncAuthError('GET /sync/digest'), 'signedOut'],
        ['an account not signed in here', new SessionUserMismatchError('GET /sync/digest'), 'signedOut'],
    ])('%s is an expected failure, named as what it is', async (_name, failure, reason) => {
        const error = vi.spyOn(console, 'error');
        vi.mocked(fetchReplicaDigest).mockRejectedValue(failure);

        await pullAndSettle();

        expect(replicaCheckStatusOf(USER)).toMatchObject({ phase: 'failed', reason });
        expect(error).not.toHaveBeenCalled();
    });

    it.each<[string, unknown, string]>([
        ['an error answer from the server', new HttpStatusError('GET /sync/digest', 500), 'serverError'],
        ['a bug in the check', new RangeError('Invalid array length'), 'error'],
        ['a bug that happens to be a TypeError', new TypeError("Cannot read properties of undefined (reading 'row')"), 'error'],
    ])('%s is logged as an error, and not passed off as a network failure', async (_name, failure, reason) => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.mocked(fetchReplicaDigest).mockRejectedValue(failure);

        await pullAndSettle();

        expect(replicaCheckStatusOf(USER)).toMatchObject({ phase: 'failed', reason });
        expect(error).toHaveBeenCalledWith('[replica-check] the check failed unexpectedly', { userId: USER, err: failure });
    });

    it('is tried again after a minute, then after two, doubling', async () => {
        vi.mocked(fetchReplicaDigest).mockRejectedValue(new TypeError('fetch failed'));
        await pullAndSettle();

        advanceClock(60_000);
        await pullAndSettle();
        expect(fetchReplicaDigest).toHaveBeenCalledTimes(2);

        advanceClock(60_000);
        await pullAndSettle();
        expect(fetchReplicaDigest).toHaveBeenCalledTimes(2);

        advanceClock(60_000);
        await pullAndSettle();
        expect(fetchReplicaDigest).toHaveBeenCalledTimes(3);
    });

    it('an account with unsent changes waits for them, and is checked at the first pull after they are sent', async () => {
        vi.mocked(pushSyncOps).mockRejectedValueOnce(new TypeError('fetch failed'));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1'));
        await commitLocalChange(db, rowUpdated('item', localItem('item-1', { updatedTs: T2 })));

        await pullAndSettle();
        expect(replicaCheckStatusOf(USER).phase).toBe('waitingForUnsent');
        expect(fetchReplicaDigest).not.toHaveBeenCalled();

        // The push goes through; the server stores what it was sent.
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        await flushSyncQueue(db);
        await pullAndSettle();

        expect(replicaCheckStatusOf(USER).phase).toBe('verified');
    });
});

describe('a queue that does not drain', () => {
    const DAY_OLD = dayjs(START).subtract(25, 'hour').toISOString();

    async function queueSince(queuedAt: string) {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await db.put('items', localItem('item-1'));
        await db.add('syncOperations', { userId: USER, entityType: 'item', entityId: 'item-1', opType: 'update', queuedAt, snapshot: localItem('item-1') });
    }

    /** The queue was pushed — its route checked first — and this is what the server answered. */
    async function sentAndAnsweredWith(failure: Error) {
        vi.mocked(pushSyncOps).mockRejectedValue(failure);
        await sendUnsentNow(db, USER, { isForced: true }).catch(() => undefined);
    }

    it('unsent for a day and refused by the server (4xx): the user and the server are told the device cannot be checked', async () => {
        await queueSince(DAY_OLD);
        await sentAndAnsweredWith(new HttpStatusError('POST /sync/push', 400));

        await pullAndSettle();

        expect(replicaCheckStatusOf(USER)).toMatchObject({ phase: 'waitingForUnsent', stuckSince: DAY_OLD });
        expect(server.reports).toEqual([{ expectUserId: USER, outcome: 'blocked', rows: [], rowsOmitted: 0, oldestUnsentAt: DAY_OLD }]);
    });

    it('…the server once per page load, not at every pull', async () => {
        await queueSince(DAY_OLD);
        await sentAndAnsweredWith(new HttpStatusError('POST /sync/push', 400));

        await pullAndSettle();
        await pullAndSettle();

        expect(server.reports).toHaveLength(1);
    });

    // The check has no sends of its own: a jammed queue is asked about at the schedule's pace
    // (`unsentSends.ts`), not once more at every pull that completes.
    it('…and the check sends nothing itself, however many pulls complete', async () => {
        await queueSince(DAY_OLD);
        await sentAndAnsweredWith(new HttpStatusError('POST /sync/push', 400));
        const pushesBefore = vi.mocked(pushSyncOps).mock.calls.length;

        await pullAndSettle();
        await pullAndSettle();
        await pullAndSettle();

        expect(vi.mocked(pushSyncOps).mock.calls.length).toBe(pushesBefore);
    });

    it('refused, but unsent for an hour only: nobody is told anything yet', async () => {
        await queueSince(dayjs(START).subtract(1, 'hour').toISOString());
        await sentAndAnsweredWith(new HttpStatusError('POST /sync/push', 400));

        await pullAndSettle();

        expect(replicaCheckStatusOf(USER)).toEqual({ phase: 'waitingForUnsent', at: START });
        expect(server.reports).toEqual([]);
    });

    // Old is not stuck. Each of these is a day-old queue the server did not refuse.
    it.each([
        ['the session is dead (401): a sign-in matter', new SyncAuthError('POST /sync/push')],
        ['the server is failing (503)', new HttpStatusError('POST /sync/push', 503)],
        ['the server cannot be reached', new TypeError('fetch failed')],
    ])('unsent for a day and %s: plain waiting, and nothing is reported', async (_case, failure) => {
        await queueSince(DAY_OLD);
        await sentAndAnsweredWith(failure);

        await pullAndSettle();

        expect(replicaCheckStatusOf(USER)).toEqual({ phase: 'waitingForUnsent', at: START });
        expect(server.reports).toEqual([]);
    });

    it('unsent for a day because the device was away, and nothing has been sent yet: plain waiting, nothing reported, nothing sent by the check', async () => {
        await queueSince(DAY_OLD);

        await pullAndSettle();

        expect(replicaCheckStatusOf(USER)).toEqual({ phase: 'waitingForUnsent', at: START });
        expect(server.reports).toEqual([]);
        expect(pushSyncOps).not.toHaveBeenCalled();
    });
});

describe('Settings → "Check sync now" with unsent changes', () => {
    it('sends them first, then pulls and checks', async () => {
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1'));
        await db.add('syncOperations', {
            userId: USER,
            entityType: 'item',
            entityId: 'item-1',
            opType: 'update',
            queuedAt: START,
            snapshot: localItem('item-1'),
        });

        await checkReplicaNow(db);

        expect(pushSyncOps).toHaveBeenCalledTimes(1);
        expect(replicaCheckStatusOf(USER).phase).toBe('verified');
    });

    it('a device back after more than a day is not called stuck, and the server hears no "blocked"', async () => {
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1'));
        const since = dayjs().subtract(3, 'day').toISOString();
        await db.add('syncOperations', {
            userId: USER,
            entityType: 'item',
            entityId: 'item-1',
            opType: 'update',
            queuedAt: since,
            snapshot: localItem('item-1'),
        });

        await checkReplicaNow(db);

        expect(server.reports).toEqual([]);
        expect(replicaCheckStatusOf(USER).phase).toBe('verified');
    });

    it('a queue the server has refused is still sent once by the press — the user asked — and then called stuck', async () => {
        await db.put('items', localItem('item-1'));
        const since = dayjs().subtract(3, 'day').toISOString();
        await db.add('syncOperations', {
            userId: USER,
            entityType: 'item',
            entityId: 'item-1',
            opType: 'update',
            queuedAt: since,
            snapshot: localItem('item-1'),
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.mocked(pushSyncOps).mockRejectedValue(new HttpStatusError('POST /sync/push', 400));

        await checkReplicaNow(db);

        expect(pushSyncOps).toHaveBeenCalledTimes(1);
        expect(replicaCheckStatusOf(USER)).toMatchObject({ phase: 'waitingForUnsent', stuckSince: since });
        expect(server.reports).toMatchObject([{ outcome: 'blocked', oldestUnsentAt: since }]);
    });

    it('with nothing unsent it sends nothing', async () => {
        await checkReplicaNow(db);

        expect(pushSyncOps).not.toHaveBeenCalled();
        expect(replicaCheckStatusOf(USER).phase).toBe('verified');
    });
});

// A sign-out wipes the account's check state; a check still running must not write it back.
describe('an account signed out while its check runs', () => {
    /** Watches writes of the check state, and may do something at the moment one is made. */
    function onCheckStateWrite(atWrite: () => void = () => {}) {
        const put = IDBObjectStore.prototype.put;
        const writes = { count: 0 };
        vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
            if (this.name === 'checkState') {
                writes.count += 1;
                atWrite();
            }
            return put.apply(this, args);
        });
        return writes;
    }

    async function staleRowToRepair() {
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
    }

    it('before the conclusion: its check state is not written at all', async () => {
        await staleRowToRepair();
        await writeReplicaCheckState({ userId: USER, lastCheckedAt: T1, lastOutcome: 'verified', lastMatchedAt: T1, rowsRepaired: 0, repairs: [] });
        // The sign-out, between the last look and the conclusion.
        server.before('report', async () => {
            await db.delete('accounts', USER);
            await wipeReplicaCheckData(USER);
        });
        const writes = onCheckStateWrite();

        await pullAndSettle();

        expect(writes.count).toBe(0);
        expect(await readReplicaCheckState(USER)).toBeUndefined();
    });

    it('at the very moment the conclusion is written: the row written is removed again', async () => {
        await staleRowToRepair();
        // The account was there when the check looked, and is gone by the time the write has landed.
        const writes = onCheckStateWrite(() => void db.delete('accounts', USER));

        await pullAndSettle();

        expect(writes.count).toBe(1);
        expect(await readReplicaCheckState(USER)).toBeUndefined();
    });
});

describe('a check that repairs', () => {
    // Healed of what it found, while the user kept typing: the typed row was not compared.
    it('claims no match while a row was still moving, and looks again shortly', async () => {
        setReplicaCheckTimings({ pendingRetryMs: 20 });
        vi.mocked(pushSyncOps).mockRejectedValue(new TypeError('fetch failed'));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        await db.put('items', localItem('item-2'));
        server.store('item', serverItem('item-2'));
        server.before('rows', () => commitLocalChange(db, rowUpdated('item', localItem('item-2', { title: 'Typed meanwhile', updatedTs: START }))));

        await pullAndSettle();

        expect(replicaCheckStatusOf(USER)).toMatchObject({ phase: 'repaired', repaired: 1 });
        expect(hasReplicaMatched(USER)).toBe(false);
        expect(isReplicaVerified(USER)).toBe(false);
        // Another tab must not adopt this as a match either.
        expect(await readReplicaCheckState(USER)).toMatchObject({ lastOutcome: 'pending', rowsRepaired: 1 });
        await vi.waitFor(() => expect(replicaCheckStatusOf(USER).phase).toBe('waitingForUnsent'));
    });

    it('tells the UI to re-read, counts the rows and records them', async () => {
        const reread = vi.fn();
        onReplicaRepaired(reread);
        await db.put('items', localItem('item-ghost'));
        server.store('item', serverItem('item-lost'));

        await pullAndSettle();

        expect(reread).toHaveBeenCalledTimes(1);
        expect(replicaCheckStatusOf(USER)).toEqual({ phase: 'repaired', at: START, repaired: 2 });
        expect(isReplicaVerified(USER)).toBe(true);
        expect(await readReplicaCheckState(USER)).toMatchObject({
            lastOutcome: 'repaired',
            rowsRepaired: 2,
            repairs: expect.arrayContaining([
                { entityType: 'item', entityId: 'item-ghost', repairedAt: [START] },
                { entityType: 'item', entityId: 'item-lost', repairedAt: [START] },
            ]),
        });
    });

    it('does not tell the UI anything when nothing was repaired', async () => {
        const reread = vi.fn();
        onReplicaRepaired(reread);

        await pullAndSettle();

        expect(reread).not.toHaveBeenCalled();
    });

    it('a device left different loses its match', async () => {
        await pullAndSettle();
        expect(hasReplicaMatched(USER)).toBe(true);
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        // The copy cannot be kept, so the row is not repaired.
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const add = IDBObjectStore.prototype.add;
        vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) {
            if (this.name === 'replacedRows') throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
            return add.apply(this, args);
        });

        await checkReplicaNow(db);

        expect(replicaCheckStatusOf(USER).phase).toBe('unresolved');
        expect(isReplicaVerified(USER)).toBe(false);
    });

    // Something keeps undoing the repair (a bug in this very build, say). The check must not
    // replace the row for ever: it stops, says so, and leaves the account unverified.
    it('stops repairing a row that keeps coming back different', async () => {
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        const results: string[] = [];
        for (const _attempt of Array.from({ length: REPAIRS_PER_ROW_MAX + 1 })) {
            await db.put('items', localItem('item-1'));
            await checkReplicaNow(db);
            results.push(replicaCheckStatusOf(USER).phase);
            advanceClock(60_000);
        }

        expect(results).toEqual(['repaired', 'repaired', 'repaired', 'unresolved']);
        expect(await db.get('items', 'item-1')).toEqual(localItem('item-1'));
        expect(server.reports.at(-1)).toMatchObject({ outcome: 'unresolved', rows: [{ entityId: 'item-1', result: 'notSticking' }] });
        expect(isReplicaVerified(USER)).toBe(false);
    });
});

describe('differences that are still moving', () => {
    it('are looked at again shortly after, without waiting for a pull that may never come', async () => {
        setReplicaCheckTimings({ pendingRetryMs: 20 });
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        server.before('pull', () => server.store('item', serverItem('item-1', { updatedTs: '2026-12-26T09:00:00.000Z' })), 2);

        await pullAndSettle();
        expect(replicaCheckStatusOf(USER).phase).toBe('pending');
        expect(isReplicaVerified(USER)).toBe(false);
        expect(server.reports).toEqual([]);

        await vi.waitFor(() => expect(replicaCheckStatusOf(USER).phase).toBe('repaired'));
        expect(isReplicaVerified(USER)).toBe(true);
    });

    it('are not looked at again once the context stopped checking', async () => {
        setReplicaCheckTimings({ pendingRetryMs: 20 });
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        server.before('pull', () => server.store('item', serverItem('item-1', { updatedTs: '2026-12-26T09:00:00.000Z' })), 2);
        await pullAndSettle();
        const digestsSoFar = server.requests.digest;

        stopChecks();
        await new Promise((resolve) => setTimeout(resolve, 80));

        expect(server.requests.digest).toBe(digestsSoFar);
        expect(replicaCheckStatusOf(USER).phase).toBe('pending');
    });

    it('…a few times only: a difference that never settles is left to the hourly check', async () => {
        setReplicaCheckTimings({ pendingRetryMs: 5 });
        await db.put('items', localItem('item-1'));
        server.store('item', serverItem('item-1', { updatedTs: T2 }));
        // The server's row moves at every pull, for ever.
        const move = () => {
            server.store('item', serverItem('item-1', { updatedTs: dayjs().add(server.requests.pulls, 'second').toISOString() }));
            server.before('pull', move);
        };
        server.before('pull', move, 2);

        await pullAndSettle();
        await new Promise((resolve) => setTimeout(resolve, 300));

        // The first check and three timed looks, two digests each.
        expect(server.requests.digest).toBe(8);
        expect(replicaCheckStatusOf(USER).phase).toBe('pending');
    });
});

describe('"Check sync now"', () => {
    it('pulls and checks every account on the device, once each, whatever the schedule says', async () => {
        await addAccount(OTHER_USER);
        await pullAndSettle(USER);
        await pullAndSettle(OTHER_USER);

        await checkReplicaNow(db);

        expect(server.requests.pulls).toBe(4);
        expect(server.requests.digest).toBe(4);
        expect(replicaCheckStatusOf(OTHER_USER).phase).toBe('verified');
    });

    it('does not adopt another tab’s result: the user asked for a check', async () => {
        const at = dayjs().subtract(5, 'second').toISOString();
        await writeReplicaCheckState({ userId: USER, lastCheckedAt: at, lastOutcome: 'verified', lastMatchedAt: at, rowsRepaired: 0, repairs: [] });

        await checkReplicaNow(db);

        expect(server.requests.digest).toBe(1);
    });

    it('says the server could not be reached when the pull fails', async () => {
        server.before('pull', () => {
            throw new TypeError('fetch failed');
        });

        await checkReplicaNow(db);

        expect(replicaCheckStatusOf(USER).phase).toBe('failed');
        expect(fetchReplicaDigest).not.toHaveBeenCalled();
    });
});

describe('kept copies', () => {
    const kept = (userId: string, replacedAt: string) => ({
        userId,
        entityType: 'item',
        entityId: `item-of-${userId}`,
        replacedAt,
        reason: 'stale' as const,
        row: {},
    });

    it('are dropped after 30 days, and at once for accounts no longer on the device, at the first check of a page load', async () => {
        await keepReplacedRows([
            kept(USER, dayjs().subtract(31, 'day').toISOString()),
            kept(USER, dayjs().subtract(29, 'day').toISOString()),
            kept('user-signed-out', START),
        ]);

        await pullAndSettle();

        expect(await readReplacedRows(USER)).toHaveLength(1);
        expect(await readReplacedRows('user-signed-out')).toEqual([]);
    });

    // A sign-out, or a crash in the middle of one, left copies behind and no account to check.
    it('of an account that left are dropped when the app starts, with no account and no check needed', async () => {
        await keepReplacedRows([kept(USER, START)]);
        await db.clear('accounts');

        await sweepKeptCopies(db);

        expect(await readReplacedRows(USER)).toEqual([]);
        expect(server.requests.digest).toBe(0);
    });
});
