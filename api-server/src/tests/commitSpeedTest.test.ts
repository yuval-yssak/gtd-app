/** The commit speed test against this file's database: that it measures through the real door, keeps to its pace, stops itself, and leaves nothing behind or touched that is not its own. */
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { promisify } from 'node:util';
import { type Db, MongoClient, MongoServerError } from 'mongodb';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TransactionPolicy } from '../lib/transactionRetry.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { dropThrowawayCollections, failureExit, main, runSpeedTest, type SpeedTestRun } from '../scripts/commitSpeedTest.js';
import { gateVerdict, plannedLoad, renderReport, type ScenarioPlan, type SpeedTestReport, THROWAWAY_PREFIX } from '../scripts/commitSpeedTestReport.js';
import { newCommitter, withSlowRead } from './commitTestKit.js';

/** A client of its own, as the CLI has: the speed test counts round trips from command events, which the server's client does not emit. */
const monitored = new MongoClient(process.env.MONGO_DB_URL ?? '', { monitorCommands: true });
const state: { db?: Db } = {};
const monitoredDb = () => {
    if (!state.db) throw new Error('the monitored client is not connected yet');
    return state.db;
};

beforeAll(async () => {
    await loadDataAccess('gtd_test');
    state.db = monitored.db(db.databaseName);
});

afterAll(async () => {
    await monitored.close();
    await closeDataAccess();
});

beforeEach(async () => {
    await dropThrowawayCollections(db);
    await db.collection('items').deleteMany({});
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

const collectionNames = async () => (await db.listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name).sort();
const throwawayNames = async () => (await collectionNames()).filter((name) => name.startsWith(THROWAWAY_PREFIX));

/** Small enough for a test: two commits per scenario, and — as in the default plan — no 200 rows written one by one. */
const TINY_PLAN: readonly ScenarioPlan[] = [
    { name: 'churn', rows: 5, committers: 1, samples: { door: 2, today: 0 } },
    { name: 'single', rows: 1, committers: 1, samples: { door: 2, today: 2 } },
    { name: 'batch10', rows: 10, committers: 1, samples: { door: 2, today: 2 } },
    { name: 'batch50', rows: 50, committers: 1, samples: { door: 2, today: 2 } },
    { name: 'batch200', rows: 200, committers: 1, samples: { door: 2, today: 0 } },
    { name: 'concurrent', rows: 1, committers: 2, samples: { door: 2, today: 2 } },
];

/** One scenario, for the tests that are about something else than the measurements. */
const ONE_SCENARIO: readonly ScenarioPlan[] = [{ name: 'batch10', rows: 10, committers: 1, samples: { door: 3, today: 0 } }];

/** Waits asked for by the run, never waited. */
function recordedSleep() {
    const waitsMs: number[] = [];
    return { waitsMs, sleep: async (ms: number) => void waitsMs.push(ms) };
}

const sumOf = (numbers: readonly number[]) => numbers.reduce((total, value) => total + value, 0);

/**
 * A run that does not depend on how busy the machine is: the round trip is a constant, and no
 * commit of a loaded test machine is taken for one that is a reason to stop. The tests of the run
 * stopping itself set those themselves.
 */
const tinyRun = (overrides: Partial<SpeedTestRun> = {}): SpeedTestRun => ({
    db: monitoredDb(),
    runId: 'test',
    plan: TINY_PLAN,
    options: { inRegionRttMs: 1, measuredInRegion: false, opsPerSecond: 1_000_000, quick: false },
    isStopRequested: () => false,
    log: () => undefined,
    ping: async () => 1,
    heldUpAfterMs: 600_000,
    firstCommitLimitOf: () => 600_000,
    ...overrides,
});

/** The same run with the rules for stopping as the command has them. */
function withTheRealStopRules(overrides: Partial<SpeedTestRun>): SpeedTestRun {
    const { heldUpAfterMs: _heldUp, firstCommitLimitOf: _limit, ...run } = tinyRun(overrides);
    return run;
}

describe('runSpeedTest', { timeout: 120_000 }, () => {
    describe('a whole run', () => {
        const whole: { report?: SpeedTestReport; lines: string[]; realRowsBefore?: unknown[]; namesBefore?: string[] } = { lines: [] };
        const report = () => {
            if (!whole.report) throw new Error('the run has not been made');
            return whole.report;
        };

        // One run for the assertions below: beforeEach has emptied the database, so the run is made inside the first test that needs it.
        const runOnce = async () => {
            if (whole.report) return;
            await db.collection<{ _id: string }>('items').insertOne({ _id: 'a-real-row' });
            whole.namesBefore = await collectionNames();
            whole.report = await runSpeedTest(tinyRun({ log: (line) => void whole.lines.push(line) }));
            whole.realRowsBefore = await db.collection('items').find({}).toArray();
            expect(await collectionNames()).toEqual(whole.namesBefore);
        };
        beforeEach(runOnce);

        it('measures every scenario through the door and as written today, and counts the round trips of each', () => {
            expect(report().scenarios.map(({ name, rows, committers }) => [name, rows, committers])).toEqual([
                ['churn', 5, 1],
                ['single', 1, 1],
                ['batch10', 10, 1],
                ['batch50', 50, 1],
                ['batch200', 200, 1],
                ['concurrent', 1, 2],
            ]);
            expect(report().scenarios.map(({ door }) => door.samplesMs.length)).toEqual([4, 2, 2, 2, 2, 4]);
            expect(report().scenarios.every(({ door, today, cutShort }) => door.failedCommits === 0 && (today?.failedCommits ?? 0) === 0 && !cutShort)).toBe(
                true,
            );
            // The door's five round trips whatever the batch; today's three per row.
            expect(
                report()
                    .scenarios.slice(1, 5)
                    .map(({ door }) => door.roundTripsPerCommit),
            ).toEqual([5, 5, 5, 5]);
            expect(
                report()
                    .scenarios.slice(1, 4)
                    .map(({ today }) => today?.roundTripsPerCommit),
            ).toEqual([3, 30, 150]);
            expect(report().stoppedEarly).toEqual([]);
        });

        it('creates rows and deletes them first: the read for rows that are new, tombstones written and taken away again', () => {
            const [churn] = report().scenarios;
            // Create (6: with the read for new rows), delete (6: with the tombstones), create again (7: the tombstones go), delete (6).
            expect(churn?.door.roundTripsPerCommit).toBe((6 + 6 + 7 + 6) / 4);
            expect(churn?.today).toBeNull();
        });

        it('does not write 200 rows one by one: that side is left to be extrapolated', () => {
            expect(report().scenarios.find(({ name }) => name === 'batch200')?.today).toBeNull();
        });

        it('pings before every commit, so the round trip is known for the time the commits were made', () => {
            // Two commits per committer (four for the two pairs of the first scenario): four more scenarios through the door and three as today with one committer, and the concurrent one with two, both ways.
            expect(report().pingDuringMs).toHaveLength(4 + 2 * 4 + 2 * 3 + 2 * 2 * 2);
            expect(report().pingBeforeMs.length).toBeGreaterThan(0);
            expect(report().pingAfterMs.length).toBeGreaterThan(0);
        });

        it('says before the first commit what the run will cost the cluster', () => {
            expect(whole.lines.join('\n')).toMatch(/Planned load: about [\d,]+ document operations/);
        });

        it('books what it sent, and that is what the plan said it would send', () => {
            const planned = plannedLoad(TINY_PLAN);
            // This run's pings are a constant, not commands: 3 to warm up, 20 before, 20 after, one per commit.
            const pings = 3 + 20 + 20 + report().pingDuringMs.length;
            const [commands, documentOperations] = [planned.commands - pings, planned.documentOperations - pings];
            // The first create of the first scenario finds no tombstones to remove (one command, five documents less); two committers of one account may run again.
            expect(report().sent.commands).toBeGreaterThanOrEqual(commands - 1);
            expect(report().sent.commands).toBeLessThan(commands + 40);
            expect(report().sent.documentOperations).toBeGreaterThanOrEqual(documentOperations - 5);
            expect(report().sent.documentOperations).toBeLessThan(documentOperations + 80);
        });

        it('leaves the database as it found it: no collection of its own, and no real one created or changed', async () => {
            expect(whole.realRowsBefore).toEqual([{ _id: 'a-real-row' }]);
            expect(await throwawayNames()).toEqual([]);
        });
    });

    it('waits, after every step, for as long as what it really sent takes at its pace', async () => {
        const { waitsMs, sleep } = recordedSleep();
        const opsPerSecond = 10;
        const report = await runSpeedTest(
            tinyRun({ plan: ONE_SCENARIO, options: { inRegionRttMs: 1, measuredInRegion: false, opsPerSecond, quick: false }, sleep }),
        );

        expect(sumOf(waitsMs)).toBeCloseTo((report.sent.documentOperations / opsPerSecond) * 1000, 3);
        // The largest step is the account's first commit of 10 rows (35 operations: with the deletion check) — not the seeding, which goes in at 20 rows a time.
        expect(Math.max(...waitsMs)).toBeCloseTo((35 / opsPerSecond) * 1000, 3);
    });

    it('spreads the rows written one by one over the pace instead of sending them as one burst, and does not count the waits as the commit’s time', async () => {
        const { waitsMs, sleep } = recordedSleep();
        const plan: ScenarioPlan[] = [{ name: 'batch50', rows: 50, committers: 1, samples: { door: 0, today: 1 } }];
        const slowSleep = async (ms: number) => {
            await sleep(ms);
            await sleepFor(20);
        };
        const report = await runSpeedTest(
            tinyRun({ plan, options: { inRegionRttMs: 1, measuredInRegion: false, opsPerSecond: 10, quick: false }, sleep: slowSleep }),
        );

        // A wait after each of the 50 rows, each for the four operations of one row.
        expect(waitsMs.filter((wait) => Math.abs(wait - 400) < 0.001)).toHaveLength(50);
        // Fifty waits of 20 ms are a second; the commit's own time is far below it.
        const [commitMs] = report.scenarios[0]?.today?.samplesMs ?? [];
        expect(commitMs).toBeLessThan(900);
    });

    describe('a commit that stalls on every run it is given', () => {
        /** The door over the run's own collections, every read of it stalling for longer than an attempt may take — with the policy the run asked for. */
        const alwaysStalling: SpeedTestRun['committerOf'] = (store, policy) =>
            newCommitter({ ...policy, attemptBudgetMs: 1000 }, withSlowRead(store, 'item', [1300, 1300, 1300, 1300, 1300]));

        it('is sent once and never again: a single committer’s commit gets one run, and the run waits for exactly what that one sent', async () => {
            const { waitsMs, sleep } = recordedSleep();
            const options = { inRegionRttMs: 1, measuredInRegion: false, opsPerSecond: 10, quick: false };
            const report = await runSpeedTest(tinyRun({ plan: ONE_SCENARIO, options, sleep, committerOf: alwaysStalling }));

            // The read and its 10 rows (11) and the abort (1) — not the 12 again for every further run the door would otherwise make.
            // It is the last thing the run sent: this run's pings are a constant, not commands.
            expect(waitsMs.at(-1)).toBeCloseTo((12 / 10) * 1000, 3);
            expect(sumOf(waitsMs)).toBeCloseTo((report.sent.documentOperations / 10) * 1000, 3);
            expect(report.sent.documentOperations).toBeLessThanOrEqual(plannedLoad(ONE_SCENARIO).documentOperations);
        });

        it('ends the run there: the scenario is marked cut short, the cause is named, and the verdict is INCONCLUSIVE from afar', async () => {
            const report = await runSpeedTest(tinyRun({ plan: ONE_SCENARIO, committerOf: alwaysStalling }));

            expect(report.scenarios).toMatchObject([{ name: 'batch10', cutShort: true, door: { failedCommits: 1, samplesMs: [] } }]);
            expect(report.stoppedEarly).toEqual([
                { text: expect.stringMatching(/batch10 \(door\): commit 1 failed: TransactionRetriesExhaustedError.*1 attempts.*AttemptOutOfTimeError/) },
            ]);
            expect(gateVerdict(report).verdict).toBe('INCONCLUSIVE');
            expect(await throwawayNames()).toEqual([]);
        });
    });

    describe('the committers', () => {
        const recordingPolicies = () => {
            const policies: Partial<TransactionPolicy>[] = [];
            const committerOf: SpeedTestRun['committerOf'] = (store, policy) => {
                policies.push(policy);
                return newCommitter(policy, store);
            };
            return { policies, committerOf };
        };

        it('of a scenario with one committer get one run per commit', async () => {
            const { policies, committerOf } = recordingPolicies();
            await runSpeedTest(tinyRun({ plan: [{ name: 'churn', rows: 5, committers: 1, samples: { door: 1, today: 0 } }, ...ONE_SCENARIO], committerOf }));
            expect(policies).toEqual([{ maxAttempts: 1 }, { maxAttempts: 1 }]);
        });

        it('of the scenario with two are two committers of their own, as two server instances are, with the door’s own number of runs', async () => {
            const { policies, committerOf } = recordingPolicies();
            const plan: ScenarioPlan[] = [{ name: 'concurrent', rows: 1, committers: 2, samples: { door: 2, today: 0 } }];
            await runSpeedTest(tinyRun({ plan, committerOf }));
            expect(policies).toEqual([{}, {}]);
        });
    });

    it('reports the fewest round trips a commit of each kind makes, for the estimate from afar', async () => {
        const plan: ScenarioPlan[] = [
            { name: 'churn', rows: 5, committers: 1, samples: { door: 1, today: 0 } },
            { name: 'batch10', rows: 10, committers: 1, samples: { door: 1, today: 1 } },
        ];
        const report = await runSpeedTest(tinyRun({ plan }));
        expect(report.scenarios.map(({ door, today }) => [door.leastRoundTrips, today?.leastRoundTrips])).toEqual([
            [6, undefined],
            [5, 30],
        ]);
    });

    it('stops at the commit that took about a second longer than the ones before it, inside the scenario, and calls that consistent with the tier’s cooldown', async () => {
        // The third read of the door waits 1.2 seconds — what a connection made to wait looks like from here — well inside an attempt's time.
        const heldUpOnce: SpeedTestRun['committerOf'] = (store, policy) =>
            newCommitter({ ...policy, attemptBudgetMs: 60_000, commitBudgetMs: 60_000 }, withSlowRead(store, 'item', [0, 0, 1200]));
        const plan: ScenarioPlan[] = [{ name: 'batch10', rows: 10, committers: 1, samples: { door: 5, today: 2 } }];
        const report = await runSpeedTest(tinyRun({ plan, committerOf: heldUpOnce, heldUpAfterMs: 700 }));

        const [batch10] = report.scenarios;
        expect(batch10?.door.samplesMs).toHaveLength(3);
        expect(batch10).toMatchObject({ cutShort: true, today: null });
        expect(report.stoppedEarly).toMatchObject([{ heldUp: { scenario: 'batch10', writer: 'door', operations: 33 } }]);
        expect(report.stoppedEarly[0]?.heldUp?.elapsedMs).toBeGreaterThan(1150);
        expect(renderReport(report).join('\n')).toMatch(/WHAT HAPPENED[\s\S]*consistent with/);
    });

    it('does not stop at a first commit of 200 rows that takes 600 ms, and does not put it down to the tier: that is inside the scenario’s limit', async () => {
        const slowFirst: SpeedTestRun['committerOf'] = (store, policy) =>
            newCommitter({ ...policy, attemptBudgetMs: 60_000, commitBudgetMs: 60_000 }, withSlowRead(store, 'item', [550]));
        const plan: ScenarioPlan[] = [{ name: 'batch200', rows: 200, committers: 1, samples: { door: 2, today: 0 } }];
        const report = await runSpeedTest(withTheRealStopRules({ plan, committerOf: slowFirst }));

        expect(report.stoppedEarly).toEqual([]);
        expect(report.scenarios[0]?.door.samplesMs).toHaveLength(2);
        // The read's 550 ms and the work of 200 rows: about 600 ms, far over the commit's five round trips and inside its limit of 1000 ms.
        expect(report.scenarios[0]?.door.samplesMs[0]).toBeGreaterThan(540);
    });

    it('stops at a first commit that is over the scenario’s own limit, without putting it down to the tier', async () => {
        // 150 ms is the limit of the 10-row batch; its first commit is made to take over a second.
        const overTheLimit: SpeedTestRun['committerOf'] = (store, policy) =>
            newCommitter({ ...policy, attemptBudgetMs: 60_000, commitBudgetMs: 60_000 }, withSlowRead(store, 'item', [1100]));
        const report = await runSpeedTest(withTheRealStopRules({ plan: ONE_SCENARIO, committerOf: overTheLimit }));

        expect(report.stoppedEarly).toEqual([
            { text: expect.stringMatching(/batch10 \(door\): the first commit took .* over the scenario’s limit of 150 ms/) },
        ]);
        expect(report.scenarios[0]?.door.samplesMs).toHaveLength(1);
    });

    it('goes no further after a scenario whose later commits were much slower than its earlier ones', async () => {
        // Each committer's later reads are slowed; two committers are not stopped commit by commit, so the scenario runs to its end.
        const slowingDown: SpeedTestRun['committerOf'] = (store, policy) =>
            newCommitter(policy, withSlowRead(store, 'item', [0, 0, 150, 150, 150, 150, 150, 150]));
        const plan: ScenarioPlan[] = [
            { name: 'concurrent', rows: 1, committers: 2, samples: { door: 4, today: 0 } },
            { name: 'single', rows: 1, committers: 1, samples: { door: 2, today: 0 } },
        ];
        const report = await runSpeedTest(tinyRun({ plan, committerOf: slowingDown }));

        expect(report.scenarios.map(({ name }) => name)).toEqual(['concurrent']);
        expect(report.scenarios[0]?.door.samplesMs).toHaveLength(8);
        expect(report.stoppedEarly).toEqual([{ text: expect.stringMatching(/concurrent: the second half of its commits/) }]);
    });

    it('waits for the pace one wait at a time, also with two committers: two waits at once would be twice the pace', async () => {
        const waiting = { now: 0, most: 0 };
        const sleep = async () => {
            waiting.now += 1;
            waiting.most = Math.max(waiting.most, waiting.now);
            await sleepFor(5);
            waiting.now -= 1;
        };
        const plan: ScenarioPlan[] = [{ name: 'concurrent', rows: 1, committers: 2, samples: { door: 6, today: 6 } }];
        await runSpeedTest(tinyRun({ plan, sleep }));
        expect(waiting.most).toBe(1);
    });

    it('refuses a client that does not report its commands, before it creates anything: nothing would be booked, and the run would go unpaced', async () => {
        const silent = new MongoClient(process.env.MONGO_DB_URL ?? '');
        try {
            await expect(runSpeedTest(tinyRun({ db: silent.db(db.databaseName) }))).rejects.toThrow(/monitorCommands/);
            expect(await throwawayNames()).toEqual([]);
        } finally {
            await silent.close();
        }
    });

    it('stops by itself when the plain round trip slows down, measures no further scenario, and still cleans up', async () => {
        const pings = { count: 0 };
        // Steady for the warm-up, the 20 pings before the run and the first scenario; then thirty times slower.
        const ping = async () => {
            pings.count += 1;
            return pings.count <= 23 + 4 ? 1 : 30;
        };
        const report = await runSpeedTest(tinyRun({ ping }));

        expect(report.stoppedEarly).toEqual([{ text: expect.stringMatching(/round trip/) }]);
        expect(report.scenarios.map(({ name }) => name)).not.toContain('batch200');
        expect(gateVerdict(report).verdict).toBe('INCONCLUSIVE');
        expect(await throwawayNames()).toEqual([]);
    });

    describe('a commit that fails', () => {
        const plan: ScenarioPlan[] = [
            { name: 'single', rows: 1, committers: 1, samples: { door: 2, today: 2 } },
            { name: 'batch10', rows: 10, committers: 1, samples: { door: 3, today: 2 } },
            { name: 'batch50', rows: 50, committers: 1, samples: { door: 2, today: 0 } },
        ];
        // A unique index the run does not expect: a batch gives all its rows one title, so its first commit is refused.
        const failingRun = async () => {
            await db.collection(`${THROWAWAY_PREFIX}test_items`).createIndex({ user: 1, title: 1 }, { unique: true });
            return runSpeedTest(tinyRun({ plan }));
        };

        it('is counted with its first cause, and is the last commit of the run', async () => {
            const report = await failingRun();

            const [single, batch10] = report.scenarios;
            expect(single?.door.failedCommits).toBe(0);
            expect(batch10).toMatchObject({ cutShort: true, today: null, door: { failedCommits: 1, samplesMs: [] } });
            expect(batch10?.door.firstFailure).toMatch(/EntityKeyConflictError.*first cause: MongoBulkWriteError: E11000/);
            expect(batch10?.door.refusal).toBeUndefined();
            expect(report.scenarios).toHaveLength(2);
            expect(report.stoppedEarly).toEqual([{ text: expect.stringMatching(/batch10 \(door\): commit 1 failed: EntityKeyConflictError/) }]);
        });

        it('is a FAIL only in a run made next to the database; from afar it may have been the network', async () => {
            const report = await failingRun();

            expect(gateVerdict(report)).toMatchObject({
                verdict: 'INCONCLUSIVE',
                reasons: expect.arrayContaining([expect.stringMatching(/batch10: 1 commits failed; the first: EntityKeyConflictError.*from this distance/)]),
            });
            expect(gateVerdict({ ...report, measuredInRegion: true })).toMatchObject({
                verdict: 'FAIL',
                reasons: expect.arrayContaining([expect.stringMatching(/batch10: 1 commits failed; the first: EntityKeyConflictError/)]),
            });
        });
    });

    it('reports an operation the database refuses by its name, as a finding of its own, on the first commit of the run', async () => {
        const refusal = new MongoServerError({ ok: 0, code: 8000, codeName: 'AtlasError', errmsg: '$documents is not allowed in this atlas tier' });
        // The answer of a tier that leaves the stage out, in place of the server's: the door's read for rows that are new.
        const onATierWithoutTheStage: SpeedTestRun['committerOf'] = (store, policy) => {
            const refusing = new Proxy(store.db, {
                get: (target, property, receiver) =>
                    property === 'aggregate' ? () => ({ toArray: () => Promise.reject(refusal) }) : Reflect.get(target, property, receiver),
            });
            return newCommitter(policy, { ...store, db: refusing });
        };
        const report = await runSpeedTest(tinyRun({ committerOf: onATierWithoutTheStage }));

        expect(report.scenarios).toMatchObject([{ name: 'churn', cutShort: true, door: { failedCommits: 1 } }]);
        expect(report.scenarios[0]?.door.refusal).toMatch(/^\$documents, refused by Atlas \(AtlasError: \$documents is not allowed in this atlas tier\)/);
        expect(report.stoppedEarly).toEqual([{ text: expect.stringMatching(/churn \(door\): the database refuses \$documents/) }]);
        const { verdict, reasons, words } = gateVerdict(report);
        expect(verdict).toBe('FAIL');
        expect(reasons[0]).toMatch(/churn: the database refuses \$documents/);
        expect(words).toMatch(/not a matter of speed/);
        expect(await throwawayNames()).toEqual([]);
    });

    it('cleans up when it is stopped half way, and says it was stopped', async () => {
        const checks = { count: 0 };
        const stopAfterAWhile = () => {
            checks.count += 1;
            return checks.count > 2;
        };
        await expect(runSpeedTest(tinyRun({ plan: ONE_SCENARIO, isStopRequested: stopAfterAWhile }))).rejects.toThrow(/stopped/);
        expect(await throwawayNames()).toEqual([]);
    });

    it('cleans up when it fails half way', async () => {
        const failing = () => {
            throw new Error('the terminal is gone');
        };
        await expect(runSpeedTest(tinyRun({ plan: ONE_SCENARIO, log: failing }))).rejects.toThrow('the terminal is gone');
        expect(await throwawayNames()).toEqual([]);
    });

    it('names --cleanup-only when it could not drop its collections', async () => {
        const realDb = monitoredDb();
        const refusingToList = new Proxy(realDb, {
            get: (target, property, receiver) =>
                property === 'listCollections'
                    ? () => {
                          throw new Error('not authorized to list collections');
                      }
                    : Reflect.get(target, property, receiver),
        });
        await expect(runSpeedTest(tinyRun({ plan: ONE_SCENARIO, db: refusingToList }))).rejects.toThrow(/could not drop.*--cleanup-only/s);
    });
});

describe('dropThrowawayCollections', () => {
    it('drops the leftovers of any run, and nothing else', async () => {
        await db.collection<{ _id: string }>('items').insertOne({ _id: 'a-real-row' });
        await db.createCollection(`${THROWAWAY_PREFIX}old1_items`);
        await db.createCollection(`${THROWAWAY_PREFIX}old2_operations`);
        // Contains the prefix without starting with it: not the speed test's.
        await db.createCollection(`keep_${THROWAWAY_PREFIX}items`);
        const before = (await collectionNames()).filter((name) => !name.startsWith(THROWAWAY_PREFIX));

        const dropped = await dropThrowawayCollections(db);

        expect(dropped.sort()).toEqual([`${THROWAWAY_PREFIX}old1_items`, `${THROWAWAY_PREFIX}old2_operations`]);
        expect(await collectionNames()).toEqual(before);
        expect(await db.collection('items').countDocuments()).toBe(1);
        await db.collection(`keep_${THROWAWAY_PREFIX}items`).drop();
    });
});

describe('main', { timeout: 120_000 }, () => {
    const printed = () => {
        const lines: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((line: unknown) => void lines.push(String(line)));
        return lines;
    };
    const withUrl = () => vi.stubEnv('COMMIT_SPEED_TEST_MONGO_URL', process.env.MONGO_DB_URL ?? '');

    it('with --cleanup-only drops what an earlier run left, names it, measures nothing and needs no confirmation', async () => {
        withUrl();
        const lines = printed();
        await db.createCollection(`${THROWAWAY_PREFIX}killed_items`);
        await db.collection<{ _id: string }>('items').insertOne({ _id: 'a-real-row' });

        await expect(main(['--database', db.databaseName, '--cleanup-only'])).resolves.toBe(0);

        expect(await throwawayNames()).toEqual([]);
        expect(lines.join('\n')).toMatch(new RegExp(`Dropped 1 throwaway collections:\\s+${THROWAWAY_PREFIX}killed_items`));
        expect(await db.collection('items').countDocuments()).toBe(1);
    });

    const unattended = { isInteractive: false, ask: async () => '' };
    const answering = (answer: string) => ({ isInteractive: true, ask: async () => answer });

    it('does not measure until it is told that the operator knows whose cluster this is', async () => {
        withUrl();
        printed();
        await expect(main(['--database', db.databaseName, '--quick'], unattended)).rejects.toThrow(/shared with production.*--confirm-shared-cluster/s);
        await expect(main(['--database', db.databaseName, '--quick'], answering('yes'))).rejects.toThrow(/Not confirmed/);
        expect(await throwawayNames()).toEqual([]);
    });

    it('measures once the database name is typed, prints the load, both tables and a verdict, and leaves nothing behind', async () => {
        withUrl();
        const lines = printed();
        // The pace of a cluster of one's own would not be accepted without the flag; the typed name confirms the rest.
        const exitCode = await main(['--database', db.databaseName, '--quick', '--own-cluster', '--ops-per-second', '100000'], answering(db.databaseName));

        const text = lines.join('\n');
        // A smoke run is never a pass, whatever it measured.
        expect(exitCode).toBe(3);
        expect(text).toMatch(/smoke run \(--quick\)/);
        expect(text).toMatch(/VERDICT: INCONCLUSIVE/);
        expect(text).toMatch(/shared with production/);
        expect(text).toMatch(/Planned load/);
        expect(text).toMatch(/MEASURED FROM THIS MACHINE/);
        expect(text).toMatch(/VERDICT: /);
        expect(await throwawayNames()).toEqual([]);
    });

    it('judges a run made next to the database as it was measured, and says so', async () => {
        withUrl();
        const lines = printed();
        await main(['--database', db.databaseName, '--quick', '--own-cluster', '--ops-per-second', '100000', '--in-region'], unattended);

        const text = lines.join('\n');
        expect(text).toMatch(/judged as measured/);
        expect(text).toMatch(/MEASURED NEXT TO THE DATABASE \(--in-region\)/);
        expect(text).not.toMatch(/ESTIMATED FOR THE API/);
    });

    it('refuses a pace above half the shared tier’s allowance on a cluster that others use', async () => {
        withUrl();
        await expect(main(['--database', db.databaseName, '--confirm-shared-cluster', '--ops-per-second', '80'], unattended)).rejects.toThrow(/--own-cluster/);
    });

    it('refuses the production database before it connects anywhere', async () => {
        await expect(main(['--database', 'gtd', '--confirm-shared-cluster'])).rejects.toThrow(/production/);
    });

    it('says which variable is missing rather than connect to a default', async () => {
        vi.stubEnv('COMMIT_SPEED_TEST_MONGO_URL', '');
        await expect(main(['--database', db.databaseName, '--cleanup-only'])).rejects.toThrow(/COMMIT_SPEED_TEST_MONGO_URL/);
    });
});

describe('how the command ends when it could not run', () => {
    it('prints the reason without a connection string the error quotes, and exits 2', () => {
        const quoting = new Error('could not reach mongodb+srv://app:hunter2@cluster0.example.mongodb.net/gtd?retryWrites=true');
        expect(failureExit(quoting)).toEqual({ exitCode: 2, line: '❌ Error: could not reach <connection string>' });
    });
});

describe('the command itself', { timeout: 180_000 }, () => {
    const run = promisify(execFile);
    const script = new URL('../scripts/commitSpeedTest.ts', import.meta.url).pathname;
    const command = (args: string[], url: string) =>
        run(process.execPath, ['--import', 'tsx', script, ...args], { env: { ...process.env, COMMIT_SPEED_TEST_MONGO_URL: url } });

    it('exits 0 after a clean-up and prints what it dropped', async () => {
        await db.createCollection(`${THROWAWAY_PREFIX}killed_items`);
        const { stdout } = await command(['--database', db.databaseName, '--cleanup-only'], process.env.MONGO_DB_URL ?? '');
        expect(stdout).toMatch(/Dropped 1 throwaway collections/);
        expect(await throwawayNames()).toEqual([]);
    });

    it('cleans up and exits 130 when it is sent SIGTERM in the middle of a run', async () => {
        // Paced slowly enough to be still running when the signal comes; the wait it is in ends with the signal.
        const child = spawn(
            process.execPath,
            ['--import', 'tsx', script, '--database', db.databaseName, '--quick', '--own-cluster', '--ops-per-second', '40'],
            {
                env: { ...process.env, COMMIT_SPEED_TEST_MONGO_URL: process.env.MONGO_DB_URL ?? '' },
            },
        );
        const output: string[] = [];
        child.stdout.on('data', (chunk: Buffer) => void output.push(chunk.toString()));
        child.stderr.on('data', (chunk: Buffer) => void output.push(chunk.toString()));
        await vi.waitFor(() => expect(output.join('')).toMatch(/Planned load/), { timeout: 90_000, interval: 100 });
        expect(await throwawayNames()).not.toEqual([]);

        child.kill('SIGTERM');
        const [exitCode] = await once(child, 'exit');

        expect(exitCode).toBe(130);
        expect(output.join('')).toMatch(/stopped before the run finished/);
        expect(await throwawayNames()).toEqual([]);
    });

    it('exits 2 with the reason on one line, and without the connection string, when it cannot run', async () => {
        const secretUrl = 'mongodb://app:hunter2@127.0.0.1:1/?serverSelectionTimeoutMS=300';
        const failed = await command(['--database', db.databaseName, '--cleanup-only'], secretUrl).catch((err: unknown) => err);
        expect(failed).toMatchObject({ code: 2, stderr: expect.stringMatching(/^❌ /) });
        expect(JSON.stringify(failed)).not.toMatch(/hunter2/);
    });
});
