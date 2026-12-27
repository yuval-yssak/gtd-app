/**
 * The decisions of the commit speed test (`commitSpeedTest.ts`), without a database: what it may
 * touch, how its samples are read, and what the gate concludes from them.
 */

import { DEFAULT_MAX_ATTEMPTS, DEFAULT_MAX_COMMIT_ATTEMPTS } from '../lib/transactionRetry.js';

/** Every collection the speed test creates starts with this. Nothing else in the system does. */
export const THROWAWAY_PREFIX = 'zz_commit_speed_test_';

/** The prefix of one run, so two runs at once (or a run and a leftover) never share a collection. */
export const throwawayPrefixOfRun = (runId: string) => `${THROWAWAY_PREFIX}${runId}_`;

/** The one check between the speed test and a real collection: it opens no collection whose name fails this. */
export function assertThrowawayCollectionName(name: string): void {
    if (!name.startsWith(THROWAWAY_PREFIX) || name.length === THROWAWAY_PREFIX.length) {
        throw new Error(`[speed-test] refusing to open collection "${name}": not one of the speed test's own`);
    }
}

export interface SpeedTestOptions {
    database: string;
    /** Drop leftover throwaway collections and measure nothing. */
    cleanupOnly: boolean;
    /** A smoke run: too few samples to judge by. */
    quick: boolean;
    /** The round trip assumed between the API and its database, for the estimate. */
    inRegionRttMs: number;
    /** The run is made next to the database: its measurements are judged as they are, without an estimate. */
    measuredInRegion: boolean;
    /** The pace of the run, in document operations per second: after every step the run waits for what the step sent. */
    opsPerSecond: number;
    /** `--confirm-shared-cluster`: the operator knows the cluster also serves production. */
    isSharedClusterConfirmed: boolean;
    /** `--own-cluster`: the cluster serves nobody else (a local container). Lifts the limit on the pace. */
    isOwnCluster: boolean;
}

/**
 * The allowance of the free shared tier, the one staging and production share
 * (docs/gcp-deploy-plan.md). Source: MongoDB Atlas documentation, "Atlas Free Cluster
 * Limits" — a free cluster takes 100 read and write operations a second, combined, and a
 * connection that goes over is made to wait one second. The page does not say whether an
 * operation is a command or a document, so the run counts both and paces on the larger.
 */
export const SHARED_TIER_OPS_PER_SECOND = 100;
export const SHARED_TIER_COOLDOWN_MS = 1000;
const SHARED_TIER_SOURCE = 'MongoDB Atlas documentation, "Atlas Free Cluster Limits"';
/** A fifth of the allowance: the rest stays with the people using the cluster. */
export const DEFAULT_OPS_PER_SECOND = 20;
const MAX_SHARED_OPS_PER_SECOND = SHARED_TIER_OPS_PER_SECOND / 2;

const VALUE_FLAGS = ['--database', '--in-region-rtt-ms', '--ops-per-second'] as const;
const SWITCH_FLAGS = ['--cleanup-only', '--quick', '--in-region', '--confirm-shared-cluster', '--own-cluster'] as const;
const KNOWN_FLAGS: readonly string[] = [...VALUE_FLAGS, ...SWITCH_FLAGS];

const looksLikeConnectionString = (text: string) => /^mongodb(\+srv)?:\/\//i.test(text);

function assertNoConnectionString(argv: readonly string[]): void {
    if (argv.some(looksLikeConnectionString)) {
        throw new Error('The connection string is read from the environment (COMMIT_SPEED_TEST_MONGO_URL), never from an argument');
    }
}

function assertOnlyKnownArguments(argv: readonly string[]): void {
    const isValueOf = (index: number) => VALUE_FLAGS.some((flag) => flag === argv[index - 1]);
    const unknown = argv.find((argument, index) => !KNOWN_FLAGS.includes(argument) && !isValueOf(index));
    if (unknown !== undefined) {
        throw new Error(`Unknown argument ${unknown}. Known: ${KNOWN_FLAGS.join(', ')}`);
    }
}

function flagValue(argv: readonly string[], flag: (typeof VALUE_FLAGS)[number]): string | undefined {
    const index = argv.indexOf(flag);
    if (index < 0) {
        return undefined;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
        throw new Error(`${flag} needs a value`);
    }
    return value;
}

interface NumberFlag {
    flag: '--in-region-rtt-ms' | '--ops-per-second';
    fallback: number;
    isAllowed: (value: number) => boolean;
    /** What the flag needs, for the refusal. */
    needs: string;
}

function numberOf(argv: readonly string[], { flag, fallback, isAllowed, needs }: NumberFlag): number {
    const raw = flagValue(argv, flag);
    const parsed = raw === undefined ? fallback : Number(raw);
    if (!Number.isFinite(parsed) || !isAllowed(parsed)) {
        throw new Error(`${flag} needs ${needs}`);
    }
    return parsed;
}

const IN_REGION_RTT: NumberFlag = {
    flag: '--in-region-rtt-ms',
    fallback: 2,
    isAllowed: (value) => value >= 0,
    needs: 'a number of milliseconds, zero or more',
};
const OPS_PER_SECOND: NumberFlag = {
    flag: '--ops-per-second',
    fallback: DEFAULT_OPS_PER_SECOND,
    isAllowed: (value) => value > 0,
    needs: 'a number above zero',
};

export function parseSpeedTestArgs(argv: readonly string[]): SpeedTestOptions {
    assertNoConnectionString(argv);
    assertOnlyKnownArguments(argv);
    const database = flagValue(argv, '--database');
    if (database === undefined) {
        throw new Error('Name the database to work in: --database <name> (there is no default)');
    }
    return {
        database,
        cleanupOnly: argv.includes('--cleanup-only'),
        quick: argv.includes('--quick'),
        inRegionRttMs: numberOf(argv, IN_REGION_RTT),
        measuredInRegion: argv.includes('--in-region'),
        opsPerSecond: numberOf(argv, OPS_PER_SECOND),
        isSharedClusterConfirmed: argv.includes('--confirm-shared-cluster'),
        isOwnCluster: argv.includes('--own-cluster'),
    };
}

/** Why the run would take too much of a shared cluster, or null. */
export function loadProblem({ opsPerSecond, isOwnCluster }: Pick<SpeedTestOptions, 'opsPerSecond' | 'isOwnCluster'>): string | null {
    if (isOwnCluster || opsPerSecond <= MAX_SHARED_OPS_PER_SECOND) {
        return null;
    }
    return `--ops-per-second ${opsPerSecond} is more than half of the ${SHARED_TIER_OPS_PER_SECOND} a second the shared tier allows everyone together; only a cluster that serves nobody else may go faster (--own-cluster)`;
}
/** `gtd` is the production database (docs/gcp-deploy-plan.md); the others are Mongo's own. */
const REFUSED_DATABASE_NAMES = new Set(['gtd', 'admin', 'local', 'config']);
const PRODUCTION_LOOKING = /prod|live/i;

/** Why the speed test will not work in a database of this name, or null. It adds load and collections; production gets neither. */
export function databaseNameProblem(name: string): string | null {
    if (name === '') {
        return 'The database name is empty';
    }
    if (REFUSED_DATABASE_NAMES.has(name.toLowerCase()) || PRODUCTION_LOOKING.test(name)) {
        return `"${name}" looks like a production or system database; the speed test does not run there`;
    }
    return null;
}

/** The innermost `cause` of an error that has one. */
function firstCauseOf(err: unknown): unknown {
    const cause: unknown = err instanceof Error ? err.cause : undefined;
    return cause === undefined ? err : firstCauseOf(cause);
}

const CONNECTION_STRING = /mongodb(\+srv)?:\/\/\S+/gi;
const scrubbed = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).replace(CONNECTION_STRING, '<connection string>');

/**
 * An error as the CLI may print it: its message, and the first cause under it when it wraps one,
 * with anything shaped like a connection string taken out. A driver error can quote the string it
 * was given, and that string holds a password.
 */
export function safeErrorText(err: unknown): string {
    const cause = firstCauseOf(err);
    return cause === err ? scrubbed(err) : `${scrubbed(err)} — first cause: ${scrubbed(cause)}`;
}

/** Every error from `err` down its chain of causes, outermost first. */
function causeChainOf(err: unknown): unknown[] {
    const cause: unknown = err instanceof Error ? err.cause : undefined;
    return cause === undefined ? [err] : [err, ...causeChainOf(cause)];
}

/**
 * Server answers that mean "this deployment does not run that", as opposed to "not now": an
 * unknown pipeline stage, a command or operator a tier leaves out or does not allow in a
 * transaction, a role that may not run it.
 */
/** `AtlasError`: what Atlas answers for anything it does not allow — an operator a tier leaves out, but also a quota. */
const ATLAS_CATCH_ALL = 8000;
const REFUSAL_CODES: ReadonlySet<number> = new Set([13, 20, 59, 115, 263, 303, ATLAS_CATCH_ALL, 40324]);
const OPERATOR_NAME = /\$[A-Za-z]+/;

interface ServerAnswer {
    code: number;
    codeName?: unknown;
    message: string;
}

const isServerAnswer = (err: unknown): err is ServerAnswer =>
    err instanceof Error && 'code' in err && typeof err.code === 'number' && typeof err.message === 'string';

/**
 * The operation a database refused to run, with the server's own words — or null when the error
 * is of another kind (a conflict, a lost connection, a duplicate key). Scrubbed like every error
 * text. A refusal is a finding of its own: it says what the tier does not do, not how fast it is.
 */
export function refusedOperationOf(err: unknown): string | null {
    const refusal = causeChainOf(err).find((link): link is ServerAnswer => isServerAnswer(link) && REFUSAL_CODES.has(link.code));
    const operator = refusal ? OPERATOR_NAME.exec(refusal.message)?.[0] : undefined;
    // Atlas answers many things with its one catch-all code: only a message that names an operator is about the door's operation.
    if (!refusal || (refusal.code === ATLAS_CATCH_ALL && operator === undefined)) {
        return null;
    }
    const operation = `${operator ?? 'an operation'}${refusal.code === ATLAS_CATCH_ALL ? ', refused by Atlas' : ''}`;
    const codeName = typeof refusal.codeName === 'string' ? refusal.codeName : `code ${refusal.code}`;
    return `${operation} (${codeName}: ${refusal.message.replace(CONNECTION_STRING, '<connection string>')})`;
}

const isAtlasCatchAll = (err: unknown) => causeChainOf(err).some((link) => isServerAnswer(link) && link.code === ATLAS_CATCH_ALL);

/** Why a commit failed, as the report prints it: `safeErrorText`, and that it was Atlas that said no when it was. */
export const failureTextOf = (err: unknown) => `${isAtlasCatchAll(err) ? 'refused by Atlas — ' : ''}${safeErrorText(err)}`;

// ── The load on the cluster ───────────────────────────────────────────────────────────────────

export type ScenarioName = 'churn' | 'single' | 'batch10' | 'batch50' | 'batch200' | 'concurrent';
export type Writer = 'door' | 'today';

export interface ScenarioPlan {
    name: ScenarioName;
    /** Rows changed by one commit. */
    rows: number;
    /** Writers of the one account at once. Two stand for two server instances during a deploy. */
    committers: number;
    /** Commits measured per committer. Zero: not run. For `churn`, a sample is a pair: the commit that creates the rows and the one that deletes them. */
    samples: Record<Writer, number>;
}

/**
 * The default run, sized for a cluster that production shares. `churn` goes first: it creates rows
 * and deletes them again, which is the one path with the door's cross-collection read
 * (`$documents` + `$lookup`) and its tombstones — so an operator the tier refuses shows on the
 * first commit, before any load. Then smallest first, so a cluster that cannot take the run shows
 * it before the large batches. "Today" writes 200 rows in 600 round trips; that is not run at all
 * — what it would take is extrapolated from the 50-row batch, which is fair because today's cost
 * is per row.
 */
export const DEFAULT_PLAN: readonly ScenarioPlan[] = [
    { name: 'churn', rows: 5, committers: 1, samples: { door: 5, today: 0 } },
    { name: 'single', rows: 1, committers: 1, samples: { door: 30, today: 30 } },
    { name: 'batch10', rows: 10, committers: 1, samples: { door: 10, today: 5 } },
    { name: 'batch50', rows: 50, committers: 1, samples: { door: 6, today: 3 } },
    { name: 'batch200', rows: 200, committers: 1, samples: { door: 5, today: 0 } },
    { name: 'concurrent', rows: 1, committers: 2, samples: { door: 15, today: 15 } },
];

/** A smoke run: that the script works against this database. Too few samples to judge by — its verdict is never PASS. */
export const QUICK_PLAN: readonly ScenarioPlan[] = [
    { name: 'churn', rows: 5, committers: 1, samples: { door: 2, today: 0 } },
    { name: 'single', rows: 1, committers: 1, samples: { door: 6, today: 6 } },
    { name: 'batch10', rows: 10, committers: 1, samples: { door: 3, today: 2 } },
    { name: 'batch50', rows: 50, committers: 1, samples: { door: 2, today: 2 } },
    { name: 'batch200', rows: 200, committers: 1, samples: { door: 2, today: 0 } },
    { name: 'concurrent', rows: 1, committers: 2, samples: { door: 3, today: 3 } },
];

/** Rows seeded per account: the most any scenario of that writer changes at once. */
export const SEED_ROWS: Record<Writer, number> = { door: 200, today: 50 };
/** Pings before and after the run, each; one more goes before every commit. */
export const PING_SAMPLES = 20;
export const WARM_UP_PINGS = 3;
/** Rows of one seeding insert: seeding is paced like everything else, and is never the run's largest burst. */
export const SEED_CHUNK_ROWS = 20;
const INDEX_BUILDS = 14;
/** The index builds and the seeding inserts. */
const SETUP_COMMANDS = INDEX_BUILDS + Math.ceil(SEED_ROWS.door / SEED_CHUNK_ROWS) + Math.ceil(SEED_ROWS.today / SEED_CHUNK_ROWS);

/**
 * What a run sends, counted the way it is booked while it runs (`operationsStarted`,
 * `documentsReturned`): a command counts one, every document it writes or brings back one more.
 */
export interface PlannedLoad {
    /** Round trips to the database. */
    commands: number;
    /** What a tier's operations-per-second allowance may count, at most. */
    documentOperations: number;
    /** The most document operations in one commit. */
    largestBurst: number;
}

interface CommitCost {
    commands: number;
    documentOperations: number;
}

/**
 * What one commit that changes `rows` existing rows costs. Through the door, five commands: the
 * read (itself and the rows), the counter, the rows, the ops, the commit. Today, three commands a
 * row: the read (itself and the row), the replacement, the op.
 */
export const COST_PER_COMMIT: Record<Writer, (rows: number) => CommitCost> = {
    door: (rows) => ({ commands: 5, documentOperations: 3 * rows + 3 }),
    today: (rows) => ({ commands: 3 * rows, documentOperations: 4 * rows }),
};

/**
 * The two commits of one `churn` sample. Creating: the read (nothing found), the read for the
 * rows that are new (itself and its one document), the counter, the rows, their old tombstones
 * removed, the ops, the commit. Deleting: the read and its rows, the counter, the rows, their
 * tombstones, the ops, the commit.
 */
export const CHURN_COST = {
    create: (rows: number): CommitCost => ({ commands: 7, documentOperations: 3 * rows + 5 }),
    remove: (rows: number): CommitCost => ({ commands: 6, documentOperations: 4 * rows + 3 }),
};

const WRITERS: readonly Writer[] = ['door', 'today'];

/** Groups of equal commits: how many, and what each costs. */
interface CommitGroup {
    count: number;
    cost: CommitCost;
}

function commitGroupsOf({ name, rows, committers, samples }: ScenarioPlan): CommitGroup[] {
    if (name === 'churn') {
        return [CHURN_COST.create(rows), CHURN_COST.remove(rows)].map((cost) => ({ count: committers * samples.door, cost }));
    }
    return WRITERS.map((writer) => ({ count: committers * samples[writer], cost: COST_PER_COMMIT[writer](rows) }));
}

/** The commits of a plan that run. */
const commitsOf = (plan: readonly ScenarioPlan[]) => plan.flatMap(commitGroupsOf).filter(({ count }) => count > 0);

const sum = (numbers: readonly number[]) => numbers.reduce((total, value) => total + value, 0);

/** What a run of `plan` sends to the database, setup and pings included (a ping before every commit). Retries come on top; the run books those as they happen. */
export function plannedLoad(plan: readonly ScenarioPlan[]): PlannedLoad {
    const commits = commitsOf(plan);
    const pings = 2 * PING_SAMPLES + WARM_UP_PINGS + sum(commits.map(({ count }) => count));
    return {
        commands: SETUP_COMMANDS + pings + sum(commits.map(({ count, cost }) => count * cost.commands)),
        documentOperations: INDEX_BUILDS + SEED_ROWS.door + SEED_ROWS.today + pings + sum(commits.map(({ count, cost }) => count * cost.documentOperations)),
        largestBurst: Math.max(0, ...commits.map(({ cost }) => cost.documentOperations)),
    };
}

/** The commits a scenario sends through the door: `churn` makes a create and a delete per sample. */
const doorCommitsOf = ({ name, committers, samples }: ScenarioPlan) => committers * samples.door * (name === 'churn' ? 2 : 1);

/**
 * What a scenario can send over its plan. Every commit command may be sent again when its answer
 * is lost (one command each time). A whole run of the transaction is repeated only where two
 * committers contend: each further run is at most the commit's operations and an abort.
 */
function furtherLoadOf(scenario: ScenarioPlan): Pick<PlannedLoad, 'commands' | 'documentOperations'> {
    const resentCommits = doorCommitsOf(scenario) * (DEFAULT_MAX_COMMIT_ATTEMPTS - 1);
    const furtherRuns = scenario.committers > 1 ? doorCommitsOf(scenario) * (DEFAULT_MAX_ATTEMPTS - 1) : 0;
    const perRun = COST_PER_COMMIT.door(scenario.rows);
    return {
        commands: resentCommits + furtherRuns * (perRun.commands + 1),
        documentOperations: resentCommits + furtherRuns * (perRun.documentOperations + 1),
    };
}

/**
 * The most a run can send. A commit of a single committer is given one run and no more
 * (`SINGLE_COMMITTER_POLICY` in `commitSpeedTest.ts`): if it stalls or fails the run ends there,
 * having sent no more than planned. Only the two committers of one account may run a commit again
 * — that is what the scenario measures — and each of their commits can take every run the door
 * allows.
 */
export function worstCaseLoad(plan: readonly ScenarioPlan[]): PlannedLoad {
    const planned = plannedLoad(plan);
    const further = plan.map(furtherLoadOf);
    return {
        ...planned,
        commands: planned.commands + sum(further.map(({ commands }) => commands)),
        documentOperations: planned.documentOperations + sum(further.map(({ documentOperations }) => documentOperations)),
    };
}

/**
 * How long the run takes: after every step it waits for as long as the step's operations take at
 * the pace, and the round trips come on top — a slow network buys no credit.
 */
export function plannedSeconds({ commands, documentOperations }: PlannedLoad, { opsPerSecond, rttMs }: { opsPerSecond: number; rttMs: number }): number {
    return documentOperations / opsPerSecond + (commands * rttMs) / 1000;
}

interface Pace {
    /** Operations sent since the last wait. */
    operations: number;
    opsPerSecond: number;
}

/**
 * How long to wait after sending `operations`. Each step pays for itself: time that went by
 * earlier (a slow network, an earlier wait) is no credit for a burst now.
 */
export const paceDelayMs = ({ operations, opsPerSecond }: Pace) => (operations / opsPerSecond) * 1000;

const WRITE_LISTS: Record<string, string> = { insert: 'documents', update: 'updates', delete: 'deletes' };

/** What a command counts for when it is sent: every document of a write, and one for anything else. */
export function operationsStarted(commandName: string, command: Record<string, unknown>): number {
    const written: unknown = command[WRITE_LISTS[commandName] ?? ''];
    return Array.isArray(written) ? Math.max(1, written.length) : 1;
}

/** The documents a read brought back, from the server's reply; they count on top of the command. */
export function documentsReturned(reply: unknown): number {
    const cursor: unknown = reply !== null && typeof reply === 'object' && 'cursor' in reply ? reply.cursor : undefined;
    if (cursor === null || typeof cursor !== 'object') {
        return 0;
    }
    const batch: unknown = 'firstBatch' in cursor ? cursor.firstBatch : 'nextBatch' in cursor ? cursor.nextBatch : undefined;
    return Array.isArray(batch) ? batch.length : 0;
}

// ── Reading the samples ───────────────────────────────────────────────────────────────────────

export interface Summary {
    count: number;
    p50: number;
    p95: number;
    max: number;
}

/** Nearest rank: the smallest sample that at least `fraction` of the samples do not exceed. An actual sample, never an interpolation. */
function percentile(sorted: readonly number[], fraction: number): number {
    return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)] ?? Number.NaN;
}

export function summarize(samplesMs: readonly number[]): Summary {
    const sorted = [...samplesMs].sort((a, b) => a - b);
    return { count: sorted.length, p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), max: sorted.at(-1) ?? Number.NaN };
}

const median = (samplesMs: readonly number[]) => summarize(samplesMs).p50;

/**
 * The plain round trip from the measuring machine, as a range. A commit's own round trips were
 * each somewhere in it; where, nobody knows — so an estimate is two numbers, not one.
 */
export interface RoundTrip {
    /** The fastest ping seen: no round trip of a commit was faster. */
    minMs: number;
    /** The ping 95 in 100 stayed under. */
    highMs: number;
}

export function roundTripOf(pingsMs: readonly number[]): RoundTrip {
    return { minMs: Math.min(...pingsMs), highMs: summarize(pingsMs).p95 };
}

interface NetworkPath {
    /** Commands sent to the database for one commit. */
    roundTrips: number;
    here: RoundTrip;
    /** The plain round trip from the API to its database. */
    rttInRegionMs: number;
}

export interface Bounds {
    upper: number;
    lower: number;
}

/**
 * What a commit measured from this machine would take from the API: the same work in the
 * database, with each round trip costing what it costs next to the database instead of what it
 * cost from here.
 *
 * `upper` takes this machine's round trips off at their FASTEST, so it can only overstate the
 * database's share: a limit it is under is really met. `lower` takes them off at their slowest
 * (never below nothing), so a limit it is over is really missed. Between the two the measurement
 * cannot tell — the gate then answers INCONCLUSIVE.
 */
export function estimateBounds(measuredMs: number, { roundTrips, here, rttInRegionMs }: NetworkPath): Bounds {
    const fromApi = roundTrips * rttInRegionMs;
    return {
        upper: Math.max(0, measuredMs - roundTrips * here.minMs) + fromApi,
        lower: Math.max(0, measuredMs - roundTrips * here.highMs) + fromApi,
    };
}

/** How far apart the two bounds of an estimate can be: the unevenness of the round trip, once per round trip. */
export const resolutionMs = (roundTrips: number, here: RoundTrip) => roundTrips * (here.highMs - here.minMs);
// ── Throttling ────────────────────────────────────────────────────────────────────────────────

interface ThrottlingEvidence {
    pingBeforeMs: readonly number[];
    pingAfterMs: readonly number[];
    scenarios: readonly { name: string; samplesMs: readonly number[] }[];
}

/** "Much slower": double, and by more than network jitter. */
const SLOWDOWN_FACTOR = 2;
const SLOWDOWN_FLOOR_MS = 5;
const isMuchSlower = (laterMs: number, earlierMs: number) => laterMs > earlierMs * SLOWDOWN_FACTOR && laterMs > earlierMs + SLOWDOWN_FLOOR_MS;

const ms = (value: number) => `${value.toFixed(1)} ms`;

function pingSlowdown({ pingBeforeMs, pingAfterMs }: ThrottlingEvidence): string[] {
    const [before, after] = [median(pingBeforeMs), median(pingAfterMs)];
    return isMuchSlower(after, before) ? [`the plain round trip went from ${ms(before)} at the start of the run to ${ms(after)} later`] : [];
}

/** Fewer samples than this and a half is too small to have a meaningful median. */
const MIN_SAMPLES_FOR_HALVES = 6;

function scenarioSlowdown({ name, samplesMs }: { name: string; samplesMs: readonly number[] }): string[] {
    if (samplesMs.length < MIN_SAMPLES_FOR_HALVES) {
        return [];
    }
    const half = Math.floor(samplesMs.length / 2);
    const [first, second] = [median(samplesMs.slice(0, half)), median(samplesMs.slice(half))];
    return isMuchSlower(second, first) ? [`${name}: the second half of its commits took ${ms(second)} at the median, the first half ${ms(first)}`] : [];
}

/**
 * Signs that the database slowed the run down as it went on — what a shared or burstable tier does
 * once its operations-per-second or CPU-credit allowance is used up. Medians of halves, so one slow
 * commit is not taken for it. Numbers from such a run describe the limiter, not the commit.
 */
export function throttlingSigns(evidence: ThrottlingEvidence): string[] {
    return [...pingSlowdown(evidence), ...evidence.scenarios.flatMap(scenarioSlowdown)];
}

// ── Stopping at the commit that shows it ──────────────────────────────────────────────────────

/** A commit whose delay is consistent with the tier's cooldown: which, how much it sent in one burst, how long it took and how long its like usually takes. */
export interface HeldUp {
    scenario: ScenarioName;
    writer: Writer;
    operations: number;
    elapsedMs: number;
    usualMs: number;
}

/** Why the run ended before its last commit. `heldUp` is set when the delay is consistent with the tier's own limiter — which is not proof of it. */
export interface StopSign {
    text: string;
    heldUp?: HeldUp;
    /** Set when the run ended at a scenario's first commit and that commit alone sends more than the tier allows in a second. */
    firstBurst?: FirstBurst;
}

/** A first commit larger than a second's allowance: nothing came before it to measure a delay from, so the report can only say what it may have been. */
export interface FirstBurst {
    scenario: ScenarioName;
    writer: Writer;
    operations: number;
    hasFailed: boolean;
}

/** One commit as the run saw it. `failure` is set when it ended in an error (scrubbed); `refusal` when that error was the database refusing an operation. */
export interface CommitSeen {
    elapsedMs: number;
    /** Transaction runs it took; 0 when it failed. */
    attempts: number;
    failure?: string;
    refusal?: string;
}

/** The commits one committer makes in one scenario. */
export interface CommitterRun {
    scenario: ScenarioName;
    writer: Writer;
    /** Committers of the account at once; with more than one, commits conflict by design and no trend is read from them. */
    committers: number;
    /** Document operations of one commit, as planned. */
    operations: number;
    /** What the round trips of one commit take by themselves, at the slow end of the ping. */
    networkMs: number;
    /** How much longer than the commits before it a commit must take for the run to stop there. */
    heldUpAfterMs: number;
    /**
     * What the first commit of the scenario may take, its round trips taken off: the scenario's
     * own limit. There is nothing before a first commit to compare it with, and its round trips
     * alone say nothing about its work. Absent: no rule for the first commit.
     */
    firstCommitLimitMs?: number;
}

/** Half the tier's cooldown: no jitter is that long, and the cooldown is twice it. */
export const HELD_UP_AFTER_MS = SHARED_TIER_COOLDOWN_MS / 2;
/** Commits before the last two that a trend is read against. */
const MIN_COMMITS_BEFORE_A_TREND = 2;
/** Commits before one that make a median to speak of. */
const MIN_COMMITS_FOR_A_MEDIAN = 2;
/** "About the cooldown": from a little under one to two and a half of them. */
const COOLDOWN_BAND_MS = { from: SHARED_TIER_COOLDOWN_MS * 0.8, to: SHARED_TIER_COOLDOWN_MS * 2.5 };

/** The note about the tier's allowance, for a first commit that goes over it by itself. */
function firstBurstOf({ scenario, writer, operations }: CommitterRun, seen: readonly CommitSeen[]): Pick<StopSign, 'firstBurst'> {
    const [first] = seen;
    if (!first || seen.length > 1 || first.refusal !== undefined || operations <= SHARED_TIER_OPS_PER_SECOND) {
        return {};
    }
    return { firstBurst: { scenario, writer, operations, hasFailed: first.failure !== undefined } };
}

const labelOf = ({ scenario, writer }: CommitterRun) => `${scenario} (${writer})`;

function failureSign(run: CommitterRun, seen: readonly CommitSeen[]): StopSign[] {
    const last = seen.at(-1);
    if (last?.failure === undefined) {
        return [];
    }
    const what = last.refusal === undefined ? `commit ${seen.length} failed: ${last.failure}` : `the database refuses ${last.refusal}`;
    return [{ text: `${labelOf(run)}: ${what}`, ...firstBurstOf(run, seen) }];
}

const timesOf = (seen: readonly CommitSeen[]) => seen.flatMap(({ elapsedMs, failure }) => (failure === undefined ? [elapsedMs] : []));

/** A first commit has nothing before it: it is held to the scenario's own limit, with its round trips taken off. Never a claim that the tier held it up. */
function firstCommitSign(run: CommitterRun, seen: readonly CommitSeen[]): StopSign[] {
    const [first, ...rest] = timesOf(seen);
    const { firstCommitLimitMs: limitMs } = run;
    if (first === undefined || rest.length > 0 || limitMs === undefined || first - run.networkMs <= limitMs) {
        return [];
    }
    return [
        {
            text: `${labelOf(run)}: the first commit took ${ms(first)}, over the scenario’s limit of ${limitMs} ms also without its round trips`,
            ...firstBurstOf(run, seen),
        },
    ];
}

const isAboutTheCooldown = (excessMs: number) => excessMs >= COOLDOWN_BAND_MS.from && excessMs <= COOLDOWN_BAND_MS.to;

/**
 * A commit that took much longer than the ones before it: the run stops. Whether that is the
 * tier's cooldown nobody can tell from here; it is called CONSISTENT with it (`heldUp`) only when
 * the excess is about a second and there is a median to measure it from.
 */
function heldUpSign(run: CommitterRun, seen: readonly CommitSeen[]): StopSign[] {
    const times = timesOf(seen);
    const [last, earlier] = [times.at(-1), times.slice(0, -1)];
    if (last === undefined || earlier.length === 0 || last <= median(earlier) + run.heldUpAfterMs) {
        return [];
    }
    const usualMs = median(earlier);
    const isLikeTheCooldown = earlier.length >= MIN_COMMITS_FOR_A_MEDIAN && isAboutTheCooldown(last - usualMs);
    const heldUp = { scenario: run.scenario, writer: run.writer, operations: run.operations, elapsedMs: last, usualMs };
    return [
        {
            text: `${labelOf(run)}: commit ${seen.length} took ${ms(last)}, the ones before it ${ms(usualMs)} at the median`,
            ...(isLikeTheCooldown ? { heldUp } : {}),
        },
    ];
}

/**
 * Two in a row, so that one slow commit is not taken for a trend. Not read where committers
 * contend: there a commit that had to run again takes that much longer, and that is the scenario.
 */
function trendSign(run: CommitterRun, seen: readonly CommitSeen[]): StopSign[] {
    const times = timesOf(seen);
    const [earlier, lastTwo] = [times.slice(0, -2), times.slice(-2)];
    const isSlowing = earlier.length >= MIN_COMMITS_BEFORE_A_TREND && lastTwo.every((time) => isMuchSlower(time, median(earlier)));
    if (run.committers > 1 || !isSlowing) {
        return [];
    }
    return [{ text: `${labelOf(run)}: the last two commits took ${lastTwo.map(ms).join(' and ')}, the ones before them ${ms(median(earlier))} at the median` }];
}

/**
 * Looked at after every commit: is this the commit at which the run should stop? A failure (a
 * single committer's commit gets one run, so a stalled one fails), a first commit over the
 * scenario's own limit, a commit half a second slower than the ones before it, or two commits in a
 * row at more than double the usual. The first that applies, or null. On a cluster shared with production the run does not go on to find out.
 */
export function stopSignAfter(run: CommitterRun, seen: readonly CommitSeen[]): StopSign | null {
    const [sign] = [failureSign, firstCommitSign, heldUpSign, trendSign].flatMap((rule) => rule(run, seen));
    return sign ?? null;
}

// ── The gate ──────────────────────────────────────────────────────────────────────────────────

export interface Measured {
    /** Wall time of each commit, in the order they ran. */
    samplesMs: number[];
    /** On average, retries included. */
    roundTripsPerCommit: number;
    /** The fewest round trips a commit of this kind makes: what every one of them certainly made. Absent: the average is all there is. */
    leastRoundTrips?: number;
    /** Transaction runs per commit; 1 means no commit had to start over. */
    attemptsPerCommit: number;
    /** The most runs any one commit needed. An average of 1.1 can hide one commit that nearly ran out of tries. */
    mostAttempts: number;
    /** Commits that ended in an error. */
    failedCommits: number;
    /** Why the first of them failed, already scrubbed (`safeErrorText`). */
    firstFailure?: string;
    /** The operation the database refused to run, when a commit failed for that (`refusedOperationOf`). */
    refusal?: string;
}

export interface ScenarioResult {
    name: ScenarioName;
    rows: number;
    committers: number;
    /** Through `commitEntityChanges`. */
    door: Measured;
    /** The same rows the way they are written today: one by one, each read, replaced and logged without a transaction. Null: not run. */
    today: Measured | null;
    /** The run stopped inside this scenario: its numbers describe what stopped it, and are not judged. */
    cutShort?: boolean;
}

/** What the run really sent, booked command by command as it went — retries and failed commits included. */
export interface Sent {
    commands: number;
    documentOperations: number;
}

export interface SpeedTestReport {
    pingBeforeMs: number[];
    /** One ping before every commit. */
    pingDuringMs: number[];
    pingAfterMs: number[];
    inRegionRttMs: number;
    measuredInRegion: boolean;
    /** `--quick`: a smoke run, never a PASS. */
    quick: boolean;
    sent: Sent;
    scenarios: ScenarioResult[];
    /** Why the run ended before its last commit; empty when it did not. */
    stoppedEarly: StopSign[];
}

interface ScenarioLimits {
    p50Ms?: number;
    p95Ms: number;
    attemptsPerCommit?: number;
    mostAttempts?: number;
}

/**
 * The gate's limits, on the ESTIMATE FOR THE API (milliseconds). The reasoning:
 *
 *  - churn: a handful of rows created and then deleted — a capture and its trash, a batch from
 *    the public API. Judged like the 10-row batch; it is in the run mainly to send the commit of
 *    rows that are new, with its extra read, and the tombstones.
 *  - single: the write behind every capture, check-off and edit. A person perceives up to about
 *    100 ms as instant; the commit is one part of a request that also authenticates and answers,
 *    so its median may take 40 ms of that and its tail the whole 100.
 *  - batch10 / batch50: a device flushing an offline queue, a weekly-review batch. Nobody waits on
 *    a single one, but the account's other writes queue behind it: 150 ms and 400 ms keep that
 *    queue shorter than a person notices.
 *  - batch200: a full sync-push page or a calendar-sync page, in the background. One second, far
 *    inside the request timeout — and it must not be slower than writing the 200 rows one by one,
 *    or batching through the door has bought nothing.
 *  - concurrent: two server instances committing to one account at once, which only happens while
 *    a deploy overlaps. Mongo makes the later of two transactions start over instead of wait, so
 *    this costs retries (hence 250 ms). More than three runs per commit on average means the
 *    scheme does not converge; and one commit needing more than twelve — half of what
 *    `lib/transactionRetry.ts` allows — was a few lost races away from failing a request.
 */
export const GATE_LIMITS = {
    churn: { p95Ms: 150 },
    single: { p50Ms: 40, p95Ms: 100 },
    batch10: { p95Ms: 150 },
    batch50: { p95Ms: 400 },
    batch200: { p95Ms: 1000 },
    concurrent: { p95Ms: 250, attemptsPerCommit: 3, mostAttempts: 12 },
} as const satisfies Record<ScenarioName, ScenarioLimits>;

const SCENARIO_NAMES = Object.keys(GATE_LIMITS) as ScenarioName[];

const allPingsOf = ({ pingBeforeMs, pingDuringMs, pingAfterMs }: SpeedTestReport) => [...pingBeforeMs, ...pingDuringMs, ...pingAfterMs];

/** How a commit of `roundTrips` commands is re-priced. Next to the database there is nothing to re-price: both bounds are the measurement. */
function pathOf(report: SpeedTestReport, roundTrips: number): NetworkPath {
    const here = roundTripOf(allPingsOf(report));
    return report.measuredInRegion
        ? { roundTrips, here: { minMs: here.minMs, highMs: here.minMs }, rttInRegionMs: here.minMs }
        : { roundTrips, here, rttInRegionMs: report.inRegionRttMs };
}

/** The samples of one measurement as the API would see them, at most and at least. */
interface EstimatedSummary {
    upper: Summary;
    lower: Summary;
}

/**
 * The upper bound takes this machine's round trips off only as often as every commit certainly
 * made them (`leastRoundTrips`): taking off the average would take from some commits round trips
 * they never made, and the bound would not be one. The lower bound takes off the average.
 */
function estimatedSummary(measured: Measured, report: SpeedTestReport): EstimatedSummary {
    const certain = pathOf(report, measured.leastRoundTrips ?? measured.roundTripsPerCommit);
    const usual = pathOf(report, measured.roundTripsPerCommit);
    return {
        upper: summarize(measured.samplesMs.map((sample) => estimateBounds(sample, certain).upper)),
        lower: summarize(measured.samplesMs.map((sample) => estimateBounds(sample, usual).lower)),
    };
}

/** What a scenario is compared with on the "today" side. */
interface TodayBaseline {
    measured: Measured;
    /** The scenario it was scaled up from, when this one's rows were not written one by one. */
    extrapolatedFrom: ScenarioName | null;
}

/** `today` scaled to `factor` times the rows. Fair because today's cost is per row: three round trips each, nothing shared. */
function scaled(today: Measured, factor: number): Measured {
    const least = today.leastRoundTrips === undefined ? {} : { leastRoundTrips: today.leastRoundTrips * factor };
    return { ...today, ...least, samplesMs: today.samplesMs.map((sample) => sample * factor), roundTripsPerCommit: today.roundTripsPerCommit * factor };
}

/** The "today" side of a scenario: as measured, or scaled up from the largest smaller batch that was. */
function todayOf(scenario: ScenarioResult, report: SpeedTestReport): TodayBaseline | null {
    if (scenario.today) {
        return { measured: scenario.today, extrapolatedFrom: null };
    }
    // Creating and deleting is not the change the other scenarios write one by one.
    if (scenario.name === 'churn') {
        return null;
    }
    const smaller = report.scenarios.filter(({ today, rows, committers }) => today !== null && rows < scenario.rows && committers === scenario.committers);
    const source = [...smaller].sort((a, b) => b.rows - a.rows)[0];
    return source?.today ? { measured: scaled(source.today, scenario.rows / source.rows), extrapolatedFrom: source.name } : null;
}

/** What a scenario's numbers say: what is over a limit for certain, and what the measurement cannot decide. */
interface Findings {
    failures: string[];
    undecided: string[];
}

const NOTHING_FOUND: Findings = { failures: [], undecided: [] };

const merged = (findings: readonly Findings[]): Findings => ({
    failures: findings.flatMap(({ failures }) => failures),
    undecided: findings.flatMap(({ undecided }) => undecided),
});

interface LimitCheck {
    name: ScenarioName;
    percentileName: 'p50' | 'p95';
    limitMs: number | undefined;
}

function limitFinding({ name, percentileName, limitMs }: LimitCheck, { upper, lower }: EstimatedSummary): Findings {
    if (limitMs === undefined || upper[percentileName] <= limitMs) {
        return NOTHING_FOUND;
    }
    const [most, least] = [upper[percentileName], lower[percentileName]];
    if (least > limitMs) {
        return { failures: [`${name}: ${percentileName} at least ${ms(least)} estimated for the API, over the limit of ${limitMs} ms`], undecided: [] };
    }
    const range = `${name}: ${percentileName} is between ${ms(least)} and ${ms(most)} estimated for the API, around the limit of ${limitMs} ms`;
    return { failures: [], undecided: [`${range} — the round trip from this machine is too uneven to tell; run it in the region`] };
}

/** batch200 only: batching through the door must not be slower than the rows one by one. */
function againstToday(scenario: ScenarioResult, report: SpeedTestReport): Findings {
    if (scenario.name !== 'batch200') {
        return NOTHING_FOUND;
    }
    const baseline = todayOf(scenario, report);
    if (!baseline) {
        return { failures: [], undecided: ['batch200: nothing was written one by one to compare it with'] };
    }
    const [door, today] = [estimatedSummary(scenario.door, report), estimatedSummary(baseline.measured, report)];
    const origin = baseline.extrapolatedFrom ? ` (extrapolated from ${baseline.extrapolatedFrom})` : '';
    if (door.upper.p50 <= today.lower.p50) {
        return NOTHING_FOUND;
    }
    const isSlowerForCertain = door.lower.p50 > today.upper.p50;
    const finding = `batch200: ${isSlowerForCertain ? 'at least' : 'up to'} ${ms(isSlowerForCertain ? door.lower.p50 : door.upper.p50)} through the door, against ${ms(isSlowerForCertain ? today.upper.p50 : today.lower.p50)} for writing the rows one by one${origin}`;
    return isSlowerForCertain ? { failures: [`${finding}: slower`], undecided: [] } : { failures: [], undecided: [`${finding}: too close to tell`] };
}

/** Retries are conflicts between the run's own committers, not network: they are judged the same from anywhere. */
function retryFailures({ name, door }: ScenarioResult): string[] {
    const limits: ScenarioLimits = GATE_LIMITS[name];
    const isStartingOver = limits.attemptsPerCommit !== undefined && door.attemptsPerCommit > limits.attemptsPerCommit;
    const wasNearlyStarved = limits.mostAttempts !== undefined && door.mostAttempts > limits.mostAttempts;
    return [
        ...(isStartingOver ? [`${name}: ${door.attemptsPerCommit.toFixed(1)} attempts per commit, over the limit of ${limits.attemptsPerCommit}`] : []),
        ...(wasNearlyStarved ? [`${name}: one commit needed ${door.mostAttempts} runs, over the limit of ${limits.mostAttempts}`] : []),
    ];
}

/** Nothing to judge: no commit of the scenario succeeded, or the run stopped inside it. */
const hasNoJudgeableNumbers = ({ door, cutShort }: ScenarioResult) => cutShort === true || door.samplesMs.length === 0;

function scenarioFindings(scenario: ScenarioResult, report: SpeedTestReport): Findings {
    if (hasNoJudgeableNumbers(scenario)) {
        return NOTHING_FOUND;
    }
    const limits: ScenarioLimits = GATE_LIMITS[scenario.name];
    const door = estimatedSummary(scenario.door, report);
    return merged([
        { failures: retryFailures(scenario), undecided: [] },
        limitFinding({ name: scenario.name, percentileName: 'p50', limitMs: limits.p50Ms }, door),
        limitFinding({ name: scenario.name, percentileName: 'p95', limitMs: limits.p95Ms }, door),
        againstToday(scenario, report),
    ]);
}

const notMeasured = (report: SpeedTestReport) =>
    SCENARIO_NAMES.filter((name) => !report.scenarios.some((scenario) => scenario.name === name)).map((name) => `${name}: not measured`);

const refusalsOf = (report: SpeedTestReport) =>
    report.scenarios.flatMap(({ name, door }) => (door.refusal === undefined ? [] : [`${name}: the database refuses ${door.refusal}`]));

const failedCommitsOf = (report: SpeedTestReport) =>
    report.scenarios.flatMap(({ name, door }) =>
        door.failedCommits > 0 && door.refusal === undefined
            ? [`${name}: ${door.failedCommits} commits failed; the first: ${door.firstFailure ?? '(no cause recorded)'}`]
            : [],
    );

const FROM_AFAR = 'from this distance that may be the network and not the door; only a run in the region can say';

/** A neighbour of the database answers a ping in a millisecond or two; well above this the run was made somewhere else. */
const IN_REGION_MAX_PING_MS = 15;

/** `--in-region` is a claim, and the fastest ping checks it: measurements from afar judged as they are would fail a door that is fine. */
function notNextToTheDatabase(report: SpeedTestReport): string[] {
    const { minMs } = roundTripOf(allPingsOf(report));
    return report.measuredInRegion && minMs > IN_REGION_MAX_PING_MS
        ? [
              `--in-region was given, but the fastest ping was ${ms(minMs)}: that is not next to the database (at most ${IN_REGION_MAX_PING_MS} ms); run it without the flag`,
          ]
        : [];
}

/** Why the run's numbers describe something other than the commit, if they do. */
function unusableBecause(report: SpeedTestReport): string[] {
    const throttling = throttlingSigns({ ...report, scenarios: report.scenarios.map(({ name, door }) => ({ name, samplesMs: door.samplesMs })) });
    return [
        ...notNextToTheDatabase(report),
        ...(report.quick ? ['smoke run (--quick): too few commits to judge by'] : []),
        ...report.stoppedEarly.map(({ text }) => `stopped early: ${text}`),
        ...throttling,
        ...notMeasured(report),
    ];
}

export interface GateVerdict {
    verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE';
    reasons: string[];
    /** The verdict in a sentence. */
    words: string;
}

const WORDS = {
    pass: 'every scenario is inside its limit (from afar: even with this machine’s round trips counted at their fastest); the writers can move to the commit door',
    tooSlow:
        'the commit door is too slow on this database (from afar: even with this machine’s round trips counted at their slowest); do not move the writers yet',
    refused:
        'the database refuses an operation the commit door needs. That is a finding about the tier — not a matter of speed, and the same from any distance; settle it before the writers move',
    failedCommit: 'a commit failed in a run made next to the database, where the network is no excuse; do not move the writers before the cause is known',
    cannotTell:
        'this run cannot tell (reasons above). It is not a pass. Run it again later, or in the region of the database (api-server/README.md § Commit speed test)',
};

/**
 * PASS only when every limit is met even with this machine's round trips counted at their
 * fastest; FAIL only when one is missed even with them counted at their slowest; INCONCLUSIVE in
 * between — and whenever the run was a smoke run, stopped itself, was throttled, or left a
 * scenario out, because then its numbers describe something other than the commit.
 *
 * Two findings are not about numbers. An operation the database REFUSES is a FAIL from anywhere.
 * A commit that FAILED is a FAIL only next to the database; from afar it may have been the
 * network, and the answer is INCONCLUSIVE.
 */
export function gateVerdict(report: SpeedTestReport): GateVerdict {
    const [refusals, failedCommits, unusable] = [refusalsOf(report), failedCommitsOf(report), unusableBecause(report)];
    const { failures, undecided } = merged(report.scenarios.map((scenario) => scenarioFindings(scenario, report)));
    if (refusals.length > 0) {
        return { verdict: 'FAIL', reasons: [...refusals, ...unusable], words: WORDS.refused };
    }
    if (report.measuredInRegion && failedCommits.length > 0) {
        return { verdict: 'FAIL', reasons: [...failedCommits, ...unusable, ...failures, ...undecided], words: WORDS.failedCommit };
    }
    const unsettled = [...unusable, ...failedCommits.map((reason) => `${reason} — ${FROM_AFAR}`)];
    if (unsettled.length > 0) {
        return { verdict: 'INCONCLUSIVE', reasons: [...unsettled, ...failures, ...undecided], words: WORDS.cannotTell };
    }
    if (failures.length > 0) {
        return { verdict: 'FAIL', reasons: [...failures, ...undecided], words: WORDS.tooSlow };
    }
    return undecided.length > 0
        ? { verdict: 'INCONCLUSIVE', reasons: undecided, words: WORDS.cannotTell }
        : { verdict: 'PASS', reasons: [], words: WORDS.pass };
}

// ── What is printed before the run ────────────────────────────────────────────────────────────

/** Round trips of one commit through the door, whatever its size (`tests/commitEntityChanges.test.ts` pins it). */
const DOOR_ROUND_TRIPS = 5;

const rounded = (value: number, step: number) => (Math.ceil(value / step) * step).toLocaleString('en-US');

const minutesText = (minutes: number) => `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;

function loadLines(plan: readonly ScenarioPlan[], { opsPerSecond }: SpeedTestOptions, rttMs: number): string[] {
    const [load, worst] = [plannedLoad(plan), worstCaseLoad(plan)];
    const minutes = Math.ceil(plannedSeconds(load, { opsPerSecond, rttMs }) / 60);
    const worstMinutes = Math.ceil(plannedSeconds(worst, { opsPerSecond, rttMs }) / 60);
    return [
        `Planned load: about ${rounded(load.documentOperations, 100)} document operations in about ${rounded(load.commands, 100)} commands,`,
        `  paced at ${opsPerSecond} a second (the shared tier allows ${SHARED_TIER_OPS_PER_SECOND} for everyone on the cluster together): about ${minutesText(minutes)}.`,
        `  The largest single burst is ${load.largestBurst} operations in one commit (200 rows are the size of a full sync push).`,
        '  What is really sent is booked command by command and waited for at the pace.',
        `  At worst about ${rounded(worst.documentOperations, 100)} document operations, about ${minutesText(worstMinutes)}: a commit of a single committer gets one run and is never sent`,
        `  again, so only the two committers of one account can add runs to the plan — if every one of their commits needed all ${DEFAULT_MAX_ATTEMPTS} the door allows,`,
        `  and every commit command of the run were sent ${DEFAULT_MAX_COMMIT_ATTEMPTS} times for a lost answer.`,
        '  The run stops by itself at the first commit that fails or takes much longer than the ones before it, and when the plain round trip slows down.',
        `  Allowance: ${SHARED_TIER_SOURCE} — over it, a connection waits one second. The page does not say whether it counts commands or documents.`,
    ];
}

/** The tightest limit a scenario is judged by. */
const tightestLimitMs = (name: ScenarioName) =>
    Math.min(...Object.values<number | undefined>(pick(GATE_LIMITS[name])).flatMap((limit) => (limit === undefined ? [] : [limit])));

const pick = ({ p50Ms, p95Ms }: ScenarioLimits) => ({ p50Ms, p95Ms });

/** An estimate that can be off by half its limit decides nothing near it. */
const isTooCoarse = (name: ScenarioName, resolution: number) => resolution >= tightestLimitMs(name) / 2;

function resolutionLines(here: RoundTrip): string[] {
    const resolution = resolutionMs(DOOR_ROUND_TRIPS, here);
    const tooCoarse = SCENARIO_NAMES.filter((name) => isTooCoarse(name, resolution));
    const warning =
        tooCoarse.length > 0
            ? [
                  `From this distance the run cannot give a trustworthy verdict on ${tooCoarse.join(', ')}: an estimate that far off decides nothing near the limit.`,
                  '  Expect INCONCLUSIVE. For a verdict, run the same script in the region of the database (api-server/README.md § Commit speed test).',
              ]
            : [];
    return [
        `Plain round trip from this machine: ${ms(here.minMs)} at its fastest, ${ms(here.highMs)} for 95 in 100.`,
        'Resolution of the estimate for the API (round trips of a commit × the unevenness of the round trip), against the tightest limit:',
        ...SCENARIO_NAMES.map((name) => `  ${name.padEnd(11)}to within ${ms(resolution)}   (limit ${tightestLimitMs(name)} ms)`),
        ...warning,
    ];
}

interface Preflight {
    options: SpeedTestOptions;
    plan: readonly ScenarioPlan[];
    /** The pings made before the first commit. */
    pingsMs: readonly number[];
}

/** What the operator is told before the first commit: what the run costs the cluster, and how much its verdict will be worth from here. */
export function renderPreflight({ options, plan, pingsMs }: Preflight): string[] {
    const here = roundTripOf(pingsMs);
    const judged = options.measuredInRegion
        ? [
              `Run next to the database (--in-region; plain round trip ${ms(here.minMs)} at its fastest): every scenario is judged as measured, with no estimate in between.`,
          ]
        : resolutionLines(here);
    return [...loadLines(plan, options, median(pingsMs)), ...judged];
}

// ── The printed report ────────────────────────────────────────────────────────────────────────

const column = (value: number) => value.toFixed(1).padStart(9);

/** One line of a table: a scenario, who wrote it (`today*` when extrapolated), and its numbers. */
interface TableRow {
    name: ScenarioName;
    writer: string;
    measured: Measured;
    /** The run stopped inside this scenario. */
    cutShort: boolean;
}

function rowsOf(report: SpeedTestReport): TableRow[] {
    return report.scenarios.flatMap((scenario) => {
        const baseline = todayOf(scenario, report);
        const cutShort = scenario.cutShort === true;
        const today = baseline
            ? [{ name: scenario.name, writer: baseline.extrapolatedFrom ? 'today*' : 'today', measured: baseline.measured, cutShort: false }]
            : [];
        return [{ name: scenario.name, writer: 'door', measured: scenario.door, cutShort }, ...today];
    });
}

const label = ({ name, writer }: TableRow) => `  ${name.padEnd(11)}${writer.padEnd(8)}`;
const labelHeader = `  ${'scenario'.padEnd(11)}${'writer'.padEnd(8)}`;

function measuredRow(row: TableRow): string {
    const { measured } = row;
    const summary = summarize(measured.samplesMs);
    const timing = `${column(summary.p50)}${column(summary.p95)}${column(summary.max)}`;
    const counts = `${String(summary.count).padStart(6)}${column(measured.roundTripsPerCommit)}${column(measured.attemptsPerCommit)}${String(measured.mostAttempts).padStart(6)}`;
    return `${label(row)}${timing}${counts}${row.cutShort ? '   cut short: not judged' : ''}`;
}

const MEASURED_HEADER = `${labelHeader}${'p50 ms'.padStart(9)}${'p95 ms'.padStart(9)}${'max ms'.padStart(9)}${'n'.padStart(6)}${'trips'.padStart(9)}${'attempts'.padStart(9)}${'most'.padStart(6)}`;

function estimatedRow(row: TableRow, report: SpeedTestReport): string {
    const { upper, lower } = estimatedSummary(row.measured, report);
    const { here } = pathOf(report, row.measured.roundTripsPerCommit);
    return `${label(row)}${column(lower.p50)}${column(upper.p50)}${column(lower.p95)}${column(upper.p95)}${resolutionMs(row.measured.roundTripsPerCommit, here).toFixed(1).padStart(13)}`;
}

const ESTIMATED_HEADER = `${labelHeader}${'p50 ≥'.padStart(9)}${'p50 ≤'.padStart(9)}${'p95 ≥'.padStart(9)}${'p95 ≤'.padStart(9)}${'resolution'.padStart(13)}`;

const { churn, single, batch10, batch50, batch200, concurrent } = GATE_LIMITS;
const LIMIT_LINES = [
    `Limits, on the estimate: churn p95 ${churn.p95Ms} ms; single p50 ${single.p50Ms} / p95 ${single.p95Ms} ms; batch10 p95 ${batch10.p95Ms} ms; batch50 p95 ${batch50.p95Ms} ms;`,
    `  and batch200 p95 ${batch200.p95Ms} ms and not slower than today; for concurrent, p95 ${concurrent.p95Ms} ms, at most ${concurrent.attemptsPerCommit} attempts per commit`,
    `  on average and ${concurrent.mostAttempts} for any one;`,
    '  no failed commit; no refused operation; no sign of throttling. With few commits per scenario, p95 is close to the slowest one.',
];

function estimateLines(report: SpeedTestReport): string[] {
    if (report.measuredInRegion) {
        return ['RUN NEXT TO THE DATABASE (--in-region): the gate judges the measurements above as they are.'];
    }
    return [
        `Round trip assumed for the API, which runs next to the database: ${ms(report.inRegionRttMs)} (--in-region-rtt-ms). A PASS holds only if that is right.`,
        'ESTIMATED FOR THE API (each round trip re-priced at the API’s; "≤" counts this machine’s round trips at their fastest, "≥" at their slowest;',
        'the gate passes on "≤" and fails on "≥"):',
        ESTIMATED_HEADER,
        ...rowsOf(report).map((row) => estimatedRow(row, report)),
    ];
}

function extrapolationNote(report: SpeedTestReport): string[] {
    const sources = report.scenarios.flatMap((scenario) => {
        const source = todayOf(scenario, report)?.extrapolatedFrom;
        return source
            ? [`  * not run: ${scenario.name} one by one is ${scenario.rows * 3} round trips a commit, so it is extrapolated from ${source}, row for row.`]
            : [];
    });
    return sources;
}

const whole = (value: number) => Math.round(value).toLocaleString('en-US');

function sentLine({ sent }: SpeedTestReport): string {
    return `Sent: ${whole(sent.documentOperations)} document operations in ${whole(sent.commands)} commands, retries and failed commits included.`;
}

/** The last scenario before `name` that ran to its end. */
function lastCleanBefore(report: SpeedTestReport, name: ScenarioName): ScenarioResult | undefined {
    const index = report.scenarios.findIndex((scenario) => scenario.name === name);
    return report.scenarios.slice(0, Math.max(0, index)).findLast(({ cutShort }) => cutShort !== true);
}

const burstOf = ({ name, rows }: ScenarioResult) => (name === 'churn' ? CHURN_COST.remove(rows) : COST_PER_COMMIT.door(rows)).documentOperations;

function ranCleanLine(report: SpeedTestReport, heldUp: HeldUp): string {
    const clean = lastCleanBefore(report, heldUp.scenario);
    return clean
        ? `  - commits up to ${clean.name} (${burstOf(clean)} operations through the door) ran clean at this pace; their numbers above stand.`
        : '  - no scenario ran clean before it, so nothing above can be judged.';
}

/** For a run stopped at a scenario's very first commit: the likeliest way for a free cluster to show its limiter, and one that a single run cannot tell from plain slowness. */
function firstBurstExplanation(report: SpeedTestReport): string[] {
    const [burst] = report.stoppedEarly.flatMap((sign) => (sign.firstBurst ? [sign.firstBurst] : []));
    if (!burst) {
        return [];
    }
    return [
        '',
        'WHAT HAPPENED, AND WHAT IT MEANS FOR THE GATE',
        `  The run ended at the first commit of ${burst.scenario} (${burst.writer}), which sends about ${burst.operations} document operations in one burst.`,
        `  A free cluster is documented to take ${SHARED_TIER_OPS_PER_SECOND} read and write operations a second and then to make the connection wait (${SHARED_TIER_SOURCE}),`,
        '  so this is what its limiter would look like at this size. One commit does not prove it: a slow or busy cluster looks the same.',
        ...(burst.hasFailed ? ['  The test gives such a commit one try, so as not to send it again; the API would have tried again.'] : []),
        '  If it is the limiter, a run again would end the same way. The question for the gate is then the tier or the commit size, not the door.',
    ];
}

/**
 * A commit held up by about the tier's cooldown is consistent with what the tier is documented to
 * do, and would answer a question the gate asks. One delay proves nothing, and the text must not
 * say more than that: plain words, the documented limit beside them, and what else it could be.
 */
function tierExplanation(report: SpeedTestReport): string[] {
    const [heldUp] = report.stoppedEarly.flatMap((sign) => (sign.heldUp ? [sign.heldUp] : []));
    if (!heldUp) {
        return [];
    }
    const limitMs = GATE_LIMITS[heldUp.scenario].p95Ms;
    const couldNot =
        heldUp.elapsedMs > limitMs
            ? `could not meet its limit of ${limitMs} ms on this tier, however its rows are written: the wait alone uses the limit up`
            : `met its limit of ${limitMs} ms this time, with nothing to spare for a second hold-up`;
    return [
        '',
        'WHAT HAPPENED, AND WHAT IT MEANS FOR THE GATE',
        `  A commit of ${heldUp.scenario} (${heldUp.writer}) — about ${heldUp.operations} document operations in one burst — was held up: ${ms(heldUp.elapsedMs)}, where ${ms(heldUp.usualMs)} is usual.`,
        `  That is consistent with what a free cluster is documented to do: it takes ${SHARED_TIER_OPS_PER_SECOND} read and write operations a second from everybody`,
        `  on it together, and a connection that goes over waits one second (${SHARED_TIER_SOURCE}).`,
        '  It does not prove it: one commit delayed by about a second can also be a stall of the network or of the cluster for another reason, and the',
        '  page does not say whether a document counts as an operation. A second run that is held up at the same size would make it likely.',
        '  If that is what it was:',
        ranCleanLine(report, heldUp),
        `  - a commit of this size ${couldNot}.`,
        '  - for the gate, this scenario would be settled by a decision about the tier (a larger one, or commits kept below the allowance), not by changing the door.',
        '  The run stopped at that commit, so as not to make production’s connections wait as well.',
    ];
}

/** The whole report, line by line. Holds no connection string, host or credential: only timings and counts. */
export function renderReport(report: SpeedTestReport): string[] {
    const { verdict, reasons, words } = gateVerdict(report);
    const here = roundTripOf(allPingsOf(report));
    return [
        sentLine(report),
        `Plain round trip from this machine: ${ms(here.minMs)} at its fastest, ${ms(here.highMs)} for 95 in 100 (pings before, between and after the commits).`,
        '"door" is commitEntityChanges; "today" writes the same rows one by one, each read, replaced and logged without a transaction.',
        '"trips" is round trips to the database per commit; "attempts" is transaction runs per commit, "most" the most any one commit needed.',
        '',
        report.measuredInRegion
            ? 'MEASURED NEXT TO THE DATABASE (--in-region):'
            : 'MEASURED FROM THIS MACHINE (includes this machine’s network; not what a user of the API gets):',
        MEASURED_HEADER,
        ...rowsOf(report).map(measuredRow),
        ...extrapolationNote(report),
        '',
        ...estimateLines(report),
        '',
        ...LIMIT_LINES,
        ...tierExplanation(report),
        ...firstBurstExplanation(report),
        '',
        ...reasons.map((reason) => `  - ${reason}`),
        `VERDICT: ${verdict} — ${words}`,
    ];
}
