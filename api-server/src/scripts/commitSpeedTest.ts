/**
 * Operator CLI: how fast is the commit door (`lib/commitEntityChanges.ts`) on a given MongoDB,
 * next to the way the same rows are written today? The gate before the writers move to the door
 * (docs/plans/sync-convergence.md, Phase 2 step 3).
 *
 * THE CLUSTER IS SHARED WITH PRODUCTION. Staging and production are two databases on one Atlas
 * cluster of the free shared tier (docs/gcp-deploy-plan.md), so whatever this run takes of the
 * cluster, it takes from production's users too — although it writes only to `gtd_staging`. A free
 * cluster takes 100 read and write operations a second from everybody together, and makes a
 * connection that goes over wait one second (MongoDB Atlas documentation, "Atlas Free Cluster
 * Limits"; the page does not say whether an operation is a command or a document, so the
 * run counts a command as one and every document it writes or brings back as one more). It is
 * therefore small and paced by default:
 *   - about 6,400 document operations in about 1,500 commands; after every step it waits for as
 *     long as what the step sent takes at 20 operations a second: about 6 minutes next to the
 *     database, about 8 from a laptop 100 ms away;
 *   - what it waits for is what it really sent, booked from the driver's command events, one wait
 *     at a time also when two committers write side by side;
 *   - a commit of a single committer gets ONE run: one that stalls or conflicts is not sent again
 *     by the door's own retry, it fails and ends the run. Only the two committers of one account
 *     keep the door's retries (that is what their scenario measures): if every one of their 30
 *     commits needed all 25 runs, and every commit command were sent three times, the run would
 *     send about 11,600 operations instead of 6,400 and take about 10 minutes — the worst case,
 *     printed before the run starts;
 *   - its largest burst is one 200-row commit (603 operations), the size of a full sync push;
 *     writing 200 rows one by one, 600 round trips a commit, is never run — that side is
 *     extrapolated from the 50-row batch and labelled so; the rows that are written one by one
 *     are spread over the pace, row by row;
 *   - it pings before every commit and looks at every commit as it comes back: the run ends
 *     (INCONCLUSIVE) at the first commit that fails, at a scenario's first commit that is over the
 *     scenario's own limit, at a commit half a second slower than the ones before it, and when the
 *     ping slows down;
 *   - a commit delayed by about a second over an established median is CONSISTENT WITH the tier's
 *     limiter — not proof of it — and the report says so in plain words: what happened, and what
 *     it would mean for the gate;
 *   - it does not start until told the operator knows this: `--confirm-shared-cluster`, or the
 *     database name typed at the prompt. `--own-cluster` is for a cluster nobody else uses (the
 *     local container) and lifts the limit on the pace.
 *
 * It starts by creating a few rows and deleting them again, twice over: the one commit with the
 * door's cross-collection read (`$documents` + `$lookup`) and its tombstones. An operation the
 * tier REFUSES is reported by its name and is a FAIL of its own, from any distance.
 *
 * Safe by construction:
 *   - it works only in collections of its own, all named `zz_commit_speed_test_<run>_…`, which it
 *     creates and drops; it opens no other collection, to read or to write (every collection goes
 *     through `assertThrowawayCollectionName`);
 *   - it refuses a database whose name looks like production, and has no default database;
 *   - it drops its collections when it ends, fails, or is stopped with Ctrl+C or SIGTERM — and
 *     `--cleanup-only` drops whatever an earlier run left (killed, or disconnected), nothing else;
 *   - the connection string comes from the environment and is never printed.
 *
 * WHAT THE VERDICT IS WORTH. From a machine far from the database every commit is mostly network,
 * and the estimate for the API is only as good as the round trip is even: PASS is given only when
 * a limit is met with this machine's round trips counted at their fastest, FAIL only when it is
 * missed with them counted at their slowest, INCONCLUSIVE in between. A commit that failed is a
 * FAIL only next to the database; from afar it may have been the network. At 100 ms or more of
 * round trip, expect INCONCLUSIVE for the small commits; the run says so before it starts. For a
 * verdict, run this same script next to the database with `--in-region` — as a one-off Cloud Run
 * job from the staging image: api-server/README.md § Commit speed test. The flag is checked: with
 * a fastest ping above 15 ms the run was not made next to the database, and is INCONCLUSIVE.
 *
 * Usage (the variable is read by this process only; put it in the environment, not on the command line):
 *   cd api-server
 *   export COMMIT_SPEED_TEST_MONGO_URL='…the connection string of the cluster to measure…'
 *   npx tsx src/scripts/commitSpeedTest.ts --database gtd_staging --confirm-shared-cluster
 *
 *   --database <name>          The database to create the throwaway collections in. Required.
 *   --confirm-shared-cluster   You know the cluster also serves production. (Or type the database name when asked.)
 *   --own-cluster              The cluster serves nobody else; allows any --ops-per-second.
 *   --ops-per-second <n>       Pace, in document operations a second (default 20; at most 50 on a shared cluster).
 *   --in-region                The run is made next to the database: judge the measurements as they are.
 *   --in-region-rtt-ms <n>     Round trip between the API and its database, for the estimate (default 2; an assumption until measured in region).
 *   --quick                    A smoke run: too few commits to judge by. Its verdict is never PASS.
 *   --cleanup-only             Drop leftover throwaway collections and measure nothing.
 *
 * Exit code: 0 PASS, 1 FAIL, 3 INCONCLUSIVE, 2 refused or failed to run, 130 stopped.
 */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleepFor } from 'node:timers/promises';
import dayjs from 'dayjs';
import { type Db, MongoClient } from 'mongodb';
import { createEntityCommitter, type EntityCommitStore, type EntityCommitter, entityCommitStoreIn } from '../lib/commitEntityChanges.js';
import type { EntityChange } from '../lib/commitPlan.js';
import { KeyedMutex } from '../lib/keyedMutex.js';
import { transactionSupportProblem } from '../lib/mongoDeployment.js';
import { nextUpdatedTs } from '../lib/monotonicStamp.js';
import { allocateOpIdentity } from '../lib/opIdentity.js';
import type { TransactionPolicy } from '../lib/transactionRetry.js';
import type { ItemInterface } from '../types/entities.js';
import {
    assertThrowawayCollectionName,
    CHURN_COST,
    COST_PER_COMMIT,
    type CommitSeen,
    type CommitterRun,
    DEFAULT_PLAN,
    databaseNameProblem,
    documentsReturned,
    failureTextOf,
    GATE_LIMITS,
    gateVerdict,
    HELD_UP_AFTER_MS,
    loadProblem,
    type Measured,
    operationsStarted,
    PING_SAMPLES,
    paceDelayMs,
    parseSpeedTestArgs,
    QUICK_PLAN,
    refusedOperationOf,
    renderPreflight,
    renderReport,
    roundTripOf,
    type ScenarioName,
    type ScenarioPlan,
    type ScenarioResult,
    SEED_CHUNK_ROWS,
    SEED_ROWS,
    type Sent,
    type SpeedTestOptions,
    type SpeedTestReport,
    type StopSign,
    safeErrorText,
    stopSignAfter,
    THROWAWAY_PREFIX,
    throttlingSigns,
    throwawayPrefixOfRun,
    WARM_UP_PINGS,
    type Writer,
} from './commitSpeedTestReport.js';

export interface SpeedTestRun {
    /** A database of a client created with `monitorCommands: true` — what the run sends is booked from its command events. */
    db: Db;
    /** Names this run's collections; letters and digits only. */
    runId: string;
    plan: readonly ScenarioPlan[];
    options: Pick<SpeedTestOptions, 'inRegionRttMs' | 'measuredInRegion' | 'opsPerSecond' | 'quick'>;
    isStopRequested: () => boolean;
    /** Where the lines printed before the first commit go. */
    log: (line: string) => void;
    /** The wait between steps that keeps the run at its pace. The CLI's ends early when the run is stopped. */
    sleep?: (ms: number) => Promise<unknown>;
    /** One plain round trip, in milliseconds. Defaults to a `ping` command on `db`. */
    ping?: () => Promise<number>;
    /** The door that is measured, over the run's throwaway collections, with the retry policy the scenario is given. Defaults to a committer as the server builds its own. */
    committerOf?: (store: EntityCommitStore, policy: Partial<TransactionPolicy>) => EntityCommitter;
    /** How much longer than the commits before it a commit must take for the run to stop there. Defaults to half the tier's cooldown. */
    heldUpAfterMs?: number;
    /** What the first commit of a scenario may take through the door. Defaults to the scenario's own limit. */
    firstCommitLimitOf?: (scenario: ScenarioName) => number;
}

/**
 * A commit nobody contends with is given one run. The door's own retry would send a commit that
 * stalls again and again — up to 25 times its operations — before any rule of this run saw it;
 * on a cluster shared with production the first stall is the reason to stop, not to repeat.
 */
const SINGLE_COMMITTER_POLICY: Partial<TransactionPolicy> = { maxAttempts: 1 };
/** Two committers of one account conflict by design: how the door's retries cope is what their scenario measures. */
const CONTENDED_POLICY: Partial<TransactionPolicy> = {};

class SpeedTestStopped extends Error {
    override name = 'SpeedTestStopped';
}

const collectionsOf = (store: EntityCommitStore) => [...Object.values(store.rows), store.heads, store.tombstones, store.deletedAccounts, store.operations];

/** The door's collections under this run's prefix — each name checked, so a wrong prefix cannot reach a real collection. */
function throwawayStore(db: Db, prefix: string): EntityCommitStore {
    const store = entityCommitStoreIn(db, prefix);
    collectionsOf(store).forEach((collection) => {
        assertThrowawayCollectionName(collection.collectionName);
    });
    return store;
}

/**
 * Drops the speed test's collections under `prefix` — by default those of every run — and returns
 * their names. The server filters by name, so not even the names of other collections come back.
 */
export async function dropThrowawayCollections(db: Db, prefix: string = THROWAWAY_PREFIX): Promise<string[]> {
    assertThrowawayCollectionName(`${prefix}x`);
    const listed = await db.listCollections({ name: { $regex: `^${prefix}` } }, { nameOnly: true }).toArray();
    const names = listed.map(({ name }) => name).filter((name) => name.startsWith(prefix));
    await names.reduce<Promise<unknown>>((done, name) => done.then(() => dropThrowawayCollection(db, name)), Promise.resolve());
    return names;
}

function dropThrowawayCollection(db: Db, name: string): Promise<boolean> {
    assertThrowawayCollectionName(name);
    return db.collection(name).drop();
}

/** The clean-up at the end of a run. One that fails must not pass unnoticed: the collections stay until somebody drops them. */
async function dropOrSayHow(db: Db, prefix: string): Promise<void> {
    try {
        await dropThrowawayCollections(db, prefix);
    } catch (err) {
        const how = 'They hold only rows of the speed test; drop them by running again with --cleanup-only';
        throw new Error(`[speed-test] could not drop the throwaway collections (${safeErrorText(err)}). ${how}`, { cause: err });
    }
}

/**
 * The collections, created up front (a transaction should not be the one to create them), with
 * about the index load the real ones carry on every write — the keys of the items and operations
 * indexes that every row has a value for.
 */
async function createCollections(store: EntityCommitStore): Promise<void> {
    await Promise.all(collectionsOf(store).map((collection) => collection.createIndex({ user: 1 })));
    await store.rows.item.createIndexes([
        { key: { user: 1, status: 1 } },
        { key: { user: 1, updatedTs: 1, _id: 1 } },
        { key: { user: 1, rank: 1 } },
        { key: { user: 1, routineId: 1 } },
    ]);
    await store.operations.createIndexes([
        { key: { user: 1, ts: 1, _id: 1 } },
        { key: { user: 1, ts: 1 } },
        { key: { user: 1, entityType: 1, entityId: 1, ts: 1 } },
    ]);
    await store.tombstones.createIndex({ user: 1, rev: 1 });
}

/** A row about the size of a real item with a paragraph of notes. */
function seedItem(userId: string, key: string): ItemInterface & { _id: string } {
    const createdTs = dayjs().toISOString();
    return {
        _id: `${userId}-${key}`,
        user: userId,
        status: 'nextAction',
        title: `Speed test row ${key}`,
        notes: 'Synthetic notes, about as long as a paragraph somebody would really write on a task. '.repeat(4),
        energy: 'medium',
        time: 15,
        rank: `a${key.padStart(8, '0')}`,
        createdTs,
        updatedTs: createdTs,
    };
}

interface Account {
    userId: string;
    entityIds: readonly string[];
}

/** What the run has sent and seen so far. Written to as the run goes: its pace and its decision to stop are read from it. */
interface Ledger {
    /** Booked from the client's command events; `dataCommands` are the round trips of commits alone (no pings). */
    sent: Sent & { dataCommands: number };
    /** The part of `sent.documentOperations` the run has already waited for. */
    waitedForOperations: number;
    /** One wait for the pace at a time: two committers waiting side by side would send at twice the pace. */
    waits: KeyedMutex;
    pingBeforeMs: number[];
    pingDuringMs: number[];
    /** Why the run is ending before its last commit; empty while it is not. */
    stoppedEarly: StopSign[];
}

interface Workbench {
    run: SpeedTestRun;
    store: EntityCommitStore;
    accounts: Record<Writer, Account>;
    ledger: Ledger;
    ping: () => Promise<number>;
    sleep: (ms: number) => Promise<unknown>;
}

const DATA_COMMANDS: ReadonlySet<string> = new Set([
    'find',
    'getMore',
    'aggregate',
    'insert',
    'update',
    'delete',
    'findAndModify',
    'commitTransaction',
    'abortTransaction',
]);

/**
 * Books every command the client sends, and every document a read brings back, as they happen —
 * so a commit that is retried, or fails half way, is booked for what it really sent and not for
 * what one clean run of it was planned to cost. Returns how to stop booking.
 */
function bookWhatIsSent(db: Db, sent: Ledger['sent']): () => void {
    const onStarted = ({ commandName, command }: { commandName: string; command: Record<string, unknown> }) => {
        sent.commands += 1;
        sent.documentOperations += operationsStarted(commandName, command);
        sent.dataCommands += DATA_COMMANDS.has(commandName) ? 1 : 0;
    };
    const onSucceeded = ({ reply }: { reply: unknown }) => {
        sent.documentOperations += documentsReturned(reply);
    };
    db.client.on('commandStarted', onStarted);
    db.client.on('commandSucceeded', onSucceeded);
    return () => {
        db.client.off('commandStarted', onStarted);
        db.client.off('commandSucceeded', onSucceeded);
    };
}

async function waitForWhatWasSent({ run, ledger, sleep }: Pick<Workbench, 'run' | 'ledger' | 'sleep'>): Promise<void> {
    const operations = ledger.sent.documentOperations - ledger.waitedForOperations;
    ledger.waitedForOperations = ledger.sent.documentOperations;
    if (operations > 0) {
        await sleep(paceDelayMs({ operations, opsPerSecond: run.options.opsPerSecond }));
    }
}

/**
 * Waits for what was sent since the last wait, at the run's pace — after any wait already going
 * on, so that the waits of two committers add up instead of overlapping. Resolves to the time it
 * took, the queueing included.
 */
async function paced(bench: Pick<Workbench, 'run' | 'ledger' | 'sleep'>): Promise<number> {
    const startedAt = performance.now();
    await bench.ledger.waits.withLock('pace', () => waitForWhatWasSent(bench));
    return performance.now() - startedAt;
}

const chunksOf = <T>(elements: readonly T[], size: number): T[][] =>
    Array.from({ length: Math.ceil(elements.length / size) }, (_, index) => elements.slice(index * size, (index + 1) * size));

/** The account's rows, inserted a few at a time with the wait for the pace in between: seeding is not measured, and must not be the run's largest burst. */
async function seedAccount(bench: Pick<Workbench, 'run' | 'ledger' | 'sleep' | 'store'>, writer: Writer): Promise<Account> {
    const rows = Array.from({ length: SEED_ROWS[writer] }, (_, index) => seedItem(writer, `row-${index}`));
    await chunksOf(rows, SEED_CHUNK_ROWS).reduce<Promise<unknown>>(async (done, chunk) => {
        await done;
        await bench.store.rows.item.insertMany(chunk);
        await paced(bench);
    }, Promise.resolve());
    return { userId: writer, entityIds: rows.map(({ _id }) => _id) };
}

/** One commit of a scenario: which rows, and a title no earlier commit gave them — so every row really changes. */
interface CommitSpec {
    userId: string;
    entityIds: readonly string[];
    title: string;
}

const retitle = ({ entityIds, title }: CommitSpec): EntityChange[] =>
    entityIds.map((entityId) => ({ entityType: 'item', entityId, change: (current) => (current ? { ...current, title } : 'unchanged') }));

/** What a commit hands back to the run: the transaction runs it took, and the time it spent waiting for the pace — which is the run's, not the commit's. */
interface CommitDone {
    attempts: number;
    pausedMs: number;
}

/** One commit the run is about to make. */
type PlannedCommit = () => Promise<CommitDone>;

const throughDoor =
    (committer: EntityCommitter, userId: string, changes: readonly EntityChange[]): PlannedCommit =>
    async () => {
        const { attempts } = await committer.commitEntityChanges(userId, { deviceId: 'commit-speed-test' }, changes);
        return { attempts, pausedMs: 0 };
    };

/**
 * One row the way `/sync/push` applies an op today: read the stored row, replace it if it has not
 * moved, log the op — three round trips, no transaction, the client's default write concern.
 */
async function writeRowAsToday(store: EntityCommitStore, { userId, title }: CommitSpec, entityId: string): Promise<void> {
    const current = await store.rows.item.findOne({ _id: entityId, user: userId });
    if (!current) {
        throw new Error('[speed-test] a seeded row is missing');
    }
    const { updatedTs: storedTs } = current;
    const next = { ...current, title, updatedTs: nextUpdatedTs(storedTs, dayjs().toISOString()) };
    await store.rows.item.replaceOne({ _id: entityId, user: userId, updatedTs: storedTs }, next);
    const { id, ts } = allocateOpIdentity();
    // Cast: `next` is the item row read back from the throwaway items collection.
    await store.operations.insertOne({
        _id: id,
        user: userId,
        deviceId: 'commit-speed-test',
        ts,
        entityType: 'item',
        entityId,
        opType: 'update',
        snapshot: next as unknown as ItemInterface,
    });
}

/**
 * The rows of one commit, one after the other, as a push batch is applied today — with the wait
 * for the pace after every row, so that 150 round trips do not reach the cluster as one burst.
 * The waits are handed back and taken off the commit's time.
 */
const asToday =
    (bench: Workbench, spec: CommitSpec): PlannedCommit =>
    () =>
        spec.entityIds.reduce<Promise<CommitDone>>(
            async (done, entityId) => {
                const { attempts, pausedMs } = await done;
                await writeRowAsToday(bench.store, spec, entityId);
                return { attempts, pausedMs: pausedMs + (await paced(bench)) };
            },
            Promise.resolve({ attempts: 1, pausedMs: 0 }),
        );

/** The pings looked at for "is the cluster slowing down now": enough that one slow one does not decide. */
const RECENT_PINGS = 5;

function pingSlowdownSigns({ pingBeforeMs, pingDuringMs }: Ledger): string[] {
    const recent = pingDuringMs.slice(-RECENT_PINGS);
    return recent.length < RECENT_PINGS ? [] : throttlingSigns({ pingBeforeMs, pingAfterMs: recent, scenarios: [] });
}

const hasStopped = ({ ledger }: Pick<Workbench, 'ledger'>) => ledger.stoppedEarly.length > 0;

/** Before every commit: has the operator stopped the run (that ends it), has the run stopped itself, is the cluster still as fast as when the run began? */
function mayGoOn(bench: Workbench): boolean {
    if (bench.run.isStopRequested()) {
        throw new SpeedTestStopped('stopped before the run finished');
    }
    if (hasStopped(bench)) {
        return false;
    }
    bench.ledger.stoppedEarly.push(...pingSlowdownSigns(bench.ledger).map((text) => ({ text })));
    return !hasStopped(bench);
}

const failed = (err: unknown): Pick<CommitSeen, 'attempts' | 'failure' | 'refusal'> & { pausedMs: number } => {
    const refusal = refusedOperationOf(err);
    return { attempts: 0, pausedMs: 0, failure: failureTextOf(err), ...(refusal === null ? {} : { refusal }) };
};

/** A ping, then the commit with its time taken, then the wait for what it sent. A commit that fails is an outcome, not the end of the run. */
async function timed(bench: Workbench, commit: PlannedCommit): Promise<CommitSeen> {
    bench.ledger.pingDuringMs.push(await bench.ping());
    const startedAt = performance.now();
    const { pausedMs, ...outcome } = await commit().catch(failed);
    const elapsedMs = performance.now() - startedAt - pausedMs;
    await paced(bench);
    return { elapsedMs, ...outcome };
}

/** The commits one committer makes in one scenario, and what the run needs to know to judge each as it comes back. */
interface CommitterPlan {
    run: CommitterRun;
    commits: readonly PlannedCommit[];
}

/** One committer's commits, one after the other — until one of them is a reason to stop (`stopSignAfter`), here or beside it. */
function inSequence(bench: Workbench, { run, commits }: CommitterPlan): Promise<CommitSeen[]> {
    return commits.reduce<Promise<CommitSeen[]>>(async (done, commit) => {
        const seen = await done;
        if (!mayGoOn(bench)) {
            return seen;
        }
        const next = [...seen, await timed(bench, commit)];
        const sign = stopSignAfter(run, next);
        bench.ledger.stoppedEarly.push(...(sign ? [sign] : []));
        return next;
    }, Promise.resolve([]));
}

const average = (total: number, count: number) => (count > 0 ? total / count : 0);

/** What was booked while a committer plan ran: the round trips of its commits together, and the fewest one of them makes. */
interface RoundTrips {
    total: number;
    least: number;
}

function measuredFrom(seen: readonly CommitSeen[], roundTrips: RoundTrips): Measured {
    const succeeded = seen.filter(({ failure }) => failure === undefined);
    const [firstFailure] = seen.flatMap(({ failure }) => (failure === undefined ? [] : [failure]));
    const [refusal] = seen.flatMap((commit) => (commit.refusal === undefined ? [] : [commit.refusal]));
    return {
        samplesMs: succeeded.map(({ elapsedMs }) => elapsedMs),
        roundTripsPerCommit: average(roundTrips.total, seen.length),
        leastRoundTrips: roundTrips.least,
        attemptsPerCommit: average(
            succeeded.reduce((sum, { attempts }) => sum + attempts, 0),
            succeeded.length,
        ),
        mostAttempts: Math.max(1, ...succeeded.map(({ attempts }) => attempts)),
        failedCommits: seen.length - succeeded.length,
        ...(firstFailure === undefined ? {} : { firstFailure }),
        ...(refusal === undefined ? {} : { refusal }),
    };
}

/** The committers' commits in the order they were made: every first commit, then every second — so the halves of a scenario are earlier and later ones. */
const inTimeOrder = (perCommitter: readonly CommitSeen[][]): CommitSeen[] =>
    Array.from({ length: Math.max(0, ...perCommitter.map(({ length }) => length)) }).flatMap((_, index) =>
        perCommitter.flatMap((seen) => seen.slice(index, index + 1)),
    );

/** Runs every committer's commits — committers side by side — and reads the result off the timings and the commands booked meanwhile. */
async function measure(bench: Workbench, committers: readonly CommitterPlan[], leastRoundTrips: number): Promise<Measured> {
    const roundTripsBefore = bench.ledger.sent.dataCommands;
    const seen = inTimeOrder(await Promise.all(committers.map((committer) => inSequence(bench, committer))));
    return measuredFrom(seen, { total: bench.ledger.sent.dataCommands - roundTripsBefore, least: leastRoundTrips });
}

/** The commits of one kind a scenario makes: who writes them and what one of them costs. */
interface CommitKind {
    scenario: ScenarioPlan;
    writer: Writer;
    cost: { commands: number; documentOperations: number };
}

const gateLimitOf = (scenario: ScenarioName) => GATE_LIMITS[scenario].p95Ms;

/** What `stopSignAfter` is told about a committer: the size of its commits, and what their round trips alone take from here. */
function committerRunOf({ run, ledger }: Workbench, { scenario, writer, cost }: CommitKind): CommitterRun {
    const { highMs } = roundTripOf([...ledger.pingBeforeMs, ...ledger.pingDuringMs]);
    return {
        scenario: scenario.name,
        writer,
        committers: scenario.committers,
        operations: cost.documentOperations,
        networkMs: cost.commands * highMs,
        heldUpAfterMs: run.heldUpAfterMs ?? HELD_UP_AFTER_MS,
        // The rows one by one have no limit of their own: they are what the door is compared with.
        ...(writer === 'door' ? { firstCommitLimitMs: (run.firstCommitLimitOf ?? gateLimitOf)(scenario.name) } : {}),
    };
}

/**
 * The commit specs of a scenario for one writer: per committer, `samples` commits. Each committer
 * changes its own rows of the one account — two instances contend for the account's counter, not
 * for a row, which is the contention every pair of concurrent commits has.
 */
function specsOf({ accounts }: Workbench, scenario: ScenarioPlan, writer: Writer): CommitSpec[][] {
    const account = accounts[writer];
    return Array.from({ length: scenario.committers }, (_, committer) => {
        const entityIds = account.entityIds.slice(committer * scenario.rows, (committer + 1) * scenario.rows);
        return Array.from({ length: scenario.samples[writer] }, (_, commit) => ({
            userId: account.userId,
            entityIds,
            title: `${scenario.name}/${writer}/${committer}/${commit}`,
        }));
    });
}

const asTheServerBuildsItsOwn: NonNullable<SpeedTestRun['committerOf']> = (store, policy) => createEntityCommitter(() => store, policy);

/** A committer of its own, as a server instance has — with one run per commit unless the scenario has committers that contend. */
const newCommitter = ({ run, store }: Workbench, { committers }: ScenarioPlan) =>
    (run.committerOf ?? asTheServerBuildsItsOwn)(store, committers > 1 ? CONTENDED_POLICY : SINGLE_COMMITTER_POLICY);

function measureDoor(bench: Workbench, scenario: ScenarioPlan): Promise<Measured> {
    const run = committerRunOf(bench, { scenario, writer: 'door', cost: COST_PER_COMMIT.door(scenario.rows) });
    // A committer of its own per writer: one committer would queue its commits in memory, and two instances cannot.
    const committers = specsOf(bench, scenario, 'door').map((ofCommitter) => {
        const committer = newCommitter(bench, scenario);
        return { run, commits: ofCommitter.map((spec) => throughDoor(committer, spec.userId, retitle(spec))) };
    });
    return measure(bench, committers, COST_PER_COMMIT.door(scenario.rows).commands);
}

/**
 * Rows created and then deleted, the same ids every time: the first commit of the run sends the
 * door's read for rows that are new (`$documents` + `$lookup`), a delete leaves tombstones, and
 * from the second round on a create takes them away again.
 */
function measureChurn(bench: Workbench, scenario: ScenarioPlan): Promise<Measured> {
    const { userId } = bench.accounts.door;
    const rows = Array.from({ length: scenario.rows }, (_, index) => seedItem(userId, `churn-${index}`));
    const create: EntityChange[] = rows.map((row) => ({ entityType: 'item', entityId: row._id, change: (current) => current ?? row }));
    const remove: EntityChange[] = rows.map((row) => ({ entityType: 'item', entityId: row._id, change: () => 'delete' }));
    const committer = newCommitter(bench, scenario);
    const commits = Array.from({ length: scenario.samples.door }).flatMap(() => [create, remove].map((changes) => throughDoor(committer, userId, changes)));
    const [create1, remove1] = [CHURN_COST.create(scenario.rows), CHURN_COST.remove(scenario.rows)];
    const run = committerRunOf(bench, { scenario, writer: 'door', cost: remove1 });
    return measure(bench, [{ run, commits }], Math.min(create1.commands, remove1.commands));
}

/** Null when the plan does not run this scenario one by one. */
async function measureToday(bench: Workbench, scenario: ScenarioPlan): Promise<Measured | null> {
    if (scenario.samples.today === 0) {
        return null;
    }
    const cost = COST_PER_COMMIT.today(scenario.rows);
    const run = committerRunOf(bench, { scenario, writer: 'today', cost });
    const committers = specsOf(bench, scenario, 'today').map((ofCommitter) => ({ run, commits: ofCommitter.map((spec) => asToday(bench, spec)) }));
    return measure(bench, committers, cost.commands);
}

/** Through the door, then — unless the run has stopped itself meanwhile — the same rows as they are written today. */
async function measureScenario(bench: Workbench, scenario: ScenarioPlan): Promise<ScenarioResult> {
    const door = await (scenario.name === 'churn' ? measureChurn : measureDoor)(bench, scenario);
    const today = hasStopped(bench) ? null : await measureToday(bench, scenario);
    const { name, rows, committers } = scenario;
    return { name, rows, committers, door, today, ...(hasStopped(bench) ? { cutShort: true } : {}) };
}

/** A scenario that ran to its end may still show the cluster slowing over its commits: then the run goes no further. */
function slowdownOver({ name, door }: ScenarioResult): StopSign[] {
    return throttlingSigns({ pingBeforeMs: [], pingAfterMs: [], scenarios: [{ name, samplesMs: door.samplesMs }] }).map((text) => ({ text }));
}

/** The next scenario, unless the run has stopped itself. */
async function measureNext(bench: Workbench, measured: readonly ScenarioResult[], scenario: ScenarioPlan): Promise<ScenarioResult[]> {
    if (hasStopped(bench)) {
        return [...measured];
    }
    const result = await measureScenario(bench, scenario);
    bench.ledger.stoppedEarly.push(...(result.cutShort ? [] : slowdownOver(result)));
    return [...measured, result];
}

async function pingOnce(db: Db): Promise<number> {
    const startedAt = performance.now();
    await db.command({ ping: 1 });
    return performance.now() - startedAt;
}

/** The plain round trip: a command the server answers without touching data. Waited for like everything else the run sends. */
async function pingSamples(bench: Pick<Workbench, 'run' | 'ledger' | 'sleep' | 'ping'>, count: number): Promise<number[]> {
    const pings = await Array.from({ length: count }).reduce<Promise<number[]>>(async (done) => [...(await done), await bench.ping()], Promise.resolve([]));
    await paced(bench);
    return pings;
}

async function measureAll(bench: Workbench): Promise<SpeedTestReport> {
    const { run, ledger } = bench;
    // Warms the connection pool, so the first samples do not pay for opening sockets.
    await pingSamples(bench, WARM_UP_PINGS);
    ledger.pingBeforeMs.push(...(await pingSamples(bench, PING_SAMPLES)));
    renderPreflight({ options: { ...PREFLIGHT_DEFAULTS, ...run.options }, plan: run.plan, pingsMs: ledger.pingBeforeMs }).forEach(run.log);
    const scenarios = await run.plan.reduce<Promise<ScenarioResult[]>>(async (done, scenario) => measureNext(bench, await done, scenario), Promise.resolve([]));
    const pingAfterMs = await pingSamples(bench, PING_SAMPLES);
    const { inRegionRttMs, measuredInRegion, quick } = run.options;
    const { commands, documentOperations } = ledger.sent;
    const { pingBeforeMs, pingDuringMs, stoppedEarly } = ledger;
    return { pingBeforeMs, pingDuringMs, pingAfterMs, inRegionRttMs, measuredInRegion, quick, sent: { commands, documentOperations }, scenarios, stoppedEarly };
}

/** The options the lines before the run do not read. */
const PREFLIGHT_DEFAULTS = { database: '', cleanupOnly: false, isSharedClusterConfirmed: false, isOwnCluster: false };

const newLedger = (): Ledger => ({
    sent: { commands: 0, documentOperations: 0, dataCommands: 0 },
    waitedForOperations: 0,
    waits: new KeyedMutex(),
    pingBeforeMs: [],
    pingDuringMs: [],
    stoppedEarly: [],
});

/** What the run sends is booked from the client's command events, and its pace follows the booking: a client without them would run unpaced, and say nothing. */
function assertReportsItsCommands(db: Db): void {
    if (!db.client.options.monitorCommands) {
        throw new Error(
            '[speed-test] the MongoClient must be created with monitorCommands: true — without its command events nothing is booked and the run is not paced',
        );
    }
}

/** Creates the throwaway collections, measures, and drops them — whatever happens in between. */
export async function runSpeedTest(run: SpeedTestRun): Promise<SpeedTestReport> {
    assertReportsItsCommands(run.db);
    const prefix = throwawayPrefixOfRun(run.runId);
    const store = throwawayStore(run.db, prefix);
    const ledger = newLedger();
    const setup = { run, store, ledger, sleep: run.sleep ?? ((ms: number) => sleepFor(ms)) };
    const stopBooking = bookWhatIsSent(run.db, ledger.sent);
    try {
        await createCollections(store);
        const accounts = { door: await seedAccount(setup, 'door'), today: await seedAccount(setup, 'today') };
        return await measureAll({ ...setup, accounts, ping: run.ping ?? (() => pingOnce(run.db)) });
    } finally {
        stopBooking();
        await dropOrSayHow(run.db, prefix);
    }
}

const EXIT_CODES = { PASS: 0, FAIL: 1, INCONCLUSIVE: 3 } as const;
const EXIT_REFUSED = 2;
const EXIT_STOPPED = 130;

async function assertRunsTransactions(db: Db): Promise<void> {
    const problem = transactionSupportProblem(await db.admin().command({ hello: 1 }));
    if (problem) {
        throw new Error(problem);
    }
}

/**
 * Ctrl+C or SIGTERM (what `kill` and a container platform send) asks the run to stop at the next
 * commit and ends the wait it may be in, so its `finally` still drops the collections. A second
 * signal kills the process.
 */
function stopOnSignal() {
    const stop = new AbortController();
    const onSignal = () => {
        stop.abort();
        console.log('\nStopping after the commit in flight, then dropping the throwaway collections… (again to kill; then run --cleanup-only)');
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    return {
        isStopRequested: () => stop.signal.aborted,
        // Resolves early when the run is stopped: the next step notices the stop itself.
        sleep: (ms: number) => sleepFor(ms, undefined, { signal: stop.signal }).catch(() => undefined),
    };
}

/** Who started the run: whether they can be asked a question, and how. */
export interface Operator {
    isInteractive: boolean;
    ask: (question: string) => Promise<string>;
}

async function askOnTerminal(question: string): Promise<string> {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
        return await terminal.question(question);
    } finally {
        terminal.close();
    }
}

const sharedClusterNotice = (database: string) =>
    [
        'This cluster may be shared with production: staging and production are two databases on ONE Atlas cluster of the free shared tier',
        `(docs/gcp-deploy-plan.md). The run writes only to throwaway collections named ${THROWAWAY_PREFIX}… in "${database}", but what it takes of the`,
        'cluster it takes from production’s users too. It is paced, no commit of a single committer is ever sent twice, and it stops by itself at the\nfirst commit that fails or takes much longer than the ones before it.',
    ].join('\n');

/** The run does not start until the operator has said they know whose cluster this is: by flag, or by typing the database name. */
async function assertOperatorKnowsTheCluster(options: SpeedTestOptions, operator: Operator): Promise<void> {
    if (options.isSharedClusterConfirmed || options.isOwnCluster) {
        return;
    }
    const notice = sharedClusterNotice(options.database);
    if (!operator.isInteractive) {
        throw new Error(`${notice}\nTo run it knowing that, pass --confirm-shared-cluster (or --own-cluster for a cluster nobody else uses)`);
    }
    const typed = await operator.ask(`${notice}\nType the database name (${options.database}) to go on: `);
    if (typed.trim() !== options.database) {
        throw new Error('Not confirmed; nothing was done');
    }
}

async function measureAndPrint(db: Db, options: SpeedTestOptions): Promise<number> {
    await assertRunsTransactions(db);
    console.log(sharedClusterNotice(options.database));
    console.log('Ctrl+C stops the run and cleans up.');
    const report = await runSpeedTest({
        db,
        runId: randomUUID().replaceAll('-', '').slice(0, 8),
        plan: options.quick ? QUICK_PLAN : DEFAULT_PLAN,
        options,
        log: (line) => console.log(line),
        ...stopOnSignal(),
    });
    renderReport(report).forEach((line) => {
        console.log(line);
    });
    return EXIT_CODES[gateVerdict(report).verdict];
}

async function cleanUpAndPrint(db: Db): Promise<number> {
    const dropped = await dropThrowawayCollections(db);
    console.log(dropped.length > 0 ? `Dropped ${dropped.length} throwaway collections:\n  ${dropped.join('\n  ')}` : 'No throwaway collections to drop.');
    return 0;
}

function connectionStringFromEnvironment(): string {
    const { COMMIT_SPEED_TEST_MONGO_URL: url } = process.env;
    if (!url) {
        throw new Error('Set COMMIT_SPEED_TEST_MONGO_URL in the environment to the connection string of the cluster to measure');
    }
    return url;
}

/** Everything that can refuse the run, before a connection is opened. */
async function assertMayRun(options: SpeedTestOptions, operator: Operator): Promise<void> {
    const problem = databaseNameProblem(options.database) ?? (options.cleanupOnly ? null : loadProblem(options));
    if (problem) {
        throw new Error(problem);
    }
    if (!options.cleanupOnly) {
        await assertOperatorKnowsTheCluster(options, operator);
    }
}

const TERMINAL: Operator = { isInteractive: Boolean(process.stdin.isTTY), ask: askOnTerminal };

/** The command: resolves to its exit code, rejects with the reason it did not run. */
export async function main(argv: readonly string[], operator: Operator = TERMINAL): Promise<number> {
    const options = parseSpeedTestArgs(argv);
    await assertMayRun(options, operator);
    const client = new MongoClient(connectionStringFromEnvironment(), { monitorCommands: true, appName: 'commit-speed-test' });
    try {
        const db = client.db(options.database);
        return await (options.cleanupOnly ? cleanUpAndPrint(db) : measureAndPrint(db, options));
    } finally {
        await client.close();
    }
}

/** How the command ends when it could not run: what it prints and its exit code. The text is scrubbed — a driver error can quote the connection string it was given. */
export const failureExit = (err: unknown) => ({ line: `❌ ${safeErrorText(err)}`, exitCode: err instanceof SpeedTestStopped ? EXIT_STOPPED : EXIT_REFUSED });

// Only run when executed directly — the test suite imports the functions above.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
    main(process.argv.slice(2)).then(
        (exitCode) => process.exit(exitCode),
        (err: unknown) => {
            const { line, exitCode } = failureExit(err);
            console.error(line);
            process.exit(exitCode);
        },
    );
}
