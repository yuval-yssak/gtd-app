import dayjs from 'dayjs';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { authenticateRequest } from '../auth/middleware.js';
import deviceSyncStateDAO from '../dataAccess/deviceSyncStateDAO.js';
import { COMMIT_HASH_PATTERN } from '../lib/commitHash.js';
import { EXPECT_USER_ID_REQUIRED, namedAccount, resolveDeviceAccount, SESSION_USER_MISMATCH } from '../lib/deviceAccount.js';
import { digestOf, entriesInBuckets } from '../lib/replicaDigest.js';
import { isReplicaEntityType, REPLICA_ENTITY_TYPES, readReplicaRows, readReplicaVersions } from '../lib/replicaRows.js';
import type { AuthVariables } from '../types/authTypes.js';
import { deviceSyncStateId, type EntityType } from '../types/entities.js';

/**
 * The replica check (docs/plans/sync-convergence.md § 4.6): a device proves it holds what the
 * server holds, and repairs itself when it does not.
 *
 *   GET  /sync/digest         the account's fingerprint, per bucket
 *   POST /sync/digest/rows    id + version of the rows in the buckets that differ
 *   POST /sync/rows           the current rows a repair needs
 *   POST /sync/digest/report  what the device found and did — the alarm for a sync bug
 *
 * Like a pull, every request names its account (`expectUserId`) and is served for any account
 * signed in on the device. None of them reads or moves the pull cursor. A client that never calls
 * them is unaffected; a server without them answers 404 and the client makes no claim.
 */

// ─── Limits ─────────────────────────────────────────────────────────────────

/** More names than any build knows types: the list is a query parameter, so it is bounded before it is read. */
const TYPES_MAX = 32;
const TYPE_NAME_MAX = 64;
/** A quarter of the fingerprint per request: at 20,000 rows that is ~5,000 id/version pairs (~450 KB). */
export const DIGEST_ROWS_BUCKETS_MAX = 64;
export const ROW_REFS_MAX = 200;
export const REPORT_ROWS_MAX = 200;
const ENTITY_ID_MAX = 256;
const VERSION_MAX = 64;
const DEVICE_ID_MAX = 128;
/** The largest valid body (a full report) is ~60 KB; anything past this is not one of ours. */
const BODY_MAX_BYTES = 256 * 1024;
/**
 * One drift report is one log entry. Cloud Logging caps an entry at 256 KB and Cloud Run splits a
 * longer stdout line into several; a quarter of that holds a full report of ordinary ids with room
 * to spare, and rows past it are counted (`rowsNotLogged`) instead of logged.
 */
export const DRIFT_LOG_ENTRY_MAX_BYTES = 64 * 1024;
/** A device's drift is logged at most this often; reports in between are answered and counted. */
const DRIFT_LOG_INTERVAL_SECONDS = 60;
/** A device that has never matched is expected to report drift for this long after its first report. */
const NEVER_MATCHED_GRACE_DAYS = 7;
const BLOCKED_LOG_INTERVAL_HOURS = 24;

// ─── Request shapes ─────────────────────────────────────────────────────────

const accountSchema = z.string().min(1).max(ENTITY_ID_MAX);
const typeNamesSchema = z.array(z.string().min(1).max(TYPE_NAME_MAX)).min(1).max(TYPES_MAX);
const entityIdSchema = z.string().min(1).max(ENTITY_ID_MAX);
const versionSchema = z.string().max(VERSION_MAX);

const digestRowsSchema = z.object({
    expectUserId: accountSchema,
    types: typeNamesSchema,
    buckets: z.array(z.number().int().min(0).max(255)).min(1).max(DIGEST_ROWS_BUCKETS_MAX),
});

const rowRefSchema = z.object({ entityType: z.string().refine(isReplicaEntityType), entityId: entityIdSchema });

const rowsSchema = z.object({ expectUserId: accountSchema, refs: z.array(rowRefSchema).min(1).max(ROW_REFS_MAX) });

/** How a device's row differed: older than the server's, newer, not on the device, or not on the server. */
const DRIFT_KINDS = ['stale', 'ahead', 'missing', 'extra'] as const;
/** What became of it. Everything but `repaired` left the device's row as it was. */
const DRIFT_RESULTS = ['repaired', 'unsentOp', 'changedMeanwhile', 'backupFailed', 'notSticking', 'failed'] as const;

// z.object strips keys it does not name, so nothing a client adds to a row can reach the log.
const driftRowSchema = z.object({
    entityType: z.string().min(1).max(TYPE_NAME_MAX),
    entityId: entityIdSchema,
    kind: z.enum(DRIFT_KINDS),
    localVersion: versionSchema.optional(),
    serverVersion: versionSchema.optional(),
    result: z.enum(DRIFT_RESULTS),
});

export type DriftReportRow = z.infer<typeof driftRowSchema>;

const deviceIdSchema = z.string().min(1).max(DEVICE_ID_MAX);

/** The outcomes that carry no rows: nothing differed, or nothing could be compared. */
const OUTCOMES_WITHOUT_ROWS: readonly string[] = ['matched', 'blocked'];

const reportSchema = z
    .object({
        expectUserId: accountSchema,
        deviceId: deviceIdSchema,
        appVersion: z.string().max(VERSION_MAX).optional(),
        /**
         * `matched`: nothing differed. `healed`: it differed, and the rows found were repaired.
         * `unresolved`: it still differs. `blocked`: the device could not be checked at all — its
         * queue of unsent changes has not drained for a day.
         */
        outcome: z.enum(['matched', 'healed', 'unresolved', 'blocked']),
        rows: z.array(driftRowSchema).max(REPORT_ROWS_MAX),
        /** Rows the device left out of `rows` to stay under the limit. */
        rowsOmitted: z.number().int().min(0).optional(),
        /** Rows still moving at the device's last look (an unsent edit, a change in flight): with any, `healed` is not a full match. */
        rowsNotCompared: z.number().int().min(0).optional(),
        /** With `blocked`: when the oldest unsent change was queued. */
        oldestUnsentAt: z.iso.datetime().optional(),
    })
    .refine((report) => !OUTCOMES_WITHOUT_ROWS.includes(report.outcome) || report.rows.length === 0);

type DriftReport = z.infer<typeof reportSchema>;

// ─── Shared steps ───────────────────────────────────────────────────────────

type ReplicaContext = Context<{ Variables: AuthVariables }>;

/** The account the request is served for, or the refusal to answer with. */
async function accountOf(c: ReplicaContext, expectUserId: string | undefined): Promise<{ userId: string } | { refusal: Response }> {
    const named = namedAccount(expectUserId);
    if (!named) {
        return { refusal: c.json(EXPECT_USER_ID_REQUIRED, 400) };
    }
    const userId = await resolveDeviceAccount(c.req.raw.headers, c.get('session').user.id, named);
    return userId ? { userId } : { refusal: c.json({ error: SESSION_USER_MISMATCH }, 412) };
}

/** The request body as `schema` reads it, or null when it is not JSON or not that shape. */
async function readBody<T>(c: ReplicaContext, schema: z.ZodType<T>): Promise<T | null> {
    const raw: unknown = await c.req.json().catch(() => null);
    const parsed = schema.safeParse(raw);
    return parsed.success ? parsed.data : null;
}

const INVALID_BODY = { error: 'invalid request' };

/** The types of a request that this build replicates, in the server's own order. A newer client's extra types are dropped. */
function knownTypes(names: readonly string[]): EntityType[] {
    return REPLICA_ENTITY_TYPES.filter((entityType) => names.includes(entityType));
}

function typesOfQuery(raw: string | undefined): string[] | null {
    const parsed = typeNamesSchema.safeParse(raw ? raw.split(',') : []);
    return parsed.success ? parsed.data : null;
}

const LOCAL_DIGEST_PATTERN = /^[0-9a-f]{16}$/;

type DeviceRowUpdate = Parameters<typeof deviceSyncStateDAO.updateOne>[1];

/** Stamps the device row that exists; a device without one (never bootstrapped, or reaped) is not created here. */
async function stampDeviceRow(deviceId: string, userId: string, update: DeviceRowUpdate) {
    await deviceSyncStateDAO.updateOne({ _id: deviceSyncStateId(deviceId, userId) }, update, { upsert: false });
}

// ─── The drift report ───────────────────────────────────────────────────────

type Severity = 'ERROR' | 'INFO';

/**
 * One log entry: a single line of JSON carrying its own `severity`, which Cloud Logging reads
 * whatever the stream. An object handed to `console.error` is printed over many lines — one log
 * entry each — and with at most 100 elements of an array.
 */
function logEntry(severity: Severity, message: string, details: Record<string, unknown>): void {
    const line = JSON.stringify({ severity, message, ...details });
    (severity === 'ERROR' ? console.error : console.log)(line);
}

function countsByKind(rows: readonly DriftReportRow[]) {
    return Object.fromEntries(DRIFT_KINDS.map((kind) => [kind, rows.filter((row) => row.kind === kind).length]));
}

const repairedCount = (rows: readonly DriftReportRow[]) => rows.filter((row) => row.result === 'repaired').length;

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** The leading rows whose JSON fits in `budgetBytes`. */
function rowsWithin(rows: readonly DriftReportRow[], budgetBytes: number): DriftReportRow[] {
    const sizes = rows.map((row) => jsonBytes(row) + 1);
    const fitting = sizes.findIndex((_, index) => sizes.slice(0, index + 1).reduce((total, size) => total + size, 0) > budgetBytes);
    return fitting === -1 ? [...rows] : rows.slice(0, fitting);
}

interface DriftJudgement {
    severity: Severity;
    message: string;
    isBeforeFirstMatch: boolean;
}

type DeviceRow = Awaited<ReturnType<typeof deviceSyncStateDAO.findOne>>;

/** A device that has never matched is still clearing what it collected before the check existed — for a week from its first report. */
function isBeforeFirstMatch(deviceRow: NonNullable<DeviceRow>, now: string): boolean {
    const isInGrace = !deviceRow.firstCheckReportTs || dayjs(now).diff(dayjs(deviceRow.firstCheckReportTs), 'day') < NEVER_MATCHED_GRACE_DAYS;
    return !deviceRow.lastVerifiedTs && isInGrace;
}

/**
 * Drift is the symptom of a sync bug, so a report is an error — unless it is expected: from a
 * device that has not matched yet (above), or from one the server has no row for and so cannot
 * judge. A repair that did not stick is never expected.
 */
function judgeDrift(report: DriftReport, deviceRow: DeviceRow, now: string): DriftJudgement {
    if (!deviceRow) {
        return { severity: 'INFO', message: '[sync-drift] an unregistered device reported rows that differed', isBeforeFirstMatch: false };
    }
    const isExpected = isBeforeFirstMatch(deviceRow, now);
    if (isExpected && !holdsNotSticking(report)) {
        return { severity: 'INFO', message: '[sync-drift] a device that has not matched yet found rows that differed', isBeforeFirstMatch: true };
    }
    return { severity: 'ERROR', message: '[sync-drift] a device held rows that differed from the server', isBeforeFirstMatch: isExpected };
}

interface ReportContext {
    report: DriftReport;
    userId: string;
    deviceRow: DeviceRow;
    now: string;
}

/** A report's turn at the log: taken, with the number of reports that went unlogged since the last one. */
interface LogClaim {
    reportsNotLogged: number;
}

function logDrift({ report, userId, deviceRow, now }: ReportContext, { reportsNotLogged }: LogClaim): void {
    const { severity, message, isBeforeFirstMatch: isBefore } = judgeDrift(report, deviceRow, now);
    const summary = {
        userId,
        deviceId: report.deviceId,
        // Rendered nowhere, but logged: only a real commit hash gets through.
        ...(report.appVersion && COMMIT_HASH_PATTERN.test(report.appVersion) ? { appVersion: report.appVersion } : {}),
        outcome: report.outcome,
        isBeforeFirstMatch: isBefore,
        counts: countsByKind(report.rows),
        repaired: repairedCount(report.rows),
        rowsOmitted: report.rowsOmitted ?? 0,
        rowsNotCompared: report.rowsNotCompared ?? 0,
        reportsNotLogged,
    };
    logEntry(severity, message, { ...summary, ...loggedRows(report, deviceRow, jsonBytes({ severity, message, ...summary })) });
}

/**
 * The rows of the entry — ids and versions only (driftRowSchema), never a row's content — as far as
 * they fit in one entry (256 bytes are kept for the envelope). None for a device without a row:
 * nothing limits how often an id the server has never seen may report, so its line stays small.
 */
function loggedRows(report: DriftReport, deviceRow: DeviceRow, summaryBytes: number) {
    if (!deviceRow) {
        return { rowsNotLogged: report.rows.length };
    }
    const rows = rowsWithin(report.rows, DRIFT_LOG_ENTRY_MAX_BYTES - summaryBytes - 256);
    return { ...(rows.length < report.rows.length ? { rowsNotLogged: report.rows.length - rows.length } : {}), rows };
}

const holdsNotSticking = (report: DriftReport) => report.rows.some((row) => row.result === 'notSticking');

/**
 * Which line a report competes for. A repair that does not stick has its own: sharing one, it was
 * never logged when an ordinary report of the same device had been logged within the minute.
 */
const logClaimFieldOf = (report: DriftReport) => (holdsNotSticking(report) ? 'lastNotStickingLogTs' : 'lastDriftLogTs');

/**
 * Takes this minute's log line for the device, and with it the count of reports that went unlogged
 * — one atomic step, so a burst of reports cannot each find the line free, and two reports claiming
 * different lines at the same moment (an ordinary and a not-sticking one) cannot both take the same
 * count. Null when another report holds the line; a device without a row has none to hold.
 */
async function claimDriftLog({ report, userId, deviceRow, now }: ReportContext): Promise<LogClaim | null> {
    if (!deviceRow) {
        return { reportsNotLogged: 0 };
    }
    const field = logClaimFieldOf(report);
    const recently = dayjs(now).subtract(DRIFT_LOG_INTERVAL_SECONDS, 'second').toISOString();
    const isFree = { $or: [{ [field]: { $exists: false } }, { [field]: { $lt: recently } }] };
    const before = await deviceSyncStateDAO.findOneAndUpdateReturningPrevious(
        { _id: deviceSyncStateId(report.deviceId, userId), ...isFree },
        { $set: { [field]: now, driftReportsNotLogged: 0 } },
    );
    return before && { reportsNotLogged: before.driftReportsNotLogged ?? 0 };
}

type LogOutcome = 'nothingToLog' | 'notLogged' | 'logged';

/** Logs the drift, at most once a minute per device; a report inside the minute is counted on the device row instead. */
async function logDriftWithinLimit(context: ReportContext): Promise<LogOutcome> {
    if (context.report.rows.length === 0 && context.report.outcome !== 'unresolved') {
        return 'nothingToLog';
    }
    const claim = await claimDriftLog(context);
    if (!claim) {
        return 'notLogged';
    }
    logDrift(context, claim);
    return 'logged';
}

/** Healed of what it found is a match only when nothing was left uncompared. */
const isFullMatch = (report: DriftReport) => report.outcome === 'matched' || (report.outcome === 'healed' && !report.rowsNotCompared);

function deviceRowUpdateFor({ report, deviceRow, now }: ReportContext, logged: LogOutcome): DeviceRowUpdate {
    const repaired = repairedCount(report.rows);
    const counted = { ...(repaired > 0 ? { rowsRepaired: repaired } : {}), ...(logged === 'notLogged' ? { driftReportsNotLogged: 1 } : {}) };
    return {
        $set: {
            lastCheckReportTs: now,
            ...(deviceRow?.firstCheckReportTs ? {} : { firstCheckReportTs: now }),
            ...(isFullMatch(report) ? { lastVerifiedTs: now } : {}),
            ...(repaired > 0 ? { lastRepairTs: now } : {}),
        },
        ...(Object.keys(counted).length > 0 ? { $inc: counted } : {}),
    };
}

/**
 * "Cannot be checked": the check never runs on a device with unsent changes, so one whose queue
 * has not drained for a day drifts unseen. Logged once a day per device — the client says it at
 * every start — and nothing about verification is stamped: nothing was compared.
 */
async function recordBlocked({ report, userId, deviceRow, now }: ReportContext): Promise<void> {
    const details = { userId, deviceId: report.deviceId, ...(report.oldestUnsentAt ? { oldestUnsentAt: report.oldestUnsentAt } : {}) };
    if (!deviceRow) {
        logEntry('INFO', '[sync-drift] an unregistered device cannot be checked: its unsent changes have not drained', details);
        return;
    }
    const dayAgo = dayjs(now).subtract(BLOCKED_LOG_INTERVAL_HOURS, 'hour').toISOString();
    const isDue = { $or: [{ lastBlockedReportTs: { $exists: false } }, { lastBlockedReportTs: { $lt: dayAgo } }] };
    const claimed = await deviceSyncStateDAO.findOneAndUpdate({ _id: deviceRow._id, ...isDue }, { $set: { lastBlockedReportTs: now } });
    if (claimed) {
        logEntry('ERROR', '[sync-drift] a device cannot be checked: its unsent changes have not drained', details);
    }
}

async function recordReport(report: DriftReport, userId: string): Promise<void> {
    const deviceRow = await deviceSyncStateDAO.findOne({ _id: deviceSyncStateId(report.deviceId, userId) });
    const context: ReportContext = { report, userId, deviceRow, now: dayjs().toISOString() };
    if (report.outcome === 'blocked') {
        return recordBlocked(context);
    }
    const logged = await logDriftWithinLimit(context);
    await stampDeviceRow(report.deviceId, userId, deviceRowUpdateFor(context, logged));
}

// ─── Routes ─────────────────────────────────────────────────────────────────

const boundedBody = bodyLimit({ maxSize: BODY_MAX_BYTES, onError: (c) => c.json({ error: 'request too large' }, 413) });

export const syncReplicaRoutes = new Hono<{ Variables: AuthVariables }>()
    .get('/digest', authenticateRequest, async (c) => {
        const types = typesOfQuery(c.req.query('types'));
        const localDigest = c.req.query('localDigest');
        if (!types || (localDigest !== undefined && !LOCAL_DIGEST_PATTERN.test(localDigest))) {
            return c.json(INVALID_BODY, 400);
        }
        // Optional (a client may only want the fingerprint), bounded like the report's when given.
        const deviceId = z.optional(deviceIdSchema).safeParse(c.req.query('deviceId'));
        if (!deviceId.success) {
            return c.json(INVALID_BODY, 400);
        }
        const account = await accountOf(c, c.req.query('expectUserId'));
        if ('refusal' in account) {
            return account.refusal;
        }
        const served = knownTypes(types);
        const digest = digestOf(await readReplicaVersions(account.userId, served));
        const matched = localDigest === digest.digest;
        if (matched && deviceId.data) {
            const now = dayjs().toISOString();
            await stampDeviceRow(deviceId.data, account.userId, { $set: { lastVerifiedTs: now, lastCheckReportTs: now } });
        }
        return c.json({ ...digest, types: served, matched });
    })
    .post('/digest/rows', authenticateRequest, boundedBody, async (c) => {
        const body = await readBody(c, digestRowsSchema);
        if (!body) {
            return c.json(INVALID_BODY, 400);
        }
        const account = await accountOf(c, body.expectUserId);
        if ('refusal' in account) {
            return account.refusal;
        }
        const versions = await readReplicaVersions(account.userId, knownTypes(body.types));
        return c.json({ rows: entriesInBuckets(versions, body.buckets) });
    })
    .post('/rows', authenticateRequest, boundedBody, async (c) => {
        const body = await readBody(c, rowsSchema);
        if (!body) {
            return c.json(INVALID_BODY, 400);
        }
        const account = await accountOf(c, body.expectUserId);
        if ('refusal' in account) {
            return account.refusal;
        }
        return c.json(await readReplicaRows(account.userId, body.refs));
    })
    .post('/digest/report', authenticateRequest, boundedBody, async (c) => {
        const report = await readBody(c, reportSchema);
        if (!report) {
            return c.json(INVALID_BODY, 400);
        }
        const account = await accountOf(c, report.expectUserId);
        if ('refusal' in account) {
            return account.refusal;
        }
        await recordReport(report, account.userId);
        return c.json({ ok: true });
    });
