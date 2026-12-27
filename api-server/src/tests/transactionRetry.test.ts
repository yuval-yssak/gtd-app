/** `runInTransaction`: the bounded retry loop around one Mongo transaction. The loop itself is
 * driven through a scripted session (the Mongo session is the boundary; labelled server errors are
 * real driver errors), and the claims that only a server can back — a commit persists, a throw
 * rolls back, two transactions on one document both land — run against the suite's replica set. */
import { type ClientSession, MongoOperationTimeoutError, MongoServerError } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
    AttemptOutOfTimeError,
    isRetryableInTransaction,
    RetryTransactionError,
    runInTransaction,
    type TransactionAttempt,
    TransactionOutcomeUnknownError,
    type TransactionPolicy,
    TransactionRetriesExhaustedError,
    transactionBackoffMs,
} from '../lib/transactionRetry.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { handClock } from './handClock.js';

const transientError = () => new MongoServerError({ message: 'WriteConflict', code: 112, errorLabels: ['TransientTransactionError'] });
const unknownCommitError = () => new MongoServerError({ message: 'not primary', code: 10107, errorLabels: ['UnknownTransactionCommitResult'] });

type SessionCall = 'start' | 'commit' | 'abort' | 'end';

/**
 * A session whose commits fail as scripted (one entry per commit; none left means success) and
 * that records what was asked of it, with the time each commit and abort was allowed.
 * `onCommit` runs when a commit is asked for — the place a test lets time pass "during" it.
 */
function scriptedSession(commitFailures: Error[] = [], onCommit: () => void = () => undefined) {
    const calls: SessionCall[] = [];
    const commitTimeouts: Array<number | undefined> = [];
    const abortTimeouts: Array<number | undefined> = [];
    const remaining = [...commitFailures];
    const session = {
        startTransaction: () => void calls.push('start'),
        commitTransaction: async (options?: { timeoutMS?: number }) => {
            calls.push('commit');
            commitTimeouts.push(options?.timeoutMS);
            onCommit();
            const failure = remaining.shift();
            if (failure) throw failure;
        },
        abortTransaction: async (options?: { timeoutMS?: number }) => {
            calls.push('abort');
            abortTimeouts.push(options?.timeoutMS);
        },
        endSession: async () => void calls.push('end'),
    };
    return { calls, commitTimeouts, abortTimeouts, host: { startSession: () => session } };
}

/** No real waiting; the waits asked for are recorded. */
function instantPolicy(overrides: Partial<TransactionPolicy> = {}) {
    const waits: number[] = [];
    const policy: Partial<TransactionPolicy> = {
        maxAttempts: 4,
        maxCommitAttempts: 3,
        random: () => 1,
        sleep: async (ms) => void waits.push(ms),
        ...overrides,
    };
    return { policy, waits };
}

/** A body that fails as scripted (one entry per run; none left means it returns `done`). */
function scriptedBody(failures: unknown[]) {
    const state = { runs: 0 };
    const remaining = [...failures];
    const body = async () => {
        state.runs += 1;
        if (remaining.length > 0) throw remaining.shift();
        return 'done';
    };
    return { state, body };
}

describe('runInTransaction — the loop', () => {
    it('runs the body once, commits and ends the session', async () => {
        const { calls, host } = scriptedSession();
        const { policy, waits } = instantPolicy();
        await expect(runInTransaction(host, async () => 'done', policy)).resolves.toBe('done');
        expect(calls).toEqual(['start', 'commit', 'end']);
        expect(waits).toEqual([]);
    });

    it('aborts and runs the body again after a transient error', async () => {
        const { calls, host } = scriptedSession();
        const { policy, waits } = instantPolicy();
        const { state, body } = scriptedBody([transientError()]);
        await expect(runInTransaction(host, body, policy)).resolves.toBe('done');
        expect(state.runs).toBe(2);
        expect(calls).toEqual(['start', 'abort', 'start', 'commit', 'end']);
        expect(waits).toHaveLength(1);
    });

    it('runs the body again when it asks for a retry itself', async () => {
        const { host } = scriptedSession();
        const { state, body } = scriptedBody([new RetryTransactionError('head row created meanwhile')]);
        await expect(runInTransaction(host, body, instantPolicy().policy)).resolves.toBe('done');
        expect(state.runs).toBe(2);
    });

    it('gives up after the allowed attempts, naming the last error', async () => {
        const { calls, host } = scriptedSession();
        const last = transientError();
        const { state, body } = scriptedBody([transientError(), transientError(), transientError(), last]);
        const failed = runInTransaction(host, body, instantPolicy({ maxAttempts: 4 }).policy);
        await expect(failed).rejects.toBeInstanceOf(TransactionRetriesExhaustedError);
        await expect(failed).rejects.toMatchObject({ attempts: 4, cause: last });
        expect(state.runs).toBe(4);
        expect(calls.filter((call) => call === 'abort')).toHaveLength(4);
        expect(calls.at(-1)).toBe('end');
    });

    it('rethrows any other error after one abort, without a retry', async () => {
        const { calls, host } = scriptedSession();
        const failure = new Error('the change threw');
        const { state, body } = scriptedBody([failure]);
        await expect(runInTransaction(host, body, instantPolicy().policy)).rejects.toBe(failure);
        expect(state.runs).toBe(1);
        expect(calls).toEqual(['start', 'abort', 'end']);
    });

    it('retries only the commit when its result is unknown', async () => {
        const { calls, host } = scriptedSession([unknownCommitError()]);
        const { state, body } = scriptedBody([]);
        await expect(runInTransaction(host, body, instantPolicy().policy)).resolves.toBe('done');
        expect(state.runs).toBe(1);
        expect(calls).toEqual(['start', 'commit', 'commit', 'end']);
    });

    it('reports an unknown outcome when the commit stays unknown, and does not run the body again', async () => {
        const last = unknownCommitError();
        const { calls, host } = scriptedSession([unknownCommitError(), unknownCommitError(), last]);
        const { state, body } = scriptedBody([]);
        const failed = runInTransaction(host, body, instantPolicy({ maxCommitAttempts: 3 }).policy);
        await expect(failed).rejects.toBeInstanceOf(TransactionOutcomeUnknownError);
        await expect(failed).rejects.toMatchObject({ cause: last });
        expect(state.runs).toBe(1);
        expect(calls).toEqual(['start', 'commit', 'commit', 'commit', 'end']);
    });

    it('runs the whole transaction again when the commit fails transiently', async () => {
        const { calls, host } = scriptedSession([transientError()]);
        const { state, body } = scriptedBody([]);
        await expect(runInTransaction(host, body, instantPolicy().policy)).resolves.toBe('done');
        expect(state.runs).toBe(2);
        expect(calls).toEqual(['start', 'commit', 'start', 'commit', 'end']);
    });

    it('rethrows a commit error that carries neither label', async () => {
        const failure = new MongoServerError({ message: 'TransactionTooOld', code: 225 });
        const { host } = scriptedSession([failure]);
        await expect(runInTransaction(host, async () => 'done', instantPolicy().policy)).rejects.toBe(failure);
    });

    it('hands the body the number of the attempt', async () => {
        const { host } = scriptedSession();
        const attempts: number[] = [];
        const body = async (_session: unknown, attempt: TransactionAttempt) => {
            attempts.push(attempt.number);
            if (attempt.number < 3) throw transientError();
        };
        await runInTransaction(host, body, instantPolicy().policy);
        expect(attempts).toEqual([1, 2, 3]);
    });

    it('says what is wrong with a standalone server instead of the driver error', async () => {
        const { host } = scriptedSession();
        const refusal = new MongoServerError({ message: 'Transaction numbers are only allowed on a replica set member or mongos', code: 20 });
        const failed = runInTransaction(host, scriptedBody([refusal]).body, instantPolicy().policy);
        await expect(failed).rejects.toThrow(/standalone server.*start-test-mongo\.sh/);
        await expect(failed).rejects.toMatchObject({ cause: refusal });
    });
});

describe('runInTransaction — the time an attempt may take', () => {
    const timedOut = () => new MongoOperationTimeoutError('Timed out during socket read (299ms)');
    const budgets = { attemptBudgetMs: 2000, commitBudgetMs: 4000, giveUpAfterMs: 10_000 };

    function timedRun(commitFailures: Error[] = [], onCommit: (clock: ReturnType<typeof handClock>) => void = () => undefined) {
        const clock = handClock();
        const scripted = scriptedSession(commitFailures, () => onCommit(clock));
        const { policy } = instantPolicy({ ...budgets, maxAttempts: 25, nowMs: clock.nowMs });
        return { clock, policy, ...scripted };
    }

    it('tells the body how long the attempt has left, and gives the commit what is left of the commit budget', async () => {
        const { clock, policy, host, commitTimeouts } = timedRun();
        const left: number[] = [];
        const body = async (_session: unknown, attempt: TransactionAttempt) => {
            left.push(attempt.remainingMs());
            clock.advance(500);
            left.push(attempt.remainingMs());
        };
        await runInTransaction(host, body, policy);
        expect(left).toEqual([2000, 1500]);
        expect(commitTimeouts).toEqual([3500]);
    });

    it('refuses the body another operation once the attempt is out of time', async () => {
        const { clock, policy, host } = timedRun();
        const body = async (_session: unknown, attempt: TransactionAttempt) => {
            clock.advance(2000);
            attempt.remainingMs();
        };
        await expect(runInTransaction(host, body, { ...policy, maxAttempts: 1 })).rejects.toMatchObject({ cause: expect.any(AttemptOutOfTimeError) });
    });

    it('does not commit an attempt whose body took longer than its budget: it is aborted and run again', async () => {
        const { clock, policy, host, calls } = timedRun();
        const body = async (_session: unknown, attempt: TransactionAttempt) => {
            clock.advance(attempt.number === 1 ? 2000 : 10);
            return attempt.number;
        };
        await expect(runInTransaction(host, body, policy)).resolves.toBe(2);
        expect(calls).toEqual(['start', 'abort', 'start', 'commit', 'end']);
    });

    it('runs the body again when one of its operations timed out, and bounds the abort', async () => {
        const { policy, host, calls, abortTimeouts } = timedRun();
        const { state, body } = scriptedBody([timedOut()]);
        await expect(runInTransaction(host, body, policy)).resolves.toBe('done');
        expect(state.runs).toBe(2);
        expect(calls).toEqual(['start', 'abort', 'start', 'commit', 'end']);
        expect(abortTimeouts).toEqual([1000]);
    });

    it('repeats a commit that timed out — its result is unknown — with the time that is left', async () => {
        const { policy, host, calls, commitTimeouts } = timedRun([timedOut()], (clock) => clock.advance(1500));
        const { state, body } = scriptedBody([]);
        await expect(runInTransaction(host, body, policy)).resolves.toBe('done');
        expect(state.runs).toBe(1);
        expect(calls).toEqual(['start', 'commit', 'commit', 'end']);
        expect(commitTimeouts).toEqual([4000, 2500]);
    });

    it('stops repeating the commit when the commit budget is spent, and never runs the body again', async () => {
        const last = unknownCommitError();
        const { policy, host, calls } = timedRun([unknownCommitError(), last, unknownCommitError()], (clock) => clock.advance(2000));
        const { state, body } = scriptedBody([]);
        const failed = runInTransaction(host, body, { ...policy, maxCommitAttempts: 10 });
        await expect(failed).rejects.toBeInstanceOf(TransactionOutcomeUnknownError);
        await expect(failed).rejects.toMatchObject({ cause: last });
        expect(state.runs).toBe(1);
        expect(calls).toEqual(['start', 'commit', 'commit', 'end']);
    });

    it('sends no commit again when the wait before it used up the commit budget: a timeout of zero or less is no limit to the driver', async () => {
        const first = unknownCommitError();
        const { clock, policy, host, calls, commitTimeouts } = timedRun([first], (ticking) => ticking.advance(3990));
        const { body } = scriptedBody([]);
        // 10 ms are left when the commit comes back unknown; the back-off takes 20.
        const failed = runInTransaction(host, body, { ...policy, sleep: async () => clock.advance(20) });
        await expect(failed).rejects.toBeInstanceOf(TransactionOutcomeUnknownError);
        await expect(failed).rejects.toMatchObject({ cause: first });
        expect(calls).toEqual(['start', 'commit', 'end']);
        expect(commitTimeouts).toEqual([4000]);
    });

    it('gives a repeated commit the time that is left after the wait, not before it', async () => {
        const { clock, policy, host, commitTimeouts } = timedRun([unknownCommitError()], (ticking) => ticking.advance(1000));
        const { body } = scriptedBody([]);
        await runInTransaction(host, body, { ...policy, sleep: async () => clock.advance(300) });
        expect(commitTimeouts).toEqual([4000, 2700]);
    });

    it('does not send a first commit with no time left: the attempt is aborted and run again', async () => {
        const { clock, policy, host, calls, commitTimeouts } = timedRun();
        const state = { runs: 0 };
        // A commit budget shorter than the attempt's, so the body can return in time and still leave the commit nothing.
        const body = async () => {
            state.runs += 1;
            clock.advance(state.runs === 1 ? 1500 : 10);
        };
        await runInTransaction(host, body, { ...policy, commitBudgetMs: 1000 });
        expect(calls).toEqual(['start', 'abort', 'start', 'commit', 'end']);
        expect(commitTimeouts).toEqual([990]);
    });

    it('starts no further attempt once the whole call has taken too long', async () => {
        const { clock, policy, host } = timedRun();
        const state = { runs: 0 };
        const body = async () => {
            state.runs += 1;
            clock.advance(4000);
            throw timedOut();
        };
        const failed = runInTransaction(host, body, policy);
        await expect(failed).rejects.toBeInstanceOf(TransactionRetriesExhaustedError);
        await expect(failed).rejects.toMatchObject({ attempts: 3 });
        expect(state.runs).toBe(3);
    });
});

describe('transactionBackoffMs', () => {
    it('doubles from 5 ms and stops growing at 50 ms', () => {
        expect([1, 2, 3, 4, 5, 6, 25].map((attempt) => transactionBackoffMs(attempt, () => 1))).toEqual([5, 10, 20, 40, 50, 50, 50]);
    });

    it('waits between half and all of the step, so two losers of one conflict do not retry together', () => {
        expect(transactionBackoffMs(3, () => 0)).toBe(10);
        expect(transactionBackoffMs(3, () => 0.5)).toBe(15);
    });
});

describe('isRetryableInTransaction', () => {
    it.each([
        ['a transient transaction error', transientError(), true],
        ['a retry the body asked for', new RetryTransactionError('again'), true],
        ['an attempt that ran out of time', new AttemptOutOfTimeError(2000), true],
        ['an operation the driver timed out', new MongoOperationTimeoutError('Timed out during socket read'), true],
        ['an unknown commit result', unknownCommitError(), false],
        ['a duplicate key', new MongoServerError({ message: 'E11000', code: 11000 }), false],
        ['a plain error', new Error('no'), false],
    ])('%s', (_name, err, expected) => {
        expect(isRetryableInTransaction(err)).toBe(expected);
    });
});

describe('runInTransaction — against the replica set', () => {
    interface Counter {
        _id: string;
        n: number;
    }
    const counters = () => db.collection<Counter>('transactionRetryCounters');
    const client = () => db.client;

    beforeAll(async () => {
        await loadDataAccess('gtd_test');
        await db.createCollection('transactionRetryCounters');
    });

    afterAll(async () => {
        await closeDataAccess();
    });

    beforeEach(async () => {
        await counters().deleteMany({});
        await counters().insertOne({ _id: 'c', n: 0 });
    });

    /** Read, then write what was read plus one: lost unless the two happen in one transaction that is retried on a conflict. */
    async function incrementByReadThenWrite(session: ClientSession) {
        const stored = await counters().findOne({ _id: 'c' }, { session });
        await counters().updateOne({ _id: 'c' }, { $set: { n: (stored?.n ?? 0) + 1 } }, { session });
    }

    it('keeps what the body wrote once it returns', async () => {
        await runInTransaction(client(), incrementByReadThenWrite);
        expect(await counters().findOne({ _id: 'c' })).toMatchObject({ n: 1 });
    });

    it('keeps nothing of a body that throws', async () => {
        const failing = async (session: ClientSession) => {
            await incrementByReadThenWrite(session);
            throw new Error('after the write');
        };
        await expect(runInTransaction(client(), failing)).rejects.toThrow('after the write');
        expect(await counters().findOne({ _id: 'c' })).toMatchObject({ n: 0 });
    });

    it('cuts off an operation that outlasts the attempt, and runs the body again on the same session', async () => {
        const slowOnce = async (session: ClientSession, attempt: TransactionAttempt) => {
            // The server sleeps per document scanned; only the first attempt asks it to.
            const filter = attempt.number === 1 ? { $where: 'sleep(6000) || true' } : {};
            await counters().find(filter, { session, timeoutMS: attempt.remainingMs() }).toArray();
            await counters().updateOne({ _id: 'c' }, { $inc: { n: 1 } }, { session, timeoutMS: attempt.remainingMs() });
            return attempt.number;
        };
        const started = performance.now();
        // A second of budget and a sleep six times as long: neither bound depends on how busy the machine is.
        const attempts = await runInTransaction(client(), slowOnce, { attemptBudgetMs: 1000 });
        expect(attempts).toBeGreaterThanOrEqual(2);
        expect(performance.now() - started).toBeLessThan(6000);
        expect(await counters().findOne({ _id: 'c' })).toMatchObject({ n: 1 });
    }, 30_000);

    it('loses no increment when many transactions read and write one document at once', async () => {
        const writers = 12;
        const patient: Partial<TransactionPolicy> = { maxAttempts: 40 };
        await Promise.all(Array.from({ length: writers }, () => runInTransaction(client(), incrementByReadThenWrite, patient)));
        expect(await counters().findOne({ _id: 'c' })).toMatchObject({ n: writers });
    });
});
