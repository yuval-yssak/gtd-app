/** The decisions of the commit speed test (`scripts/commitSpeedTest.ts`): what it may touch, how much load it puts on the cluster, how it reads its samples, and what it concludes. */
import { describe, expect, it } from 'vitest';
import {
    assertThrowawayCollectionName,
    type CommitSeen,
    type CommitterRun,
    DEFAULT_PLAN,
    databaseNameProblem,
    documentsReturned,
    estimateBounds,
    failureTextOf,
    GATE_LIMITS,
    gateVerdict,
    loadProblem,
    type Measured,
    operationsStarted,
    paceDelayMs,
    parseSpeedTestArgs,
    plannedLoad,
    plannedSeconds,
    QUICK_PLAN,
    refusedOperationOf,
    renderPreflight,
    renderReport,
    roundTripOf,
    type ScenarioPlan,
    type ScenarioResult,
    type SpeedTestOptions,
    type SpeedTestReport,
    safeErrorText,
    stopSignAfter,
    summarize,
    THROWAWAY_PREFIX,
    throttlingSigns,
    throwawayPrefixOfRun,
    worstCaseLoad,
} from '../scripts/commitSpeedTestReport.js';

const measured = (samplesMs: number[], overrides: Partial<Measured> = {}): Measured => ({
    samplesMs,
    roundTripsPerCommit: 5,
    attemptsPerCommit: 1,
    mostAttempts: 1,
    failedCommits: 0,
    ...overrides,
});

const TODAY = measured([30, 30, 30, 30], { roundTripsPerCommit: 3 });

const scenario = (name: ScenarioResult['name'], door: Measured, today: Measured | null = TODAY, rows = 1): ScenarioResult => ({
    name,
    rows,
    committers: 1,
    door,
    today,
});

/** A run measured next to the database (1 ms each way, steady), where every scenario is comfortably fast. batch200 has no "today": it is not run. */
function healthyReport(overrides: Partial<SpeedTestReport> = {}): SpeedTestReport {
    const fast = measured([12, 13, 14, 15, 12, 13, 14, 15]);
    return {
        pingBeforeMs: [1, 1, 1, 1],
        pingDuringMs: [1, 1, 1, 1],
        pingAfterMs: [1, 1, 1, 1],
        inRegionRttMs: 1,
        measuredInRegion: false,
        quick: false,
        sent: { commands: 1400, documentOperations: 6000 },
        stoppedEarly: [],
        scenarios: [
            scenario('churn', fast, null, 5),
            scenario('single', fast),
            scenario('batch10', fast, TODAY, 10),
            scenario('batch50', fast, measured([150, 150, 150], { roundTripsPerCommit: 150 }), 50),
            scenario('batch200', fast, null, 200),
            scenario('concurrent', fast),
        ],
        ...overrides,
    };
}

const withScenario = (name: ScenarioResult['name'], door: Measured, today?: Measured | null): SpeedTestReport => {
    const report = healthyReport();
    const replaced = (existing: ScenarioResult) => scenario(name, door, today === undefined ? existing.today : today, existing.rows);
    return { ...report, scenarios: report.scenarios.map((existing) => (existing.name === name ? replaced(existing) : existing)) };
};

/** The same run seen from a machine whose round trip is `pings`. */
const fromAfar = (report: SpeedTestReport, pings: number[]): SpeedTestReport => ({ ...report, pingBeforeMs: pings, pingDuringMs: pings, pingAfterMs: pings });

const DEFAULTS: SpeedTestOptions = {
    database: 'gtd_staging',
    cleanupOnly: false,
    quick: false,
    inRegionRttMs: 2,
    measuredInRegion: false,
    opsPerSecond: 20,
    isSharedClusterConfirmed: false,
    isOwnCluster: false,
};

describe('parseSpeedTestArgs', () => {
    it('needs the database named on the command line, so no default can point it somewhere unintended', () => {
        expect(() => parseSpeedTestArgs([])).toThrow(/--database/);
        expect(parseSpeedTestArgs(['--database', 'gtd_staging'])).toEqual(DEFAULTS);
    });

    it('reads the options', () => {
        const args = ['--database', 'd', '--cleanup-only', '--quick', '--in-region-rtt-ms', '1.5', '--ops-per-second', '10', '--in-region'];
        const expected = { ...DEFAULTS, database: 'd', cleanupOnly: true, quick: true, inRegionRttMs: 1.5, opsPerSecond: 10, measuredInRegion: true };
        expect(parseSpeedTestArgs(args)).toEqual(expected);
        expect(parseSpeedTestArgs(['--database', 'd', '--confirm-shared-cluster'])).toMatchObject({ isSharedClusterConfirmed: true, isOwnCluster: false });
        expect(parseSpeedTestArgs(['--database', 'd', '--own-cluster'])).toMatchObject({ isSharedClusterConfirmed: false, isOwnCluster: true });
    });

    it('refuses what it does not understand rather than run without it', () => {
        expect(() => parseSpeedTestArgs(['--database', 'd', '--cleanup'])).toThrow(/--cleanup/);
        expect(() => parseSpeedTestArgs(['--database'])).toThrow(/--database needs a value/);
        expect(() => parseSpeedTestArgs(['--database', 'd', '--ops-per-second', 'many'])).toThrow(/--ops-per-second/);
        expect(() => parseSpeedTestArgs(['--database', 'd', '--ops-per-second', '0'])).toThrow(/--ops-per-second/);
        expect(() => parseSpeedTestArgs(['--database', 'd', '--in-region-rtt-ms', '-1'])).toThrow(/--in-region-rtt-ms/);
        expect(() => parseSpeedTestArgs(['--database', 'd', '--pause-ms', '20'])).toThrow(/--pause-ms/);
    });

    it('never takes a connection string as an argument: it would end up in the shell history', () => {
        expect(() => parseSpeedTestArgs(['--database', 'd', 'mongodb+srv://user:secret@cluster.example.net'])).toThrow(/environment/);
        expect(() => parseSpeedTestArgs(['--database', 'mongodb://localhost:27017'])).toThrow(/environment/);
    });
});

describe('the load on the cluster', () => {
    it('is small by default: a few thousand document operations, and no batch of 200 rows written one by one', () => {
        const load = plannedLoad(DEFAULT_PLAN);
        expect(DEFAULT_PLAN.find(({ name }) => name === 'batch200')?.samples.today).toBe(0);
        expect(load.documentOperations).toBeLessThan(7500);
        expect(load.commands).toBeLessThan(2500);
        // The largest single burst is one 200-row commit through the door: its read (the command and 200 rows), its counter, its rows, its ops and the commit.
        expect(load.largestBurst).toBe(603);
    });

    it('counts what each commit costs: through the door three operations a row and three for the commit in five commands, today four operations a row in three commands', () => {
        const one = [{ name: 'batch10', rows: 10, committers: 1, samples: { door: 1, today: 0 } }] as const;
        const [withDoor, withToday] = [plannedLoad(one), plannedLoad([{ ...one[0], samples: { door: 1, today: 1 } }])];
        expect(withToday.documentOperations - withDoor.documentOperations).toBe(40 + 1);
        expect(withToday.commands - withDoor.commands).toBe(30 + 1);
        const twoCommitters = plannedLoad([{ ...one[0], committers: 2 }]);
        expect(twoCommitters.documentOperations - withDoor.documentOperations).toBe(33 + 1);
        expect(twoCommitters.commands - withDoor.commands).toBe(5 + 1);
    });

    it('counts a sample of the create-and-delete scenario as its two commits, each with its ping', () => {
        const none = plannedLoad([]);
        const churn = plannedLoad([{ name: 'churn', rows: 5, committers: 1, samples: { door: 1, today: 0 } }]);
        expect(churn.commands - none.commands).toBe(13 + 2);
        expect(churn.documentOperations - none.documentOperations).toBe(7 * 5 + 8 + 2);
    });

    it('starts with the scenario that creates and deletes rows, so that what a tier refuses shows before anything else is sent', () => {
        expect(DEFAULT_PLAN[0]).toMatchObject({ name: 'churn', samples: { today: 0 } });
        expect(QUICK_PLAN[0]).toMatchObject({ name: 'churn' });
    });

    it('has a worst case: no commit of a single committer runs twice, so only the two committers of one account can add runs to the plan — every run they are allowed', () => {
        const contended: ScenarioPlan[] = [{ name: 'concurrent', rows: 1, committers: 2, samples: { door: 15, today: 0 } }];
        const planned = plannedLoad(contended);
        // 30 commits of one row, each up to 25 runs: 24 more runs of 6 operations and an abort in 5 commands and one — and a last commit sent 3 times instead of once.
        expect(worstCaseLoad(contended).documentOperations).toBe(planned.documentOperations + 30 * 24 * (6 + 1) + 30 * 2);
        expect(worstCaseLoad(contended).commands).toBe(planned.commands + 30 * 24 * (5 + 1) + 30 * 2);
    });

    it('adds for a single committer only the commit that is sent again when its answer was lost: the transaction itself never runs twice', () => {
        const alone: ScenarioPlan[] = [
            { name: 'churn', rows: 5, committers: 1, samples: { door: 2, today: 0 } },
            { name: 'batch200', rows: 200, committers: 1, samples: { door: 10, today: 0 } },
        ];
        // 4 commits of churn (a create and a delete, twice) and 10 of 200 rows: each commit command at most twice more.
        expect(worstCaseLoad(alone).documentOperations).toBe(plannedLoad(alone).documentOperations + (4 + 10) * 2);
        expect(worstCaseLoad(alone).largestBurst).toBe(603);
    });

    it('is smaller still for a smoke run', () => {
        expect(plannedLoad(QUICK_PLAN).documentOperations).toBeLessThan(plannedLoad(DEFAULT_PLAN).documentOperations / 2);
    });

    it('takes what its pace asks for and what its round trips take: the wait after a step does not shrink because the step was slow', () => {
        const load = { commands: 1000, documentOperations: 6000, largestBurst: 603 };
        expect(plannedSeconds(load, { opsPerSecond: 20, rttMs: 100 })).toBe(400);
        expect(plannedSeconds(load, { opsPerSecond: 20, rttMs: 0 })).toBe(300);
    });

    it('waits after each step for as long as the operations it sent take at the pace, with no credit for time that went by earlier', () => {
        expect(paceDelayMs({ operations: 600, opsPerSecond: 20 })).toBe(30_000);
        expect(paceDelayMs({ operations: 1, opsPerSecond: 20 })).toBe(50);
        expect(paceDelayMs({ operations: 0, opsPerSecond: 20 })).toBe(0);
    });

    it('may not go past half of what the shared tier allows, unless the cluster is said to serve nobody else', () => {
        expect(loadProblem({ ...DEFAULTS, opsPerSecond: 50 })).toBeNull();
        expect(loadProblem({ ...DEFAULTS, opsPerSecond: 51 })).toMatch(/--own-cluster/);
        expect(loadProblem({ ...DEFAULTS, opsPerSecond: 5000, isOwnCluster: true })).toBeNull();
    });
});

describe('what is booked as sent', () => {
    it('is every document of a write command, and one for any other command', () => {
        expect(operationsStarted('insert', { insert: 'c', documents: [{}, {}, {}] })).toBe(3);
        expect(operationsStarted('update', { update: 'c', updates: [{}, {}] })).toBe(2);
        expect(operationsStarted('delete', { delete: 'c', deletes: [{}] })).toBe(1);
        expect(operationsStarted('find', { find: 'c' })).toBe(1);
        expect(operationsStarted('commitTransaction', {})).toBe(1);
        expect(operationsStarted('ping', { ping: 1 })).toBe(1);
        // A write command without its list is still a command.
        expect(operationsStarted('insert', {})).toBe(1);
    });

    it('is, on top, every document a read brought back', () => {
        expect(documentsReturned({ cursor: { firstBatch: [{}, {}], id: 0 } })).toBe(2);
        expect(documentsReturned({ cursor: { nextBatch: [{}] } })).toBe(1);
        expect(documentsReturned({ ok: 1 })).toBe(0);
        expect(documentsReturned(undefined)).toBe(0);
    });
});

describe('stopSignAfter', () => {
    const door: CommitterRun = { scenario: 'batch200', writer: 'door', committers: 1, operations: 603, networkMs: 10, heldUpAfterMs: 500 };
    const ok = (elapsedMs: number, attempts = 1): CommitSeen => ({ elapsedMs, attempts });

    it('finds nothing in commits that take about the same time', () => {
        expect(stopSignAfter(door, [ok(40), ok(45), ok(38), ok(60)])).toBeNull();
    });

    it('stops at a commit that failed, with the cause', () => {
        const sign = stopSignAfter(door, [ok(40), { elapsedMs: 50, attempts: 0, failure: 'MongoNetworkError: socket closed' }]);
        expect(sign?.text).toMatch(/batch200 \(door\): commit 2 failed: MongoNetworkError: socket closed/);
        expect(sign?.heldUp).toBeUndefined();
    });

    it('stops at a commit the database refused an operation of, naming the operation', () => {
        const refused = { elapsedMs: 5, attempts: 0, failure: 'MongoServerError: no', refusal: '$documents (AtlasError: not allowed in this tier)' };
        expect(stopSignAfter({ ...door, scenario: 'churn' }, [refused])?.text).toMatch(/churn \(door\): the database refuses \$documents/);
    });

    it('lets two committers of one account take several runs: that is what the scenario is for', () => {
        expect(stopSignAfter({ ...door, scenario: 'concurrent', committers: 2 }, [ok(12), ok(30, 4)])).toBeNull();
    });

    it('stops at a commit that took half a second longer than those before it', () => {
        expect(stopSignAfter(door, [ok(40), ok(44), ok(600)])?.text).toMatch(/batch200 \(door\): commit 3 took 600\.0 ms, the ones before it 40\.0 ms/);
        expect(stopSignAfter(door, [ok(40), ok(44), ok(500)])).toBeNull();
    });

    it('calls it consistent with the tier’s cooldown only when the excess is about a second over an established median', () => {
        const usual = [ok(40), ok(44)];
        expect(stopSignAfter(door, [...usual, ok(1050)])?.heldUp).toEqual({
            scenario: 'batch200',
            writer: 'door',
            operations: 603,
            elapsedMs: 1050,
            usualMs: 40,
        });
        // Half a second over: a reason to stop, not the cooldown.
        expect(stopSignAfter(door, [...usual, ok(600)])?.heldUp).toBeUndefined();
        // Many seconds over: something else.
        expect(stopSignAfter(door, [...usual, ok(6000)])).toMatchObject({ text: expect.stringMatching(/commit 3 took 6000/) });
        expect(stopSignAfter(door, [...usual, ok(6000)])?.heldUp).toBeUndefined();
        // One commit before it is no median to speak of.
        expect(stopSignAfter(door, [ok(40), ok(1050)])?.heldUp).toBeUndefined();
        expect(stopSignAfter(door, [ok(40), ok(1050)])?.text).toMatch(/commit 2 took 1050/);
    });

    it('does not judge the first commit of a scenario by its round trips alone: 200 rows are work, and 600 ms of it is inside the limit', () => {
        expect(stopSignAfter({ ...door, firstCommitLimitMs: 1000 }, [ok(600)])).toBeNull();
        expect(stopSignAfter({ ...door, firstCommitLimitMs: 1000 }, [ok(1000)])).toBeNull();
    });

    it('stops at a first commit that is over the scenario’s own limit once its round trips are taken off, without blaming the tier', () => {
        const sign = stopSignAfter({ ...door, firstCommitLimitMs: 1000 }, [ok(1100)]);
        expect(sign?.text).toMatch(/batch200 \(door\): the first commit took 1100\.0 ms, over the scenario’s limit of 1000 ms/);
        expect(sign?.heldUp).toBeUndefined();
        // From afar the round trips are not the database's time: 1100 ms of which 700 were network is 400.
        expect(stopSignAfter({ ...door, firstCommitLimitMs: 1000, networkMs: 700 }, [ok(1100)])).toBeNull();
        // A writer with no limit of its own (the rows one by one) has no first-commit rule.
        expect(stopSignAfter(door, [ok(5000)])).toBeNull();
    });

    it('stops when two commits in a row took more than double the ones before them', () => {
        expect(stopSignAfter(door, [ok(40), ok(42), ok(41), ok(95), ok(99)])?.text).toMatch(/the last two commits took/);
        // Two committers of one account make each other run again, and a commit that ran twice takes twice as long: no trend is read there.
        expect(stopSignAfter({ ...door, scenario: 'concurrent', committers: 2 }, [ok(4), ok(5), ok(4), ok(18, 3), ok(23, 4)])).toBeNull();
        // One slow commit is not a trend.
        expect(stopSignAfter(door, [ok(40), ok(42), ok(41), ok(95), ok(43)])).toBeNull();
    });
});

describe('refusedOperationOf', () => {
    const serverError = (fields: { errmsg: string; code: number; codeName?: string }) =>
        Object.assign(new Error(fields.errmsg), { name: 'MongoServerError', ...fields });

    it('names the operator a server does not run', () => {
        const unknownStage = serverError({ code: 40324, codeName: 'Location40324', errmsg: "Unrecognized pipeline stage name: '$documents'" });
        expect(refusedOperationOf(unknownStage)).toMatch(/^\$documents \(Location40324: Unrecognized pipeline stage name/);
    });

    it('finds it under the errors the door wraps it in', () => {
        const atlas = serverError({ code: 8000, codeName: 'AtlasError', errmsg: '$lookup is not allowed in this atlas tier' });
        const wrapped = new Error('transaction gave up', { cause: new Error('lost', { cause: atlas }) });
        expect(refusedOperationOf(wrapped)).toMatch(/^\$lookup, refused by Atlas \(AtlasError/);
    });

    it('does not blame an operation of the door for Atlas’s catch-all answer unless the message names one', () => {
        const catchAll = serverError({ code: 8000, codeName: 'AtlasError', errmsg: 'you are over your space quota' });
        expect(refusedOperationOf(catchAll)).toBeNull();
        expect(failureTextOf(catchAll)).toBe('refused by Atlas — MongoServerError: you are over your space quota');
        expect(failureTextOf(new Error('socket closed'))).toBe('Error: socket closed');
    });

    it('names the command when no operator is mentioned', () => {
        const noCommand = serverError({ code: 59, codeName: 'CommandNotFound', errmsg: "no such command: 'commitTransaction'" });
        expect(refusedOperationOf(noCommand)).toMatch(/^an operation \(CommandNotFound: no such command/);
    });

    it('is not what a conflict, a duplicate key or a lost connection is', () => {
        expect(refusedOperationOf(serverError({ code: 112, codeName: 'WriteConflict', errmsg: 'WriteConflict' }))).toBeNull();
        expect(refusedOperationOf(serverError({ code: 11000, errmsg: 'E11000 duplicate key' }))).toBeNull();
        expect(refusedOperationOf(new Error('connection closed'))).toBeNull();
        expect(refusedOperationOf('nothing')).toBeNull();
    });

    it('drops a connection string from what it quotes', () => {
        const quoting = serverError({ code: 8000, codeName: 'AtlasError', errmsg: '$documents not supported on mongodb+srv://u:hunter2@c.example.net' });
        expect(refusedOperationOf(quoting)).not.toMatch(/hunter2/);
    });
});

describe('databaseNameProblem', () => {
    it.each(['gtd', 'GTD', 'gtd_prod', 'gtd-production', 'done_live', 'admin', 'local', 'config', ''])('refuses %j', (name) => {
        expect(databaseNameProblem(name)).toEqual(expect.any(String));
    });

    it.each(['gtd_staging', 'gtd_dev', 'gtd_commit_speed_test', 'gtd_e2e_4100'])('accepts %j', (name) => {
        expect(databaseNameProblem(name)).toBeNull();
    });
});

describe('the throwaway collections', () => {
    it('all carry the prefix, and each run its own', () => {
        expect(throwawayPrefixOfRun('ab12')).toBe(`${THROWAWAY_PREFIX}ab12_`);
        expect(throwawayPrefixOfRun('ab12').startsWith(THROWAWAY_PREFIX)).toBe(true);
    });

    it('are the only ones the test will open', () => {
        expect(() => assertThrowawayCollectionName(`${THROWAWAY_PREFIX}ab12_items`)).not.toThrow();
        expect(() => assertThrowawayCollectionName('items')).toThrow(/items/);
        expect(() => assertThrowawayCollectionName(`x${THROWAWAY_PREFIX}items`)).toThrow();
        expect(() => assertThrowawayCollectionName(THROWAWAY_PREFIX)).toThrow();
    });
});

describe('safeErrorText', () => {
    it('keeps what went wrong and drops the connection string an error quotes', () => {
        const err = new Error('failed to connect to mongodb+srv://app:hunter2@cluster0.example.mongodb.net/gtd?retryWrites=true after 30000 ms');
        expect(safeErrorText(err)).toBe('Error: failed to connect to <connection string> after 30000 ms');
        expect(safeErrorText(new Error('Invalid scheme, expected connection string to start with "mongodb://" or "mongodb+srv://"'))).not.toMatch(/hunter2/);
    });

    it('prints something for a thrown value that is not an error', () => {
        expect(safeErrorText('mongodb://user:pw@host/db is down')).toBe('<connection string> is down');
    });

    it('names the first cause under the error that wraps it, scrubbed as well', () => {
        const root = new Error('connection to mongodb://app:hunter2@host:27017 closed');
        const wrapped = new Error('transaction gave up after 25 attempts', { cause: new Error('lost again', { cause: root }) });
        expect(safeErrorText(wrapped)).toBe('Error: transaction gave up after 25 attempts — first cause: Error: connection to <connection string> closed');
    });
});

describe('summarize', () => {
    it('gives the median, the 95th percentile and the slowest sample', () => {
        const samples = Array.from({ length: 100 }, (_, index) => 100 - index);
        expect(summarize(samples)).toEqual({ count: 100, p50: 50, p95: 95, max: 100 });
    });

    it('reads a handful of samples without inventing precision', () => {
        expect(summarize([30, 10, 20])).toEqual({ count: 3, p50: 20, p95: 30, max: 30 });
        expect(summarize([7])).toEqual({ count: 1, p50: 7, p95: 7, max: 7 });
    });

    it('has nothing to say about no samples', () => {
        expect(summarize([])).toEqual({ count: 0, p50: Number.NaN, p95: Number.NaN, max: Number.NaN });
    });
});

describe('the round trip from this machine', () => {
    it('is read as a range: the fastest ping seen, and the one 95 in 100 stay under', () => {
        const pings = [...Array.from({ length: 19 }, (_, index) => 100 + index), 400];
        expect(roundTripOf(pings)).toEqual({ minMs: 100, highMs: 118 });
    });
});

describe('estimateBounds', () => {
    const far = { minMs: 80, highMs: 100 };

    it('gives the most the commit can take from the API: this machine’s round trips taken off at their fastest', () => {
        // 5 round trips took at least 400 ms of the 460; at most 60 ms was the database, plus 5 × 2 ms from the API.
        expect(estimateBounds(460, { roundTrips: 5, here: far, rttInRegionMs: 2 }).upper).toBe(70);
    });

    it('gives the least it can take: the round trips taken off at their slowest, and never less than the API’s own', () => {
        expect(estimateBounds(540, { roundTrips: 5, here: far, rttInRegionMs: 2 }).lower).toBe(50);
        expect(estimateBounds(460, { roundTrips: 5, here: far, rttInRegionMs: 2 }).lower).toBe(10);
    });

    it('is the measurement itself, both ways, when this machine is as close as the API', () => {
        expect(estimateBounds(18, { roundTrips: 5, here: { minMs: 2, highMs: 2 }, rttInRegionMs: 2 })).toEqual({ upper: 18, lower: 18 });
    });
});

describe('throttlingSigns', () => {
    const steady = { pingBeforeMs: [10, 10, 10], pingAfterMs: [11, 10, 12], scenarios: [{ name: 'single', samplesMs: [20, 21, 20, 22, 21, 20] }] };

    it('finds none in a steady run', () => {
        expect(throttlingSigns(steady)).toEqual([]);
    });

    it('notices a plain round trip that got slower over the run', () => {
        expect(throttlingSigns({ ...steady, pingAfterMs: [30, 31, 29] })).toEqual([expect.stringMatching(/round trip/)]);
    });

    it('notices a scenario whose second half is much slower than its first', () => {
        const slowing = [{ name: 'batch10', samplesMs: [20, 21, 20, 60, 62, 61] }];
        expect(throttlingSigns({ ...steady, scenarios: slowing })).toEqual([expect.stringMatching(/batch10/)]);
    });

    it('does not take one slow sample for throttling', () => {
        expect(throttlingSigns({ ...steady, scenarios: [{ name: 'single', samplesMs: [20, 21, 20, 22, 300, 20] }] })).toEqual([]);
    });
});

describe('gateVerdict', () => {
    it('passes a run inside every limit', () => {
        expect(gateVerdict(healthyReport())).toMatchObject({ verdict: 'PASS', reasons: [] });
    });

    it('judges the estimate for the API, not what this machine measured', () => {
        // 5 round trips at a steady 80 ms each: far over the limit from here, 16 ms for the API.
        const fromFarAway = measured([411, 412, 413, 414]);
        const todayFromFarAway = measured([270, 271, 272, 273], { roundTripsPerCommit: 3 });
        const scenarios = healthyReport().scenarios.map(({ name, rows, today }) => scenario(name, fromFarAway, today && todayFromFarAway, rows));
        expect(gateVerdict(fromAfar({ ...healthyReport(), scenarios }, [80, 80, 80]))).toMatchObject({ verdict: 'PASS', reasons: [] });
    });

    it('does not pass a commit that is only inside its limit if the round trips were as slow as the slowest ping', () => {
        // The pings say 100 ms, but these commits’ round trips may have taken 80: then 60 ms of each was the database, over the 40 ms limit.
        const report = fromAfar(withScenario('single', measured([460, 460, 460, 460])), [80, 100, 100, 100, 100, 100]);
        const { verdict, reasons } = gateVerdict(report);
        expect(verdict).toBe('INCONCLUSIVE');
        expect(reasons).toEqual([expect.stringMatching(/single: p50 is between 5\.0 ms and 65\.0 ms.*limit of 40 ms/)]);
    });

    it('fails only what is over its limit even if every round trip was as slow as the slowest ping', () => {
        const report = fromAfar(withScenario('single', measured([700, 700, 700, 700])), [80, 100, 100, 100, 100, 100]);
        const { verdict, reasons } = gateVerdict(report);
        expect(verdict).toBe('FAIL');
        expect(reasons).toContainEqual(expect.stringMatching(/single: p50 at least 205\.0 ms/));
    });

    it('takes a run made next to the database as it was measured, with no estimate in between', () => {
        const inRegion = { ...withScenario('single', measured([30, 30, 30, 30])), measuredInRegion: true, inRegionRttMs: 2 };
        // Uneven pings (1 to 9 ms) would make an estimate undecided; a measurement is not.
        expect(gateVerdict(fromAfar(inRegion, [1, 2, 3, 9]))).toMatchObject({ verdict: 'PASS', reasons: [] });
        const slow = { ...withScenario('single', measured([45, 45, 45, 45])), measuredInRegion: true };
        expect(gateVerdict(fromAfar(slow, [1, 2, 3, 9]))).toMatchObject({ verdict: 'FAIL', reasons: [expect.stringMatching(/single: p50 at least 45\.0 ms/)] });
    });

    it('fails a single-row commit slower than its limit, and says by how much', () => {
        const slow = measured(Array.from({ length: 20 }, () => GATE_LIMITS.single.p50Ms + 30));
        const { verdict, reasons } = gateVerdict(withScenario('single', slow));
        expect(verdict).toBe('FAIL');
        expect(reasons).toEqual([expect.stringMatching(/single.*p50/)]);
    });

    it('fails a tail over its limit even when the median is fine', () => {
        const spiky = measured([...Array.from({ length: 15 }, () => 12), ...Array.from({ length: 5 }, () => GATE_LIMITS.single.p95Ms + 50)]);
        expect(gateVerdict(withScenario('single', spiky)).reasons).toEqual([expect.stringMatching(/single.*p95/)]);
    });

    it('compares a 200-row batch with writing the rows one by one, extrapolated from the largest batch that was written that way', () => {
        // batch50 "today" took 150 ms for 50 rows: 600 ms for 200. Through the door 700 ms is slower, 500 ms is not.
        expect(gateVerdict(withScenario('batch200', measured([700, 700, 700]))).reasons).toEqual([expect.stringMatching(/batch200.*one by one.*extrapolated/)]);
        expect(gateVerdict(withScenario('batch200', measured([500, 500, 500]))).verdict).toBe('PASS');
    });

    it('fails when concurrent committers of one account kept starting over', () => {
        const fighting = measured([12, 13, 14, 15], { attemptsPerCommit: GATE_LIMITS.concurrent.attemptsPerCommit + 1 });
        expect(gateVerdict(withScenario('concurrent', fighting)).reasons).toEqual([expect.stringMatching(/attempts/)]);
    });

    it('fails when one commit came close to giving up, even if the average hides it', () => {
        const starved = measured([12, 13, 14, 15], { attemptsPerCommit: 1.1, mostAttempts: GATE_LIMITS.concurrent.mostAttempts + 1 });
        expect(gateVerdict(withScenario('concurrent', starved)).reasons).toEqual([expect.stringMatching(/one commit needed/)]);
    });

    it('does not re-price a run made next to the database: the round trip assumed for the API plays no part in it', () => {
        // 38 ms measured, inside the 40 ms limit. Re-priced at an assumed 20 ms a round trip it would read 135 ms.
        const inRegion = { ...withScenario('single', measured([38, 38, 38, 38])), measuredInRegion: true, inRegionRttMs: 20 };
        expect(gateVerdict(fromAfar(inRegion, [0.5, 0.6, 0.7]))).toMatchObject({ verdict: 'PASS', reasons: [] });
    });

    it('fails a run made next to the database on what it measured, also where an estimate from afar would have passed it', () => {
        // 45 ms over five round trips of 8 ms: from afar that is at most 15 ms for the API; measured in the region it is 45.
        const slow = withScenario('single', measured([45, 45, 45, 45]));
        expect(gateVerdict(fromAfar({ ...slow, inRegionRttMs: 2 }, [8, 8, 8])).verdict).toBe('PASS');
        expect(gateVerdict(fromAfar({ ...slow, inRegionRttMs: 2, measuredInRegion: true }, [8, 8, 8]))).toMatchObject({
            verdict: 'FAIL',
            reasons: [expect.stringMatching(/single: p50 at least 45\.0 ms/)],
        });
    });

    it('fails when a commit failed in a run made next to the database, and says why the first one did', () => {
        const failing = measured([12, 13, 14, 15], { failedCommits: 2, firstFailure: 'EntityKeyConflictError: item x claims a unique key' });
        expect(gateVerdict({ ...withScenario('concurrent', failing), measuredInRegion: true })).toMatchObject({
            verdict: 'FAIL',
            reasons: ['concurrent: 2 commits failed; the first: EntityKeyConflictError: item x claims a unique key'],
        });
    });

    it('cannot tell, from afar, whether a failed commit was the door or the network', () => {
        const failing = measured([12, 13, 14, 15], { failedCommits: 1, firstFailure: 'MongoNetworkError: socket closed' });
        const { verdict, reasons } = gateVerdict(withScenario('single', failing));
        expect(verdict).toBe('INCONCLUSIVE');
        expect(reasons).toEqual([expect.stringMatching(/single: 1 commits failed; the first: MongoNetworkError.*from this distance.*in the region/)]);
    });

    it('fails, from anywhere, when the database refuses an operation the door needs — and says it is about the tier, not about speed', () => {
        const refused = measured([], { failedCommits: 1, firstFailure: 'MongoServerError: no', refusal: '$documents (AtlasError: not allowed in this tier)' });
        const report = { ...healthyReport(), quick: true, scenarios: [{ ...scenario('churn', refused, null, 5), cutShort: true }] };
        const { verdict, reasons, words } = gateVerdict({ ...report, stoppedEarly: [{ text: 'churn (door): the database refuses $documents' }] });
        expect(verdict).toBe('FAIL');
        expect(reasons[0]).toMatch(/churn: the database refuses \$documents \(AtlasError: not allowed in this tier\)/);
        expect(words).toMatch(/refuses an operation.*not a matter of speed/);
    });

    it('does not take --in-region on trust: a fastest ping far above what a neighbour has makes the run INCONCLUSIVE', () => {
        const claimed = { ...healthyReport(), measuredInRegion: true };
        expect(gateVerdict(fromAfar(claimed, [2, 3, 3])).verdict).toBe('PASS');
        expect(gateVerdict(fromAfar(claimed, [15, 15, 15])).reasons.join('\n')).not.toMatch(/not next to the database/);
        const { verdict, reasons } = gateVerdict(fromAfar(claimed, [16, 17, 18]));
        expect(verdict).toBe('INCONCLUSIVE');
        expect(reasons[0]).toMatch(/--in-region.*16\.0 ms.*not next to the database/);
    });

    it('takes this machine’s round trips off a commit only as often as the commit certainly made them, so that the upper bound is one', () => {
        // A commit of 6 round trips or 7, 6.4 on average, at 100 ms each: 760 ms is at most 172 ms for the API (6 taken off), over the 150 ms limit.
        // Taking 6.4 off would read 133 ms and pass it.
        const churn = measured([760, 760, 760, 760], { roundTripsPerCommit: 6.4, leastRoundTrips: 6 });
        const { verdict, reasons } = gateVerdict(fromAfar({ ...withScenario('churn', churn, null), inRegionRttMs: 2 }, [100, 100, 100]));
        expect(verdict).not.toBe('PASS');
        expect(reasons).toEqual([expect.stringMatching(/churn: p95 .*172\.0 ms/)]);
    });

    it('never passes a smoke run', () => {
        const { verdict, reasons } = gateVerdict({ ...healthyReport(), quick: true });
        expect(verdict).toBe('INCONCLUSIVE');
        expect(reasons).toEqual([expect.stringMatching(/smoke run \(--quick\)/)]);
    });

    it('does not judge the numbers of a scenario that was cut short: they describe the hold-up', () => {
        const report = healthyReport();
        const heldUp = { ...scenario('batch200', measured([40, 1200]), null, 200), cutShort: true };
        const stopped = {
            ...report,
            scenarios: [...report.scenarios.slice(0, 4), heldUp],
            stoppedEarly: [{ text: 'batch200 (door): commit 2 took 1200.0 ms' }],
        };
        const { verdict, reasons } = gateVerdict(stopped);
        expect(verdict).toBe('INCONCLUSIVE');
        expect(reasons).toEqual(['stopped early: batch200 (door): commit 2 took 1200.0 ms', 'concurrent: not measured']);
    });

    it('does not pass what it did not measure', () => {
        const report = healthyReport();
        expect(gateVerdict({ ...report, scenarios: report.scenarios.slice(1) })).toMatchObject({
            verdict: 'INCONCLUSIVE',
            reasons: [expect.stringMatching(/churn.*not measured/)],
        });
    });

    it('calls a throttled run inconclusive, whatever its numbers', () => {
        const throttled = { ...healthyReport(), pingAfterMs: [9, 9, 9, 9] };
        expect(gateVerdict(throttled)).toMatchObject({ verdict: 'INCONCLUSIVE', reasons: [expect.stringMatching(/round trip/)] });
    });

    it('calls a run that stopped itself inconclusive, and says why it stopped', () => {
        const report = healthyReport();
        const stopped = { ...report, scenarios: report.scenarios.slice(0, 2), stoppedEarly: [{ text: 'the plain round trip went from 1.0 ms to 9.0 ms' }] };
        const { verdict, reasons } = gateVerdict(stopped);
        expect(verdict).toBe('INCONCLUSIVE');
        expect(reasons[0]).toMatch(/stopped early.*round trip/);
    });
});

describe('renderPreflight', () => {
    const preflight = (pings: number[], options: Partial<SpeedTestOptions> = {}) =>
        renderPreflight({ options: { ...DEFAULTS, ...options }, plan: DEFAULT_PLAN, pingsMs: pings }).join('\n');

    it('says what the run will cost the cluster: operations, pace against the tier’s allowance, and how long', () => {
        const text = preflight([2, 2, 2, 3]);
        expect(text).toMatch(/about [\d,]+ document operations in about [\d,]+ commands/);
        expect(text).toMatch(/20 a second.*100/);
        expect(text).toMatch(/about \d+ minutes/);
        expect(text).toMatch(/stops by itself/);
    });

    it('prints the worst case next to the plan', () => {
        const worst = worstCaseLoad(DEFAULT_PLAN).documentOperations;
        expect(preflight([2, 2, 2, 3])).toMatch(new RegExp(`At worst about ${(Math.ceil(worst / 100) * 100).toLocaleString('en-US')} document operations`));
    });

    it('gives the resolution of the estimate per scenario', () => {
        const text = preflight([95, 100, 100, 105]);
        expect(text).toMatch(/single\s+to within 50\.0 ms/);
        expect(text).toMatch(/batch200\s+to within 50\.0 ms/);
    });

    it('says plainly when this machine is too far away to judge the single-row commit', () => {
        expect(preflight([95, 100, 100, 105])).toMatch(/cannot give a trustworthy verdict.*in the region/s);
        expect(preflight([2, 2, 2, 2.5])).not.toMatch(/cannot give a trustworthy verdict/);
    });

    it('needs no estimate, and has no resolution to print, when the run is made next to the database', () => {
        const text = preflight([1, 2, 3, 9], { measuredInRegion: true });
        expect(text).toMatch(/judged as measured/);
        expect(text).not.toMatch(/to within/);
    });
});

describe('renderReport', () => {
    const lines = renderReport(fromAfar({ ...healthyReport(), inRegionRttMs: 2 }, [40, 40, 41]));
    const text = lines.join('\n');

    it('says which numbers were measured here and which are the estimate for the API', () => {
        expect(text).toMatch(/measured from this machine/i);
        expect(text).toMatch(/estimated for the API/i);
        expect(text).toMatch(/40(\.0)? ms/);
    });

    it('shows every scenario through the door and as written today, and marks the one that was extrapolated', () => {
        expect(lines.filter((line) => /^\s*(churn|single|batch10|batch50|batch200|concurrent)\b/.test(line))).toHaveLength(22);
        expect(lines.filter((line) => /^\s*batch200\s+today\*/.test(line))).toHaveLength(2);
        expect(text).toMatch(/\* not run.*extrapolated from batch50/);
        expect(text).toMatch(/round trips/i);
    });

    it('prints the resolution of each scenario’s estimate', () => {
        expect(text).toMatch(/resolution/);
    });

    it('ends with the verdict in plain words', () => {
        expect(lines.at(-1)).toMatch(/^VERDICT: (PASS|FAIL|INCONCLUSIVE)/);
    });

    it('says what was really sent, next to what was planned', () => {
        expect(text).toMatch(/Sent: 6,000 document operations in 1,400 commands/);
    });

    describe('a scenario stopped at its first commit, one larger than the tier’s allowance', () => {
        const run: CommitterRun = {
            scenario: 'batch200',
            writer: 'door',
            committers: 1,
            operations: 603,
            networkMs: 10,
            heldUpAfterMs: 500,
            firstCommitLimitMs: 1000,
        };
        const reportStoppedAfter = (first: CommitSeen, of: CommitterRun = run) => {
            const sign = stopSignAfter(of, [first]);
            if (!sign) throw new Error('expected the run to stop');
            return renderReport({ ...healthyReport(), stoppedEarly: [sign] }).join('\n');
        };

        it('over its limit: says what it looks like, that it is not proven, and that a repeat run would tell little new', () => {
            const text = reportStoppedAfter({ elapsedMs: 1426, attempts: 1 });
            expect(text).toMatch(/603 document operations.*100 read and write operations a second/s);
            expect(text).toMatch(/does not prove it/);
            expect(text).toMatch(/run again.*same way/s);
            expect(text).toMatch(/the tier or the commit size/);
            expect(text).not.toMatch(/one try/);
        });

        it('failed: also says that one try is this test’s own setting, not how the API would behave', () => {
            const text = reportStoppedAfter({ elapsedMs: 2100, attempts: 0, failure: 'ran out of time' });
            expect(text).toMatch(/does not prove it/);
            expect(text).toMatch(/one try.*the API would have tried again/s);
        });

        it('says nothing of the kind for a commit inside the allowance, or an operation the database refuses', () => {
            const small = { ...run, scenario: 'batch10', operations: 33, firstCommitLimitMs: 150 } as const;
            expect(reportStoppedAfter({ elapsedMs: 1426, attempts: 1 }, small)).not.toMatch(/WHAT HAPPENED/);
            expect(reportStoppedAfter({ elapsedMs: 5, attempts: 0, failure: 'x', refusal: '$lookup' })).not.toMatch(/WHAT HAPPENED/);
        });
    });

    it('explains a commit held up by the tier in plain words: what happened, the documented limit, and what it means for the gate', () => {
        const report = healthyReport();
        const heldUp = { scenario: 'batch200', writer: 'door', operations: 603, elapsedMs: 1240, usualMs: 95 } as const;
        const cut = { ...scenario('batch200', measured([95, 1240]), null, 200), cutShort: true };
        const stopped = {
            ...report,
            scenarios: [...report.scenarios.slice(0, 4), cut],
            stoppedEarly: [{ text: 'batch200 (door): commit 2 took 1240.0 ms', heldUp }],
        };
        const explained = renderReport(stopped).join('\n');

        expect(explained).toMatch(/WHAT HAPPENED/);
        expect(explained).toMatch(/batch200.*603 document operations.*held up.*1240/s);
        expect(explained).toMatch(/100 read and write operations a second.*one second/s);
        expect(explained).toMatch(/Atlas Free Cluster Limits/);
        expect(explained).toMatch(/consistent with/);
        expect(explained).toMatch(/does not prove/);
        expect(explained).toMatch(/If that is what it was/);
        expect(explained).toMatch(/batch50.*ran clean/s);
        expect(explained).toMatch(/could not meet its limit of 1000 ms/);
        expect(renderReport(report).join('\n')).not.toMatch(/WHAT HAPPENED/);
    });

    it('marks a scenario that was cut short in the table', () => {
        const report = healthyReport();
        const cut = { ...scenario('batch200', measured([95, 1240]), null, 200), cutShort: true };
        const table = renderReport({ ...report, scenarios: [...report.scenarios.slice(0, 4), cut], stoppedEarly: [{ text: 'held up' }] }).join('\n');
        expect(table).toMatch(/batch200\s+door.*cut short/);
    });

    it('prints nothing that looks like a connection string', () => {
        expect(text).not.toMatch(/mongodb(\+srv)?:\/\//);
    });
});
