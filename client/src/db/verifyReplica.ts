import dayjs from 'dayjs';
import type { IDBPDatabase } from 'idb';
import {
    fetchReplicaDigest,
    fetchReplicaRows,
    fetchReplicaVersions,
    REPLICA_BUCKETS_PER_REQUEST,
    REPLICA_REPORT_ROWS_MAX,
    REPLICA_ROWS_PER_REQUEST,
    type ReplicaCheckAccount,
    type ReplicaCheckReport,
    ReplicaCheckUnsupportedError,
    type ReplicaDriftRow,
    type ReplicaRowsAnswer,
    type ReplicaVersion,
    reportReplicaCheck,
} from '#api/syncClient';
import { ENTITY_STORE_BY_TYPE, type EntityStoreName, isKnownEntityType } from '../lib/entityStores';
import { bucketOf, differingBuckets, digestOf } from '../lib/replicaDigest';
import { hasAtLeastOne } from '../lib/typeUtils';
import type { EntityType, MyDB } from '../types/MyDB';
import { SYNC_APPLY_LOCK, withCrossContextLock } from './crossContextLock';
import { getOrCreateDeviceId } from './deviceId';
import { dropReplacedRows, keepReplacedRows, type RepairLedgerEntry, type ReplacedRow } from './replicaCheckStore';
import { pullFromServer, remapUser } from './syncHelpers';
import { entityKey, isAwaitingDeleteEcho } from './unconfirmedDeletes';

/**
 * The replica check (docs/plans/sync-convergence.md § 4.6): proves that this device holds, for one
 * account, exactly the rows the server holds — same ids, same `updatedTs` — and repairs it when it
 * does not. Sync delivers changes; this is the net under it, for whatever sync got wrong.
 *
 * The one thing it must never do is erase an edit the server has not received. So:
 *   - it runs only with an empty queue, and a row with a queued op is never touched;
 *   - a difference counts only when the device's row AND the server's version are the same before
 *     and after a wait and a fresh pull — anything still moving is left for the next check;
 *   - the queue and the row are read again inside the transaction that overwrites, so an edit made
 *     a millisecond earlier wins;
 *   - the copy being replaced is committed to its own database first (replicaCheckStore.ts), and a
 *     row whose copy cannot be written is not repaired.
 *
 * It reads the fingerprint and rows only: the pull cursor is never read, written or acknowledged
 * here. Nothing in this module touches `window`, so it could run in the Service Worker; it is
 * started from window contexts only (replicaCheckRunner.ts).
 */

/**
 * The wait between the two looks. A server write stores the row first and logs its op after — for
 * that long the fingerprint already shows a version no pull can deliver yet. The server assumes
 * that gap stays under its 5 s cursor holdback (`CURSOR_HOLDBACK_SECONDS`); this is that, plus room.
 */
export const REPLICA_SETTLE_MS = 8_000;
/** Rows one check repairs. A device further off than this is repaired over several checks. */
export const REPAIRS_PER_CHECK_MAX = 2_000;
/** Rows per repair transaction: small enough to commit quickly, so a local edit never waits long behind it. */
const REPAIR_CHUNK_SIZE = 50;
/** A row repaired this often within the window is not repaired again: something keeps undoing it. */
export const REPAIRS_PER_ROW_MAX = 3;
export const REPAIR_LEDGER_WINDOW_HOURS = 24;

export interface VerifyReplicaOptions {
    /** The wait between the two looks; `REPLICA_SETTLE_MS` unless a test or the e2e harness shortens it. */
    settleMs?: number;
    /** The row's recent repairs, from the stored check state. */
    ledger?: readonly RepairLedgerEntry[];
}

/** What became of the rows a check confirmed as different. */
export interface ReplicaCheckFindings {
    rows: ReplicaDriftRow[];
    repaired: number;
}

export type ReplicaCheckResult =
    /** The fingerprints were equal, at once or once changes in flight had landed. Nothing was wrong. */
    | { outcome: 'verified' }
    /** Rows differed and were repaired; the fingerprints are equal now unless `notCompared` says rows were still moving. */
    | ({
          outcome: 'repaired';
          /** Rows that differed at the last look but were still moving (an unsent edit, a change in flight): not compared, so no match is claimed. */
          notCompared?: number;
      } & ReplicaCheckFindings)
    /** Rows differed and the device still does not match: some could not be repaired, or more differ. */
    | ({ outcome: 'unresolved' } & ReplicaCheckFindings)
    /** Something differs but may be on its way (in flight, or an unsent edit): nothing was touched. */
    | { outcome: 'pending' }
    /** Not checked: the account left the device. */
    | { outcome: 'skipped'; reason: 'accountRemoved' }
    /** Not checked: the account has unsent changes, the oldest queued at `unsentSince` (ISO). */
    | { outcome: 'skipped'; reason: 'unsentChanges'; unsentSince: string };

/** The check ended with the device's fingerprint equal to the server's — every row compared, none left out as still moving. */
export const isReplicaMatch = (result: ReplicaCheckResult) => result.outcome === 'verified' || (result.outcome === 'repaired' && !result.notCompared);

// ─── What the device holds ──────────────────────────────────────────────────

type LocalRow = { _id: string; userId: string; updatedTs?: string };

interface HeldRow {
    entityType: EntityType;
    row: LocalRow;
}

/** The device's rows of one account, by `type:id`. */
type LocalReplica = Map<string, HeldRow>;

async function readRowsOfType(db: IDBPDatabase<MyDB>, userId: string, entityType: EntityType): Promise<HeldRow[]> {
    const rows: LocalRow[] = await db.getAllFromIndex(ENTITY_STORE_BY_TYPE[entityType], 'userId', userId);
    return rows.map((row) => ({ entityType, row }));
}

async function readLocalReplica(db: IDBPDatabase<MyDB>, userId: string, entityTypes: readonly EntityType[]): Promise<LocalReplica> {
    const held = (await Promise.all(entityTypes.map((entityType) => readRowsOfType(db, userId, entityType)))).flat();
    return new Map(held.map((entry) => [entityKey(entry.entityType, entry.row._id), entry]));
}

const versionOf = ({ entityType, row }: HeldRow): ReplicaVersion => ({ entityType, entityId: row._id, version: row.updatedTs ?? '' });

const versionsOf = (replica: LocalReplica) => [...replica.values()].map(versionOf);

async function entityKeysWithQueuedOps(db: IDBPDatabase<MyDB>): Promise<Set<string>> {
    return new Set((await db.getAll('syncOperations')).map((op) => entityKey(op.entityType, op.entityId)));
}

/** When the account's oldest unsent change was queued (ISO), or undefined with nothing unsent. */
async function oldestQueuedAtFor(db: IDBPDatabase<MyDB>, userId: string): Promise<string | undefined> {
    const queuedAt = (await db.getAll('syncOperations')).filter((op) => op.userId === userId).map((op) => op.queuedAt);
    return queuedAt.sort().at(0);
}

/** Two reads of one row are the same row when nothing in them differs — not merely the same `updatedTs`. */
const isSameRow = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);

// ─── Comparing with the server ──────────────────────────────────────────────

const KNOWN_TYPES = Object.keys(ENTITY_STORE_BY_TYPE) as EntityType[];

/** One row that differs: what the device holds (if anything) and the version the server has (if any). */
interface Difference {
    key: string;
    entityType: EntityType;
    entityId: string;
    kind: ReplicaDriftRow['kind'];
    local: LocalRow | undefined;
    serverVersion: string | undefined;
}

function kindOf(localVersion: string | undefined, serverVersion: string | undefined): Difference['kind'] {
    if (serverVersion === undefined) {
        return 'extra';
    }
    if (localVersion === undefined) {
        return 'missing';
    }
    return localVersion > serverVersion ? 'ahead' : 'stale';
}

function differenceOf(key: string, held: HeldRow | undefined, server: ReplicaVersion | undefined): Difference | undefined {
    const entityType = held?.entityType ?? server?.entityType;
    const entityId = held?.row._id ?? server?.entityId;
    const localVersion = held && versionOf(held).version;
    if (!isKnownEntityType(entityType) || entityId === undefined || localVersion === server?.version) {
        return undefined;
    }
    return { key, entityType, entityId, kind: kindOf(localVersion, server?.version), local: held?.row, serverVersion: server?.version };
}

/** The rows of the named buckets that the device and the server disagree on. */
function differencesIn(buckets: readonly number[], replica: LocalReplica, serverVersions: readonly ReplicaVersion[]): Difference[] {
    const wanted = new Set(buckets);
    const server = new Map(serverVersions.map((version) => [entityKey(version.entityType, version.entityId), version]));
    const localKeys = [...replica].filter(([, held]) => wanted.has(bucketOf(held.row._id))).map(([key]) => key);
    return [...new Set([...localKeys, ...server.keys()])].flatMap((key) => differenceOf(key, replica.get(key), server.get(key)) ?? []);
}

function pagesOf<T>(values: readonly T[], size: number): T[][] {
    return Array.from({ length: Math.ceil(values.length / size) }, (_, page) => values.slice(page * size, (page + 1) * size));
}

/** One look at an account: the device's rows, the server's fingerprint, and the rows on which they differ. */
interface Look {
    /** The device's rows of the compared types. */
    replica: LocalReplica;
    /** The entity types compared: those this build knows and the server serves. */
    types: EntityType[];
    differences: Difference[];
    /** The server recorded the device as verified (its digest equalled the one sent). */
    isRecordedByServer: boolean;
}

interface CheckContext {
    db: IDBPDatabase<MyDB>;
    account: ReplicaCheckAccount;
}

async function serverVersionsIn({ account }: CheckContext, types: readonly EntityType[], buckets: readonly number[]): Promise<ReplicaVersion[]> {
    const pages = pagesOf(buckets, REPLICA_BUCKETS_PER_REQUEST);
    return (await Promise.all(pages.map((page) => fetchReplicaVersions(account, { types, buckets: page })))).flat();
}

/** The part of the replica the server can speak for: rows of a type it does not serve are neither compared nor touched. */
function rowsOfTypes(replica: LocalReplica, types: readonly EntityType[]): LocalReplica {
    return new Map([...replica].filter(([, held]) => types.includes(held.entityType)));
}

async function look(context: CheckContext): Promise<Look> {
    const held = await readLocalReplica(context.db, context.account.expectUserId, KNOWN_TYPES);
    const answer = await fetchReplicaDigest(context.account, { types: KNOWN_TYPES, localDigest: (await digestOf(versionsOf(held))).digest });
    const types = KNOWN_TYPES.filter((entityType) => answer.types.includes(entityType));
    if (types.length === 0) {
        // A server that replicates none of what this build holds can prove nothing about it.
        throw new ReplicaCheckUnsupportedError('GET /sync/digest');
    }
    const replica = rowsOfTypes(held, types);
    const buckets = answer.matched ? [] : differingBuckets((await digestOf(versionsOf(replica))).buckets, answer.buckets);
    const differences = buckets.length > 0 ? differencesIn(buckets, replica, await serverVersionsIn(context, types, buckets)) : [];
    return { replica, types, differences: await withRowsOfOtherAccounts(context.db, differences), isRecordedByServer: answer.matched };
}

/**
 * A row the server says is this account's while the device holds it under another one (a move
 * between accounts that only half arrived) reads as missing. Its local copy is still what a repair
 * replaces, so it is looked up by id and carried as the row to guard and keep.
 */
async function withRowsOfOtherAccounts(db: IDBPDatabase<MyDB>, differences: Difference[]): Promise<Difference[]> {
    return Promise.all(
        differences.map(async (difference) => {
            if (difference.kind !== 'missing') {
                return difference;
            }
            const elsewhere: LocalRow | undefined = await db.get(ENTITY_STORE_BY_TYPE[difference.entityType], difference.entityId);
            return elsewhere ? { ...difference, local: elsewhere } : difference;
        }),
    );
}

/**
 * The differences that held still: seen in both looks with the same server version and the same
 * local row. One that appeared, vanished or moved between the looks is a change in flight.
 */
function confirmedDifferences(first: Look, second: Look): Difference[] {
    const before = new Map(first.differences.map((difference) => [difference.key, difference]));
    return second.differences.filter((difference) => {
        const earlier = before.get(difference.key);
        return earlier !== undefined && earlier.serverVersion === difference.serverVersion && isSameRow(earlier.local, difference.local);
    });
}

// ─── Repairing ──────────────────────────────────────────────────────────────

type ServerRow = ReplicaRowsAnswer['rows'][number]['row'];

/** A confirmed difference with what the server holds for it now: the row to store, or proof it is absent. */
interface PlannedRepair {
    difference: Difference;
    /** The server's row; undefined when the server confirmed it has none (the local row is removed). */
    serverRow: ServerRow | undefined;
}

type RepairResult = ReplicaDriftRow['result'];

interface Settled {
    difference: Difference;
    result: RepairResult;
}

async function fetchServerState({ account }: CheckContext, differences: readonly Difference[]): Promise<ReplicaRowsAnswer> {
    const refs = differences.map(({ entityType, entityId }) => ({ entityType, entityId }));
    const answers = await Promise.all(pagesOf(refs, REPLICA_ROWS_PER_REQUEST).map((page) => fetchReplicaRows(account, page)));
    return { rows: answers.flatMap((answer) => answer.rows), absent: answers.flatMap((answer) => answer.absent) };
}

/**
 * Pairs each difference with the server's current state — or settles it as `changedMeanwhile` when
 * that state is no longer the version the difference was confirmed against (it moved again).
 */
function planRepairs(differences: readonly Difference[], server: ReplicaRowsAnswer): { planned: PlannedRepair[]; settled: Settled[] } {
    const rows = new Map(server.rows.map(({ entityType, row }) => [entityKey(entityType, row._id), row]));
    const absent = new Set(server.absent.map(({ entityType, entityId }) => entityKey(entityType, entityId)));
    const isAsConfirmed = (difference: Difference) => {
        const serverRow = rows.get(difference.key);
        return difference.serverVersion === undefined
            ? absent.has(difference.key)
            : serverRow !== undefined && (serverRow.updatedTs ?? '') === difference.serverVersion;
    };
    return {
        planned: differences.filter(isAsConfirmed).map((difference) => ({ difference, serverRow: rows.get(difference.key) })),
        settled: differences.filter((difference) => !isAsConfirmed(difference)).map((difference) => ({ difference, result: 'changedMeanwhile' })),
    };
}

function copyToKeep(userId: string, { difference, serverRow }: PlannedRepair, replacedAt: string): ReplacedRow[] {
    if (difference.local === undefined) {
        return [];
    }
    const reason = difference.kind === 'missing' ? 'stale' : difference.kind;
    const serverVersion = serverRow?.updatedTs;
    return [
        {
            userId,
            entityType: difference.entityType,
            entityId: difference.entityId,
            replacedAt,
            reason,
            row: difference.local,
            ...(typeof serverVersion === 'string' ? { serverVersion } : {}),
        },
    ];
}

const storesOf = (repairs: readonly PlannedRepair[]): EntityStoreName[] => [
    ...new Set(repairs.map(({ difference }) => ENTITY_STORE_BY_TYPE[difference.entityType])),
];

/**
 * Overwrites (or removes) each planned row in ONE transaction with the queue: inside it the queue
 * and the row are read again, and a row with an unsent op, or one that is no longer the row the
 * check looked at, is left alone. An edit committed just before this transaction is therefore safe,
 * and one made during it waits for it and lands on top.
 */
async function repairInOneTransaction(db: IDBPDatabase<MyDB>, userId: string, repairs: readonly PlannedRepair[]): Promise<Settled[]> {
    const tx = db.transaction(['syncOperations', 'accounts', ...storesOf(repairs)], 'readwrite');
    // Nothing but this transaction's own requests is awaited until `tx.done` (an idle one auto-commits).
    const [queued, account] = await Promise.all([tx.objectStore('syncOperations').getAll(), tx.objectStore('accounts').get(userId)]);
    const unsent = new Set(queued.map((op) => entityKey(op.entityType, op.entityId)));
    const settled = await Promise.all(
        repairs.map(async ({ difference, serverRow }): Promise<Settled> => {
            const store = tx.objectStore(ENTITY_STORE_BY_TYPE[difference.entityType]);
            if (unsent.has(difference.key)) {
                return { difference, result: 'unsentOp' };
            }
            // The account left the device, the row is no longer the one the check looked at, or this
            // device deleted it and the server's own delete has not come back yet: not ours to write.
            const isStillAsLookedAt = isSameRow(await store.get(difference.entityId), difference.local);
            if (account === undefined || !isStillAsLookedAt || (serverRow && isAwaitingDeleteEcho(difference.key))) {
                return { difference, result: 'changedMeanwhile' };
            }
            // Wire-data trust boundary, as in the pull path: the server's row is stored as this store's value.
            await (serverRow ? store.put(remapUser(serverRow) as never) : store.delete(difference.entityId));
            return { difference, result: 'repaired' };
        }),
    );
    await tx.done;
    return settled;
}

const settleAll = (repairs: readonly PlannedRepair[], result: RepairResult): Settled[] => repairs.map(({ difference }) => ({ difference, result }));

/** What became of a chunk's copies: the repairs that may go ahead, the key of each one's copy, and those that may not. */
interface KeptCopies {
    ready: readonly PlannedRepair[];
    copyKeys: Map<string, number>;
    settled: Settled[];
}

/**
 * Commits the copy of every row the chunk is about to replace. When they cannot be written, those
 * rows are settled as `backupFailed`; a repair that replaces nothing (a row the device lacks) needs
 * no copy and goes ahead regardless.
 */
async function keepCopiesOf(userId: string, repairs: readonly PlannedRepair[]): Promise<KeptCopies> {
    const replacedAt = dayjs().toISOString();
    const copied = repairs.flatMap((repair) => copyToKeep(userId, repair, replacedAt).map((copy) => ({ repair, copy })));
    if (!hasAtLeastOne(copied)) {
        return { ready: repairs, copyKeys: new Map(), settled: [] };
    }
    try {
        const keys = await keepReplacedRows(copied.map(({ copy }) => copy));
        return { ready: repairs, copyKeys: new Map(copied.flatMap(({ repair }, index) => copyKeyEntry(repair, keys[index]))), settled: [] };
    } catch (err) {
        console.warn('[replica-check] could not keep the copies of rows to repair; they were left as they are', { userId, rowCount: copied.length, err });
        const uncopied = copied.map(({ repair }) => repair);
        return { ready: repairs.filter((repair) => !uncopied.includes(repair)), copyKeys: new Map(), settled: settleAll(uncopied, 'backupFailed') };
    }
}

const copyKeyEntry = ({ difference }: PlannedRepair, key: number | undefined): Array<[string, number]> => (key === undefined ? [] : [[difference.key, key]]);

/** A row left alone for sure: its copy preserves nothing. `failed` is not sure — a copy is kept then. */
const wasLeftAlone = ({ result }: Settled) => result === 'unsentOp' || result === 'changedMeanwhile';

/**
 * Deletes the copies of rows the repair then did not touch — an unsent edit, a row that moved, an
 * account that signed out between the copy and the repair (whose own wipe ran before the copy was
 * written, so nothing else would remove it).
 */
async function dropUnusedCopies(userId: string, copyKeys: ReadonlyMap<string, number>, settled: readonly Settled[]): Promise<void> {
    const unused = settled.filter(wasLeftAlone).flatMap(({ difference }) => copyKeys.get(difference.key) ?? []);
    if (!hasAtLeastOne(unused)) {
        return;
    }
    await dropReplacedRows(unused).catch((err: unknown) => {
        console.warn('[replica-check] could not remove the copies of rows that were not repaired', { userId, rowCount: unused.length, err });
    });
}

/**
 * The repair transaction, under the lock every pull and sign-out takes: another tab's or the
 * Service Worker's pull cannot apply between a repair's read and its write, and an account signing
 * out is wholly before a chunk (which then finds no account) or wholly after it (and wipes it).
 */
function repairUnderApplyLock(db: IDBPDatabase<MyDB>, userId: string, repairs: readonly PlannedRepair[]): Promise<Settled[]> {
    if (repairs.length === 0) {
        return Promise.resolve([]);
    }
    return withCrossContextLock(SYNC_APPLY_LOCK, () => repairInOneTransaction(db, userId, repairs)).catch((err: unknown) => {
        console.warn('[replica-check] a repair transaction failed; its rows were left as they are', { userId, rowCount: repairs.length, err });
        return settleAll(repairs, 'failed');
    });
}

/**
 * Keeps the copies, then repairs. The copies are written BEFORE the lock is taken: they are of the
 * rows as the check looked at them, and the repair replaces a row only while it still is that row,
 * so nothing is gained by holding every pull and sign-out behind a second database.
 */
async function keepThenRepair(db: IDBPDatabase<MyDB>, userId: string, repairs: readonly PlannedRepair[]): Promise<Settled[]> {
    if ((await db.get('accounts', userId)) === undefined) {
        // Signed out during the check: no copy of its rows may be written after the sign-out wiped them.
        return settleAll(repairs, 'changedMeanwhile');
    }
    const kept = await keepCopiesOf(userId, repairs);
    const settled = await repairUnderApplyLock(db, userId, kept.ready);
    await dropUnusedCopies(userId, kept.copyKeys, settled);
    return [...kept.settled, ...settled];
}

/** Chunk by chunk, so no single transaction keeps a local edit waiting for long. */
function repairAll(db: IDBPDatabase<MyDB>, userId: string, repairs: readonly PlannedRepair[]): Promise<Settled[]> {
    return pagesOf(repairs, REPAIR_CHUNK_SIZE).reduce(
        async (settled, chunk) => [...(await settled), ...(await keepThenRepair(db, userId, chunk))],
        Promise.resolve<Settled[]>([]),
    );
}

// ─── Repairs that do not stick ──────────────────────────────────────────────

/** A row's repairs inside the ledger window, oldest first. */
function recentRepairsOf(ledger: readonly RepairLedgerEntry[], difference: Difference, now: string): string[] {
    const windowStart = dayjs(now).subtract(REPAIR_LEDGER_WINDOW_HOURS, 'hour').toISOString();
    const entry = ledger.find((candidate) => candidate.entityType === difference.entityType && candidate.entityId === difference.entityId);
    return (entry?.repairedAt ?? []).filter((repairedAt) => repairedAt > windowStart);
}

const isNotSticking = (ledger: readonly RepairLedgerEntry[], now: string) => (difference: Difference) =>
    recentRepairsOf(ledger, difference, now).length >= REPAIRS_PER_ROW_MAX;

type RepairedRowRef = Pick<RepairLedgerEntry, 'entityType' | 'entityId'>;

/** The ledger after a check: this check's repairs added, everything older than the window dropped. */
export function ledgerAfter(ledger: readonly RepairLedgerEntry[], repaired: readonly RepairedRowRef[], now: string): RepairLedgerEntry[] {
    const windowStart = dayjs(now).subtract(REPAIR_LEDGER_WINDOW_HOURS, 'hour').toISOString();
    const isRepairedNow = (entry: RepairedRowRef) => repaired.some((row) => row.entityType === entry.entityType && row.entityId === entry.entityId);
    const known = ledger.map((entry) => ({
        ...entry,
        repairedAt: [...entry.repairedAt.filter((at) => at > windowStart), ...(isRepairedNow(entry) ? [now] : [])],
    }));
    const fresh = repaired
        .filter((row) => !ledger.some((entry) => entry.entityType === row.entityType && entry.entityId === row.entityId))
        .map(({ entityType, entityId }) => ({ entityType, entityId, repairedAt: [now] }));
    return [...known, ...fresh].filter((entry) => entry.repairedAt.length > 0);
}

// ─── The check ──────────────────────────────────────────────────────────────

function reportRowOf({ difference, result }: Settled): ReplicaDriftRow {
    const localVersion = difference.local?.updatedTs;
    return {
        entityType: difference.entityType,
        entityId: difference.entityId,
        kind: difference.kind,
        ...(localVersion === undefined ? {} : { localVersion }),
        ...(difference.serverVersion === undefined ? {} : { serverVersion: difference.serverVersion }),
        result,
    };
}

/** A row left alone because it is still moving is not drift, and is not reported. */
const isReportable = ({ result }: Settled) => result !== 'unsentOp' && result !== 'changedMeanwhile';

type Findings = Pick<ReplicaCheckReport, 'outcome' | 'rowsNotCompared'> & { rows: ReplicaDriftRow[] };

/** Best effort: the report is the alarm, not the repair. A report that cannot be sent is logged here instead. */
async function report(context: CheckContext, { rows, ...findings }: Findings): Promise<void> {
    const sent = rows.slice(0, REPLICA_REPORT_ROWS_MAX);
    await reportReplicaCheck(context.account, { ...findings, rows: sent, rowsOmitted: rows.length - sent.length }).catch((err: unknown) => {
        const details = { userId: context.account.expectUserId, outcome: findings.outcome, rowCount: rows.length, err };
        console.warn('[replica-check] could not report the check to the server', details);
    });
}

/** A look without differences: verified. The server already recorded it unless the type sets differed. */
async function concludeVerified(context: CheckContext, clean: Look): Promise<ReplicaCheckResult> {
    if (!clean.isRecordedByServer) {
        await report(context, { outcome: 'matched', rows: [] });
    }
    return { outcome: 'verified' };
}

async function repairConfirmed(context: CheckContext, confirmed: readonly Difference[], ledger: readonly RepairLedgerEntry[]): Promise<Settled[]> {
    const now = dayjs().toISOString();
    const stuck = confirmed.filter(isNotSticking(ledger, now));
    const repairable = confirmed.filter((difference) => !stuck.includes(difference)).slice(0, REPAIRS_PER_CHECK_MAX);
    const { planned, settled } = planRepairs(repairable, await fetchServerState(context, repairable));
    const repaired = await repairAll(context.db, context.account.expectUserId, planned);
    return [...stuck.map((difference): Settled => ({ difference, result: 'notSticking' })), ...settled, ...repaired];
}

/** What this check confirmed as drift and then did not leave alone as still moving. */
interface CheckedDrift {
    confirmed: readonly Difference[];
    settled: readonly Settled[];
}

/**
 * The differences of the look after the repairs that are still this check's drift: a row it
 * confirmed, differing from the same server version as then, with nothing unsent. Anything else
 * that differs by now — an edit typed meanwhile, another device's write — is a change in flight.
 */
async function driftLeft(context: CheckContext, { confirmed, settled }: CheckedDrift, after: Look): Promise<Difference[]> {
    // Read AFTER the look: an op queued while the look was on the network is seen here.
    const unsent = await entityKeysWithQueuedOps(context.db);
    const leftAsMoving = new Set(settled.filter((row) => !isReportable(row)).map(({ difference }) => difference.key));
    const versionConfirmed = new Map(confirmed.map((difference) => [difference.key, difference.serverVersion]));
    return after.differences.filter(
        ({ key, serverVersion }) => versionConfirmed.has(key) && versionConfirmed.get(key) === serverVersion && !unsent.has(key) && !leftAsMoving.has(key),
    );
}

async function concludeAfterRepairs(context: CheckContext, drift: CheckedDrift): Promise<ReplicaCheckResult> {
    const rows = drift.settled.filter(isReportable).map(reportRowOf);
    if (rows.length === 0) {
        return { outcome: 'pending' };
    }
    const repaired = rows.filter((row) => row.result === 'repaired').length;
    // One more look, never a second round of repairs: a check that keeps finding work must end.
    const after = await look(context);
    if ((await driftLeft(context, drift, after)).length > 0) {
        await report(context, { outcome: 'unresolved', rows });
        return { outcome: 'unresolved', rows, repaired };
    }
    // Healed of what it found — but rows still moving were not compared, and nobody may call them verified.
    const notCompared = after.differences.length > 0 ? { notCompared: after.differences.length } : {};
    await report(context, { outcome: 'healed', rows, ...(after.differences.length > 0 ? { rowsNotCompared: after.differences.length } : {}) });
    return { outcome: 'repaired', rows, repaired, ...notCompared };
}

async function checkAccount(context: CheckContext, options: VerifyReplicaOptions): Promise<ReplicaCheckResult> {
    const first = await look(context);
    if (first.differences.length === 0) {
        return concludeVerified(context, first);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, options.settleMs ?? REPLICA_SETTLE_MS));
    await pullFromServer(context.db, context.account.expectUserId);
    const second = await look(context);
    if (second.differences.length === 0) {
        return concludeVerified(context, second);
    }
    const unsent = await entityKeysWithQueuedOps(context.db);
    const confirmed = confirmedDifferences(first, second).filter((difference) => !unsent.has(difference.key));
    if (confirmed.length === 0) {
        return { outcome: 'pending' };
    }
    return concludeAfterRepairs(context, { confirmed, settled: await repairConfirmed(context, confirmed, options.ledger ?? []) });
}

/**
 * Checks one account's rows against the server and repairs what differs. Throws what the requests
 * throw: `ReplicaCheckUnsupportedError` from a server without the routes, the sync errors for a
 * dead session or an account not signed in here, or a network failure — nothing is changed then.
 */
export async function verifyReplica(db: IDBPDatabase<MyDB>, userId: string, options: VerifyReplicaOptions = {}): Promise<ReplicaCheckResult> {
    if ((await db.get('accounts', userId)) === undefined) {
        return { outcome: 'skipped', reason: 'accountRemoved' };
    }
    const unsentSince = await oldestQueuedAtFor(db, userId);
    if (unsentSince !== undefined) {
        return { outcome: 'skipped', reason: 'unsentChanges', unsentSince };
    }
    return checkAccount({ db, account: { deviceId: await getOrCreateDeviceId(db), expectUserId: userId } }, options);
}
