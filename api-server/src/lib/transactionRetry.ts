import { setTimeout as sleepFor } from 'node:timers/promises';
import { type ClientSession, MongoError, MongoOperationTimeoutError, type TransactionOptions } from 'mongodb';
import { transactionSupportProblem } from './mongoDeployment.js';

/**
 * One Mongo transaction, retried the way the server asks for and no further.
 *
 * Mongo never makes a transaction wait for another one: the second writer of a document is
 * refused at once with a `TransientTransactionError`, and the cure is to run the whole body
 * again on a fresh snapshot. A commit whose answer was lost (`UnknownTransactionCommitResult`)
 * is different — the body must NOT run again, because the first run may have committed; only the
 * commit is repeated, which the server treats as the same commit.
 *
 * The driver's own `withTransaction` does both, but for up to 120 seconds; a request cannot wait
 * that long, and a writer that keeps losing is a bug to report, not to sit out. So both loops
 * here are counted, and running out is a typed error.
 *
 * They are also timed. What a transaction writes becomes visible when it commits, not when it was
 * written, so a caller that puts a timestamp into its writes (the op log does) needs the commit to
 * follow closely: an attempt that has taken too long is aborted and run again — with new
 * timestamps — rather than committed late, and a stalled connection costs one attempt, not the
 * process. The limits are in `TransactionPolicy`.
 */

/** The part of a session the loop drives. A `ClientSession` is one. */
export interface TransactionSession {
    startTransaction(options?: TransactionOptions): void;
    commitTransaction(options?: { timeoutMS?: number }): Promise<unknown>;
    abortTransaction(options?: { timeoutMS?: number }): Promise<unknown>;
    endSession(): Promise<unknown>;
}

/** One run of the body. */
export interface TransactionAttempt {
    /** 1 for the first run. */
    number: number;
    /**
     * Milliseconds this run has left. Every operation of the body passes it as its `timeoutMS`, so
     * the driver cuts the operation off (and drops its connection) when the run is out of time.
     * Throws `AttemptOutOfTimeError` when nothing is left.
     */
    remainingMs(): number;
}

/** What hands out sessions. A `MongoClient` is one. */
export interface TransactionHost<S extends TransactionSession> {
    startSession(): S;
}

export interface TransactionPolicy {
    /** Runs of the body, the first included. */
    maxAttempts: number;
    /** Commit calls per run. The driver already retries each one once on a retryable error. */
    maxCommitAttempts: number;
    /** A number in [0, 1), for the jitter. */
    random: () => number;
    sleep: (ms: number) => Promise<unknown>;
    /** How long the body of one run may take. A run past it is aborted and run again, never committed. */
    attemptBudgetMs: number;
    /** Counted from the start of the run: no commit is sent, or sent again, after this. */
    commitBudgetMs: number;
    /** Counted from the first run: no further run starts after this. */
    giveUpAfterMs: number;
    /** A clock that only goes forward, in milliseconds. */
    nowMs: () => number;
}

const DEFAULT_POLICY: TransactionPolicy = {
    // Mongo does not queue a transaction behind the one holding a document: the later one fails at
    // once and has to start over, and against a writer that commits back to back it loses most of
    // its runs however long it waits in between (measured: 3 of 4, and a loser of 17 runs in a
    // row, with three tight loops on one account). So: many short tries rather than a few long
    // waits. Twenty-five runs wait about a second in total, inside a request's budget.
    maxAttempts: 25,
    maxCommitAttempts: 3,
    random: Math.random,
    sleep: sleepFor,
    // Against the five seconds the pull holds its cursor back (`lib/pullHoldback.ts`): a commit
    // normally takes tens of milliseconds, so two seconds is already a stalled one, and the last
    // commit call ends a second before a device could have read past the timestamps of its ops.
    attemptBudgetMs: 2000,
    commitBudgetMs: 4000,
    giveUpAfterMs: 10_000,
    nowMs: () => performance.now(),
};

export const DEFAULT_NOW_MS = DEFAULT_POLICY.nowMs;
/** Runs a commit is allowed by default; what a caller that sizes its worst case counts with. */
export const DEFAULT_MAX_ATTEMPTS = DEFAULT_POLICY.maxAttempts;
/** Times one commit command is sent at most by default: once, and again while its answer is lost. */
export const DEFAULT_MAX_COMMIT_ATTEMPTS = DEFAULT_POLICY.maxCommitAttempts;

/** Enough for one round trip; an abort that takes longer is left to the server, which drops a transaction nobody ends. */
const ABORT_TIMEOUT_MS = 1000;

/**
 * `snapshot`: every read of the body sees one moment, so a decision made from two reads cannot
 * mix two versions. `majority`: the commit is acknowledged only once a failover cannot undo it —
 * a revision handed to a device must never be taken back.
 */
const TRANSACTION_OPTIONS: TransactionOptions = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' };

/** Thrown by a body that found the world changed under it in a way Mongo reports as something else (a duplicate key on a row another writer just created). */
export class RetryTransactionError extends Error {
    override name = 'RetryTransactionError';
}

/** The run has used up its time (`TransactionPolicy.attemptBudgetMs`). It is aborted and run again. */
export class AttemptOutOfTimeError extends RetryTransactionError {
    override name = 'AttemptOutOfTimeError';

    constructor(budgetMs: number) {
        super(`the transaction attempt took longer than its ${budgetMs} ms`);
    }
}

/** Every allowed run of the body lost to another writer or ran out of time. Nothing was committed. */
export class TransactionRetriesExhaustedError extends Error {
    override name = 'TransactionRetriesExhaustedError';
    readonly attempts: number;

    constructor(attempts: number, cause: unknown) {
        super(`transaction gave up after ${attempts} attempts that each lost to another writer or ran out of time`, { cause });
        this.attempts = attempts;
    }
}

/**
 * The commit was sent and no answer came back that says whether it took. The caller cannot tell
 * either; running the same changes again is safe only when they are idempotent.
 */
export class TransactionOutcomeUnknownError extends Error {
    override name = 'TransactionOutcomeUnknownError';

    constructor(cause: unknown) {
        super('transaction commit was sent but its result is unknown', { cause });
    }
}

const BACKOFF_FIRST_MS = 5;
const BACKOFF_MAX_MS = 50;

/**
 * How long to wait after losing run number `attempt`: 5 ms doubling to 50 ms, of which a random
 * half to all is waited, so the losers of one conflict do not come back at the same instant.
 */
export function transactionBackoffMs(attempt: number, random: () => number): number {
    const step = Math.min(BACKOFF_FIRST_MS * 2 ** (attempt - 1), BACKOFF_MAX_MS);
    return step * (0.5 + random() / 2);
}

const hasLabel = (err: unknown, label: string) => err instanceof MongoError && err.hasErrorLabel(label);

/**
 * True for an error of the BODY after which running it again is the right answer. A driver timeout
 * is one: nothing was committed, and the driver has dropped the connection the operation hung on.
 * (For a commit the same timeout means "result unknown" — see `commit`.)
 */
export function isRetryableInTransaction(err: unknown): boolean {
    return err instanceof RetryTransactionError || err instanceof MongoOperationTimeoutError || hasLabel(err, 'TransientTransactionError');
}

const ILLEGAL_OPERATION = 20;

/** A standalone mongod refusing the first statement of a transaction. */
function isStandaloneRefusal(err: unknown): boolean {
    return err instanceof MongoError && err.code === ILLEGAL_OPERATION && err.message.includes('Transaction numbers');
}

interface TransactionRun<S extends TransactionSession, T> {
    session: S;
    body: (session: S, attempt: TransactionAttempt) => Promise<T>;
    policy: TransactionPolicy;
    /** When the first run began, on the policy's clock. */
    startedMs: number;
}

/** One run with the moment it began. */
interface TimedAttempt {
    number: number;
    startedMs: number;
}

/** How one run ended: committed, or lost to another writer and worth running again. */
type RunOutcome<T> = { committed: true; value: T } | { committed: false; lostTo: unknown };

/**
 * Runs `body` in a transaction and commits it. `body` must pass the session to every operation
 * it makes, must be safe to run more than once (it is, on a conflict), and must do nothing that
 * a rollback cannot undo — no Google call, no notification.
 */
export async function runInTransaction<S extends TransactionSession = ClientSession, T = void>(
    host: TransactionHost<S>,
    body: (session: S, attempt: TransactionAttempt) => Promise<T>,
    policy: Partial<TransactionPolicy> = {},
): Promise<T> {
    const session = host.startSession();
    const merged = { ...DEFAULT_POLICY, ...policy };
    try {
        return await runFromAttempt(1, { session, body, policy: merged, startedMs: merged.nowMs() });
    } finally {
        await session.endSession();
    }
}

async function runFromAttempt<S extends TransactionSession, T>(attempt: number, run: TransactionRun<S, T>): Promise<T> {
    const outcome = await runOnce(attempt, run);
    if (outcome.committed) {
        return outcome.value;
    }
    const isOutOfTime = run.policy.nowMs() - run.startedMs >= run.policy.giveUpAfterMs;
    if (attempt >= run.policy.maxAttempts || isOutOfTime) {
        throw new TransactionRetriesExhaustedError(attempt, outcome.lostTo);
    }
    await run.policy.sleep(transactionBackoffMs(attempt, run.policy.random));
    return runFromAttempt(attempt + 1, run);
}

async function runOnce<S extends TransactionSession, T>(number: number, run: TransactionRun<S, T>): Promise<RunOutcome<T>> {
    const attempt = { number, startedMs: run.policy.nowMs() };
    run.session.startTransaction(TRANSACTION_OPTIONS);
    const ran = await runBody(attempt, run);
    if (!ran.committed) {
        return ran;
    }
    const lostTo = await commitOrAbortUnsent(run, attempt);
    return lostTo === undefined ? ran : { committed: false, lostTo };
}

/** What is left of `budgetMs` for a run that began at `startedMs`, as a whole number the driver takes for a timeout. */
const leftOf = (budgetMs: number, startedMs: number, nowMs: number) => Math.floor(budgetMs - (nowMs - startedMs));

function attemptOf({ number, startedMs }: TimedAttempt, { attemptBudgetMs, nowMs }: TransactionPolicy): TransactionAttempt {
    const remainingMs = () => {
        const left = leftOf(attemptBudgetMs, startedMs, nowMs());
        if (left < 1) throw new AttemptOutOfTimeError(attemptBudgetMs);
        return left;
    };
    return { number, remainingMs };
}

/**
 * The body's result, not yet committed — or the conflict it lost to, with the transaction aborted.
 * A body that returns with its time used up counts as lost: committing it would make its writes
 * visible long after it stamped them. Any other error is rethrown after the abort.
 */
async function runBody<S extends TransactionSession, T>(timed: TimedAttempt, { session, body, policy }: TransactionRun<S, T>): Promise<RunOutcome<T>> {
    const attempt = attemptOf(timed, policy);
    try {
        const value = await body(session, attempt);
        attempt.remainingMs();
        return { committed: true, value };
    } catch (err) {
        // An abort that fails must not hide why the body failed; the server drops the transaction by itself.
        await session.abortTransaction({ timeoutMS: ABORT_TIMEOUT_MS }).catch(() => undefined);
        if (isRetryableInTransaction(err)) {
            return { committed: false, lostTo: err };
        }
        throw isStandaloneRefusal(err) ? new Error(transactionSupportProblem({}) ?? 'transactions are not supported', { cause: err }) : err;
    }
}

/** One call of the commit: which run it ends, which call of that run's commit it is, and how long it may wait. */
interface CommitCall {
    attempt: TimedAttempt;
    commitNumber: number;
    /** At least 1: the driver reads zero or less as "no limit". */
    timeoutMS: number;
}

/** A commit the driver gave up waiting for may have been applied all the same. */
const isCommitResultUnknown = (err: unknown) => hasLabel(err, 'UnknownTransactionCommitResult') || err instanceof MongoOperationTimeoutError;

const commitTimeLeft = ({ commitBudgetMs, nowMs }: TransactionPolicy, attempt: TimedAttempt) => leftOf(commitBudgetMs, attempt.startedMs, nowMs());

/** The first commit of a run — or, with no time left to send it, the abort: nothing was sent, so the run counts as lost. */
async function commitOrAbortUnsent<S extends TransactionSession, T>(run: TransactionRun<S, T>, attempt: TimedAttempt): Promise<unknown> {
    const timeoutMS = commitTimeLeft(run.policy, attempt);
    if (timeoutMS >= 1) {
        return commit(run, { attempt, commitNumber: 1, timeoutMS });
    }
    await run.session.abortTransaction({ timeoutMS: ABORT_TIMEOUT_MS }).catch(() => undefined);
    return new AttemptOutOfTimeError(run.policy.commitBudgetMs);
}

/**
 * Commits, repeating the commit alone while its result is unknown. Returns the conflict when the
 * commit itself lost to another writer (the server has already dropped the transaction, so there
 * is nothing to abort), and nothing when it took. Each call waits for what is left of the commit
 * budget and no longer.
 */
async function commit<S extends TransactionSession, T>(run: TransactionRun<S, T>, call: CommitCall): Promise<unknown> {
    try {
        await run.session.commitTransaction({ timeoutMS: call.timeoutMS });
        return undefined;
    } catch (err) {
        if (isCommitResultUnknown(err)) {
            return commitAgainOrGiveUp(run, call, err);
        }
        if (isRetryableInTransaction(err)) {
            return err;
        }
        throw err;
    }
}

/**
 * The commit was sent and its result is unknown: it is sent again after a short wait — unless the
 * tries or the time are used up, and then the outcome stays unknown (the run cannot be aborted or
 * run again: the commit may have taken). The time is read once, AFTER the wait: what was left
 * before it may be gone by the time the commit goes out.
 */
async function commitAgainOrGiveUp<S extends TransactionSession, T>(run: TransactionRun<S, T>, call: CommitCall, err: unknown): Promise<unknown> {
    const { maxCommitAttempts, sleep, random } = run.policy;
    if (call.commitNumber >= maxCommitAttempts) {
        throw new TransactionOutcomeUnknownError(err);
    }
    await sleep(transactionBackoffMs(call.commitNumber, random));
    const timeoutMS = commitTimeLeft(run.policy, call.attempt);
    if (timeoutMS < 1) {
        throw new TransactionOutcomeUnknownError(err);
    }
    return commit(run, { ...call, commitNumber: call.commitNumber + 1, timeoutMS });
}
