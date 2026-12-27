import dayjs from 'dayjs';
import type { AnyBulkWriteOperation, ClientSession, Collection, Db, Document } from 'mongodb';
import claudeAsksDAO from '../dataAccess/claudeAsksDAO.js';
import deletedUsersDAO from '../dataAccess/deletedUsersDAO.js';
import entityTombstonesDAO from '../dataAccess/entityTombstonesDAO.js';
import itemBriefsDAO from '../dataAccess/itemBriefsDAO.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import operationsDAO from '../dataAccess/operationsDAO.js';
import peopleDAO from '../dataAccess/peopleDAO.js';
import reviewInboxesDAO from '../dataAccess/reviewInboxesDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import userSyncStateDAO from '../dataAccess/userSyncStateDAO.js';
import workContextsDAO from '../dataAccess/workContextsDAO.js';
import {
    type DeletedUserTombstone,
    type EntityTombstoneInterface,
    type EntityType,
    entityTombstoneId,
    type OperationInterface,
    type UserSyncStateInterface,
} from '../types/entities.js';
import {
    type CommittedChange,
    type CommittedMove,
    type EntityChange,
    groupedBy,
    numberEntityCommit,
    numberOwnerMove,
    type OwnerMove,
    planEntityCommit,
    planOwnerMove,
    type RowWrite,
    rowKey,
    type SyncedRow,
    type TombstonesByRow,
    type TombstoneWrite,
} from './commitPlan.js';
import { KeyedMutex } from './keyedMutex.js';
import { isDuplicateKeyError } from './mongoErrors.js';
import { allocateOpIdentity } from './opIdentity.js';
import { CURSOR_HOLDBACK_SECONDS } from './pullHoldback.js';
import {
    DEFAULT_NOW_MS,
    runInTransaction,
    type TransactionAttempt,
    type TransactionHost,
    TransactionOutcomeUnknownError,
    type TransactionPolicy,
} from './transactionRetry.js';
import { hasAtLeastOne } from './typeUtils.js';

/**
 * THE door for writes to synced rows (docs/plans/sync-convergence.md §4.1, §4.5).
 *
 * One Mongo transaction reads the rows, runs the caller's pure `change` on each, and commits —
 * together or not at all — the rows, the account's counter (`head`), the tombstones of rows that
 * went, and one op per change. The door, not the caller, assigns:
 *
 *  - `rev`: the next numbers of the account's counter, one per change, in the order given;
 *  - `updatedTs`: strictly past the stored one, by the rule of `lib/monotonicStamp.ts`;
 *  - the tombstone and the op.
 *
 * What that buys: a change is always applied to the row as it is — if another writer commits
 * first, Mongo refuses this transaction and the change runs again on the newer row, so a stale
 * overwrite cannot be written down; a crash cannot leave a row without its op; and a reader that
 * sees `head = N` sees every change up to N, because nothing of a commit is visible before all of
 * it is.
 *
 * What the caller must keep to:
 *  - `change` is pure and may run several times. No I/O in it, no closure state it advances.
 *  - Google calls, notifications and webhooks happen AFTER the commit, from the returned ops.
 *  - The rows a change returns are trusted: validate what came from outside before calling.
 *
 * Time. The ops carry a timestamp taken inside the transaction and become visible only at the
 * commit, while a pull skips for good what appears behind its cursor (`lib/pullHoldback.ts`). So
 * every operation of a run is bounded by what the run has left (`lib/transactionRetry.ts`): a run
 * that stalls is dropped and run again with new timestamps, and the account's queue is given back.
 * What cannot be bounded is a commit command the server applies after the door stopped waiting for
 * it; that one is reported (`[commit] … later than the pull holdback`, `… result … unknown`) with
 * the ids of its ops. The rows of such a commit still reach every device through the replica
 * check, which compares rows, not ops; what a device does not get is the op itself.
 *
 * Deleted accounts. A commit that adds a row to an account, or that creates its counter, reads
 * `deletedUsers` in its transaction and is refused (`AccountDeletedError`) once the deletion is
 * recorded; a commit that was already running then is stopped by `closeAccountToCommits`.
 *
 * Until every writer has moved here (Phase 2 step 4), writers that have not still change rows
 * without raising `rev`. That is safe only because nothing reads `rev` before Phase 3: see
 * `RevisionedRow` in `types/entities.ts`.
 */

/** Who makes the change. */
export interface CommitOrigin {
    /** As the op log records it: a device id, `api:<tokenId>`, or `server`. */
    deviceId: string;
    /**
     * The writer's clock, when it has one that is not "now" (a calendar sync stamps with the
     * moment the run started). A row older than it is stamped with it; a row at or past it goes
     * one millisecond on. Defaults to the time of the commit.
     */
    clock?: string;
}

/** A row as the door addresses it in any of the seven collections. */
interface StoredRow extends Document {
    _id: string;
    user: string;
}

/** The collections one commit touches. `entityCommitStoreIn` builds it; nothing else should. */
export interface EntityCommitStore {
    client: TransactionHost<ClientSession>;
    /** The database of the collections below; the one read that spans two of them runs on it. */
    db: Db;
    rows: Record<EntityType, Collection<StoredRow>>;
    heads: Collection<UserSyncStateInterface>;
    tombstones: Collection<EntityTombstoneInterface>;
    deletedAccounts: Collection<DeletedUserTombstone>;
    operations: Collection<OperationInterface>;
}

const SYNCED_DAOS: Record<EntityType, { COLLECTION_NAME: string }> = {
    item: itemsDAO,
    routine: routinesDAO,
    person: peopleDAO,
    workContext: workContextsDAO,
    reviewInbox: reviewInboxesDAO,
    itemBrief: itemBriefsDAO,
    claudeAsk: claudeAsksDAO,
};

const ENTITY_TYPES = Object.keys(SYNCED_DAOS) as EntityType[];

/**
 * The door's collections in `db`. `collectionPrefix` puts all of them under other names — the
 * speed test (`scripts/commitSpeedTest.ts`) runs the real door against throwaway collections that
 * way, without a second copy of its logic.
 */
export function entityCommitStoreIn(db: Db, collectionPrefix = ''): EntityCommitStore {
    const collection = <T extends Document>(name: string) => db.collection<T>(`${collectionPrefix}${name}`);
    return {
        client: db.client,
        db,
        // Cast: Object.fromEntries cannot type the keys it was given.
        rows: Object.fromEntries(ENTITY_TYPES.map((entityType) => [entityType, collection<StoredRow>(SYNCED_DAOS[entityType].COLLECTION_NAME)])) as Record<
            EntityType,
            Collection<StoredRow>
        >,
        heads: collection(userSyncStateDAO.COLLECTION_NAME),
        tombstones: collection(entityTombstonesDAO.COLLECTION_NAME),
        deletedAccounts: collection(deletedUsersDAO.COLLECTION_NAME),
        operations: collection(operationsDAO.COLLECTION_NAME),
    };
}

/**
 * The most changes one commit takes. A transaction holds its snapshot and its write locks until
 * it ends, so a writer with thousands of rows (a first calendar sync) commits them in batches of
 * a few hundred rather than in one transaction that every other writer of the account waits for.
 */
export const MAX_CHANGES_PER_COMMIT = 1000;

/**
 * A row of the commit claims a unique key that a different row holds: an id that belongs to
 * another account, or a second live item for one Google event. Nothing was committed. Whether the
 * rest of the batch goes ahead without that change is the caller's decision.
 */
export class EntityKeyConflictError extends Error {
    override name = 'EntityKeyConflictError';
    readonly entityType: EntityType;
    /** The row whose write was refused, when the server named it. */
    readonly entityId: string | undefined;

    constructor(entityType: EntityType, entityId: string | undefined, cause: unknown) {
        super(`[commit] ${entityType} ${entityId ?? '(unnamed)'} claims a unique key another row holds`, { cause });
        this.entityType = entityType;
        this.entityId = entityId;
    }
}

/** The account's deletion is recorded (`deletedUsers`). Nothing was committed, and nothing ever will be for it. */
export class AccountDeletedError extends Error {
    override name = 'AccountDeletedError';
    readonly userId: string;

    constructor(userId: string) {
        super('[commit] the account has been deleted');
        this.userId = userId;
    }
}

export interface CommitResult {
    /** The account's counter after the commit; null when nothing was committed. */
    head: number | null;
    /** One per change, in the order given. */
    changes: CommittedChange[];
    /** The ops recorded, in log order — what the caller fans out once this returns. */
    ops: OperationInterface[];
    /** How many times the transaction ran; more than one means another writer got in first. */
    attempts: number;
}

export interface OwnerMoveResult {
    /** The counter BOTH accounts hold after the move; null when nothing moved. */
    head: number | null;
    /** One per move, in the order given. */
    moves: CommittedMove[];
    /** Per moved row its delete op (source account) and its create op (target account), in log order. */
    ops: OperationInterface[];
    attempts: number;
}

export interface EntityCommitter {
    commitEntityChanges(userId: string, origin: CommitOrigin, changes: readonly EntityChange[]): Promise<CommitResult>;
    commitOwnerMove(fromUserId: string, toUserId: string, origin: CommitOrigin, moves: readonly OwnerMove[]): Promise<OwnerMoveResult>;
}

interface EntityRef {
    entityType: EntityType;
    entityId: string;
}

/** One run of a transaction: where it writes, the session every one of its operations must carry, and the time the run has left. */
interface OpenTransaction {
    store: EntityCommitStore;
    session: ClientSession;
    remainingMs: () => number;
}

/** The options of one operation of the run: in its transaction, and cut off by the driver when the run is out of time. */
const inRun = ({ session, remainingMs }: OpenTransaction) => ({ session, timeoutMS: remainingMs() });

/** Runs `step` for each element, one after the other: operations of one transaction may not overlap. */
function inSequence<T, R>(elements: readonly T[], step: (element: T) => Promise<R>): Promise<R[]> {
    return elements.reduce<Promise<R[]>>(async (done, element) => [...(await done), await step(element)], Promise.resolve([]));
}

/** The rows `userId` holds among `refs`, by `rowKey` — one read per collection, whatever the number of rows. */
async function readRows(transaction: OpenTransaction, userId: string, refs: readonly EntityRef[]): Promise<Map<string, SyncedRow>> {
    const idsByType = groupedBy(refs, ({ entityType }) => entityType);
    const perType = await inSequence([...idsByType], async ([entityType, ofType]) => {
        const ids = [...new Set(ofType.map(({ entityId }) => entityId))];
        // One batch, and a limit so the server closes the cursor with it: the default first batch
        // is 101 documents, and every further one (or an open cursor's last, empty one) is a round trip.
        const options = { ...inRun(transaction), batchSize: ids.length, limit: ids.length };
        const rows = await transaction.store.rows[entityType].find({ _id: { $in: ids }, user: userId }, options).toArray();
        // Cast: a row read from the collection of `entityType` is that type's row.
        return rows.map((row) => [rowKey(entityType, row._id), row as unknown as SyncedRow] as const);
    });
    return new Map(perType.flat());
}

/** What the one extra read of a commit that adds rows returns. */
interface AccountGuard {
    deletedAccounts: Pick<DeletedUserTombstone, '_id'>[];
    tombstones: EntityTombstoneInterface[];
}

/**
 * Whether any of `userIds` is a deleted account (then: `AccountDeletedError`), and the tombstones
 * under `tombstoneIds` — both in ONE round trip: a `$lookup` per collection from a single made-up
 * document, since `$unionWith` is refused inside a transaction.
 */
async function readAccountGuard(transaction: OpenTransaction, userIds: readonly string[], tombstoneIds: readonly string[]): Promise<TombstonesByRow> {
    const { db, deletedAccounts, tombstones } = transaction.store;
    const lookup = (from: string, ids: readonly string[], as: keyof AccountGuard) => ({
        $lookup: { from, pipeline: [{ $match: { _id: { $in: [...ids] } } }], as },
    });
    const pipeline = [
        { $documents: [{}] },
        lookup(deletedAccounts.collectionName, userIds, 'deletedAccounts'),
        lookup(tombstones.collectionName, tombstoneIds, 'tombstones'),
    ];
    const [guard] = await db.aggregate<AccountGuard>(pipeline, inRun(transaction)).toArray();
    const [deleted] = guard?.deletedAccounts ?? [];
    if (deleted) {
        throw new AccountDeletedError(deleted._id);
    }
    return new Map((guard?.tombstones ?? []).map((tombstone) => [rowKey(tombstone.entityType, tombstone.entityId), tombstone]));
}

/**
 * The tombstones of the rows the account does not hold, read only when there is such a row — a
 * commit that changes or removes rows it found pays nothing for this.
 *
 * That is enough for the deletion check too. Rows a commit found were not yet removed by the
 * deletion; when its sweep removes them the commit's write to them conflicts, the commit runs
 * again, finds them missing, and comes through here.
 */
async function tombstonesOfMissingRows(transaction: OpenTransaction, userId: string, missing: readonly EntityRef[]): Promise<TombstonesByRow> {
    if (missing.length === 0) {
        return new Map();
    }
    const tombstoneIds = missing.map(({ entityType, entityId }) => entityTombstoneId(userId, entityType, entityId));
    return readAccountGuard(transaction, [userId], tombstoneIds);
}

/** The account's counter after a commit took its revisions, and whether this commit is the one that created it. */
interface RaisedHead {
    head: number;
    wasCreated: boolean;
}

/**
 * Takes the next `count` revisions of the account and returns the new head. This write is what
 * serializes an account's commits: a second transaction touching the same counter is refused by
 * Mongo until the first has ended, and then runs again on what the first committed.
 *
 * A counter two commits create at once is no special case: under snapshot isolation the loser's
 * insert is a write conflict like any other (not a duplicate key), and it runs again.
 */
async function raiseHead(transaction: OpenTransaction, userId: string, count: number): Promise<RaisedHead> {
    const { value: state, lastErrorObject } = await transaction.store.heads.findOneAndUpdate(
        { _id: userId },
        { $inc: { head: count }, $setOnInsert: { user: userId } },
        { ...inRun(transaction), upsert: true, returnDocument: 'after', includeResultMetadata: true },
    );
    if (!state) {
        throw new Error('[commit] the account counter upsert returned no row');
    }
    const { updatedExisting }: { updatedExisting?: unknown } = lastErrorObject ?? {};
    return { head: state.head, wasCreated: updatedExisting === false };
}

/** Sets the counter of every listed account to `head` — an owner move ends both accounts on one number. */
async function setHeads(transaction: OpenTransaction, userIds: readonly string[], head: number): Promise<void> {
    const writes = userIds.map((userId) => ({
        updateOne: { filter: { _id: userId }, update: { $set: { head }, $setOnInsert: { user: userId } }, upsert: true },
    }));
    await transaction.store.heads.bulkWrite(writes, inRun(transaction));
}

async function highestHead(transaction: OpenTransaction, userIds: readonly string[]): Promise<number> {
    const states = await transaction.store.heads.find({ _id: { $in: [...userIds] } }, inRun(transaction)).toArray();
    return Math.max(0, ...states.map(({ head }) => head));
}

function bulkOperationOf(write: RowWrite, ownerId: string): AnyBulkWriteOperation<StoredRow> {
    switch (write.kind) {
        case 'insert':
            // Cast: a planned row always carries its `_id` and `user`.
            return { insertOne: { document: write.row as unknown as StoredRow } };
        case 'replace':
            return { replaceOne: { filter: { _id: write.row._id ?? '', user: ownerId }, replacement: write.row as unknown as StoredRow } };
        case 'delete':
            return { deleteOne: { filter: { _id: write.entityId, user: ownerId } } };
        case 'transfer':
            return { replaceOne: { filter: { _id: write.row._id ?? '', user: write.fromUserId }, replacement: write.row as unknown as StoredRow } };
    }
}

const entityIdOf = (write: RowWrite) => (write.kind === 'delete' ? write.entityId : write.row._id);

/** The index, within one bulk write, of the first write the server refused. */
function refusedWriteIndex(err: unknown): number | undefined {
    const writeErrors: unknown = err instanceof Error && 'writeErrors' in err ? err.writeErrors : undefined;
    const [first]: unknown[] = Array.isArray(writeErrors) ? writeErrors : [];
    const index: unknown = first !== null && typeof first === 'object' && 'index' in first ? first.index : undefined;
    return typeof index === 'number' ? index : undefined;
}

/**
 * Deletes, then replacements, then inserts. The driver sends one command per run of the same kind,
 * so sorting keeps a batch at three round trips however its changes are mixed; and a row that
 * gives up a unique key (an occurrence's Google instance id) does so before the row that takes it
 * arrives. Within a kind the caller's order is kept.
 */
const WRITE_ORDER: Record<RowWrite['kind'], number> = { delete: 0, replace: 1, transfer: 1, insert: 2 };

const inWriteOrder = (writes: readonly RowWrite[]) => [...writes].sort((a, b) => WRITE_ORDER[a.kind] - WRITE_ORDER[b.kind]);

/** The writes of a commit to one collection, and the account whose rows they replace or remove. */
interface CollectionWrites {
    entityType: EntityType;
    writes: readonly RowWrite[];
    ownerId: string;
}

/** All writes of the commit to one collection, in one round trip per kind of write. */
async function writeRowsOfType(transaction: OpenTransaction, { entityType, writes, ownerId }: CollectionWrites) {
    const ordered = inWriteOrder(writes);
    try {
        // Ordered: the first refused write ends the bulk write with that error. Unordered, the
        // driver goes on to the next command, which the already-aborted transaction answers with
        // a transient error — and the commit would be retried instead of reporting the conflict.
        const result = await transaction.store.rows[entityType].bulkWrite(
            ordered.map((write) => bulkOperationOf(write, ownerId)),
            { ...inRun(transaction), ordered: true },
        );
        assertEveryRowWasThere(entityType, ordered, result);
    } catch (err) {
        if (!isDuplicateKeyError(err)) {
            throw err;
        }
        const refused = ordered[refusedWriteIndex(err) ?? -1];
        throw new EntityKeyConflictError(entityType, refused && entityIdOf(refused), err);
    }
}

/**
 * Every replace and delete targets a row this transaction read under that owner, so each must
 * find it. One that does not means the door's own bookkeeping is wrong; committing would lose a
 * row silently.
 */
function assertEveryRowWasThere(entityType: EntityType, writes: readonly RowWrite[], result: { matchedCount: number; deletedCount: number }): void {
    const expected = {
        replaced: writes.filter(({ kind }) => kind === 'replace' || kind === 'transfer').length,
        deleted: writes.filter(({ kind }) => kind === 'delete').length,
    };
    if (result.matchedCount !== expected.replaced || result.deletedCount !== expected.deleted) {
        throw new Error(`[commit] ${entityType}: a row read inside the transaction was not there to write`);
    }
}

function tombstoneOperationOf(write: TombstoneWrite): AnyBulkWriteOperation<EntityTombstoneInterface> {
    return write.kind === 'put'
        ? { replaceOne: { filter: { _id: write.tombstone._id }, replacement: write.tombstone, upsert: true } }
        : { deleteOne: { filter: { _id: write._id } } };
}

/** Removals before puts, for the same reason as `inWriteOrder`: one command per kind. */
const tombstonesInWriteOrder = (writes: readonly TombstoneWrite[]) => [...writes].sort((a, b) => Number(a.kind === 'put') - Number(b.kind === 'put'));

interface WritesOfCommit {
    rowWrites: readonly RowWrite[];
    tombstoneWrites: readonly TombstoneWrite[];
    ops: readonly OperationInterface[];
}

/** Rows, tombstones, then ops — the ops last, so their timestamps are as close to the commit as they can be. */
async function writeCommit(transaction: OpenTransaction, commit: WritesOfCommit, ownerId: string): Promise<void> {
    const { store } = transaction;
    const writesByType = groupedBy(commit.rowWrites, ({ entityType }) => entityType);
    await inSequence([...writesByType], ([entityType, writes]) => writeRowsOfType(transaction, { entityType, writes, ownerId }));
    if (commit.tombstoneWrites.length > 0) {
        await store.tombstones.bulkWrite(tombstonesInWriteOrder(commit.tombstoneWrites).map(tombstoneOperationOf), { ...inRun(transaction), ordered: true });
    }
    await store.operations.insertMany([...commit.ops], { ...inRun(transaction), ordered: true });
}

const now = () => dayjs().toISOString();

/** Op identities are allocated here, after every read and decision, so an op's `ts` trails its commit by the writes alone. */
const opIdentities = (count: number) => Array.from({ length: count }, allocateOpIdentity);

interface EntityCommitInput {
    userId: string;
    origin: CommitOrigin;
    changes: readonly EntityChange[];
}

async function commitChangesIn(transaction: OpenTransaction, { userId, origin, changes }: EntityCommitInput) {
    const stored = await readRows(transaction, userId, changes);
    const missing = changes.filter(({ entityType, entityId }) => !stored.has(rowKey(entityType, entityId)));
    const tombstones = await tombstonesOfMissingRows(transaction, userId, missing);
    const plan = planEntityCommit({ userId, clock: origin.clock ?? now(), stored, tombstones, changes });
    const numbering = { userId, deviceId: origin.deviceId, stored, tombstones, deletedTs: now() };
    if (plan.revCount === 0) {
        return numberEntityCommit(plan, { ...numbering, firstRev: 0, identities: [] });
    }
    const { head, wasCreated } = await raiseHead(transaction, userId, plan.revCount);
    // A counter that is not there is either an account's first commit or an account closed by its
    // deletion (`closeAccountToCommits`), whose rows are still there until the sweep. The commit
    // that brings the counter back asks which — unless it has asked already, for a missing row.
    if (wasCreated && missing.length === 0) {
        await readAccountGuard(transaction, [userId], []);
    }
    const commit = numberEntityCommit(plan, { ...numbering, firstRev: head - plan.revCount + 1, identities: opIdentities(plan.revCount) });
    await writeCommit(transaction, commit, userId);
    return commit;
}

interface OwnerMoveInput {
    fromUserId: string;
    toUserId: string;
    origin: CommitOrigin;
    moves: readonly OwnerMove[];
}

/**
 * Both accounts in one transaction. The moved rows take the numbers after the HIGHER of the two
 * counters, and both counters end on the last of them — so a row's `rev` never goes down when it
 * changes account, and each account's next commit is numbered past the move.
 */
async function commitMoveIn(transaction: OpenTransaction, { fromUserId, toUserId, origin, moves }: OwnerMoveInput) {
    const stored = await readRows(transaction, fromUserId, moves);
    const plan = planOwnerMove({ fromUserId, toUserId, clock: origin.clock ?? now(), stored, moves });
    const numbering = { fromUserId, toUserId, deviceId: origin.deviceId, deletedTs: now() };
    if (plan.revCount === 0) {
        return numberOwnerMove(plan, { ...numbering, firstRev: 0, identities: [] });
    }
    // Every move adds a row to the target, so every move asks whether that account still exists.
    await readAccountGuard(transaction, [fromUserId, toUserId], []);
    const firstRev = (await highestHead(transaction, [fromUserId, toUserId])) + 1;
    await setHeads(transaction, [fromUserId, toUserId], firstRev + plan.revCount - 1);
    const commit = numberOwnerMove(plan, { ...numbering, firstRev, identities: opIdentities(plan.revCount * 2) });
    await writeCommit(transaction, commit, fromUserId);
    return commit;
}

/** One call of the door. */
interface DoorCall {
    store: EntityCommitStore;
    policy: Partial<TransactionPolicy>;
    /** The accounts written to, for the report of a commit that went wrong. */
    userIds: readonly string[];
}

/** The latest run of a call: what a report needs once the transaction is over. */
interface LatestRun {
    attempts: number;
    startedMs: number;
    opIds: string[];
}

const PULL_HOLDBACK_MS = CURSOR_HOLDBACK_SECONDS * 1000;

/**
 * A commit whose ops became visible after a pull may have read past their timestamps: a device
 * that pulled in between has skipped them. Not prevented here — the limits in
 * `lib/transactionRetry.ts` do that — but never silent.
 */
function reportLateCommit({ userIds }: DoorCall, { opIds }: LatestRun, elapsedMs: number): void {
    if (elapsedMs > PULL_HOLDBACK_MS && hasAtLeastOne(opIds)) {
        console.error('[commit] ops committed later than the pull holdback; a device that pulled meanwhile has skipped them', { userIds, opIds, elapsedMs });
    }
}

function reportUnknownOutcome({ userIds }: DoorCall, { opIds }: LatestRun, err: unknown): void {
    if (err instanceof TransactionOutcomeUnknownError) {
        console.error('[commit] the result of a commit is unknown; its ops may yet appear, later than the pull holdback', { userIds, opIds });
    }
}

/** Runs `body` in a transaction and reports how many runs it took. */
async function committed<T extends { ops: readonly OperationInterface[] }>(
    call: DoorCall,
    body: (transaction: OpenTransaction) => Promise<T>,
): Promise<T & { attempts: number }> {
    const nowMs = call.policy.nowMs ?? DEFAULT_NOW_MS;
    // Written by each run: the loop hands back only the value of the run that committed, and a report needs the last one whatever its end.
    const latest: LatestRun = { attempts: 0, startedMs: 0, opIds: [] };
    const runOf = async (session: ClientSession, attempt: TransactionAttempt) => {
        Object.assign(latest, { attempts: attempt.number, startedMs: nowMs(), opIds: [] });
        const commit = await body({ store: call.store, session, remainingMs: attempt.remainingMs });
        latest.opIds = commit.ops.map(({ _id }) => _id);
        return commit;
    };
    try {
        const result = await runInTransaction(call.store.client, runOf, call.policy);
        reportLateCommit(call, latest, nowMs() - latest.startedMs);
        return { ...result, attempts: latest.attempts };
    } catch (err) {
        reportUnknownOutcome(call, latest, err);
        throw err;
    }
}

/**
 * Stops the commits of an account that were already running when its deletion was recorded. Call
 * it AFTER the `deletedUsers` row is written and BEFORE the last sweep of the account's rows.
 *
 * It is a plain write to the account's counter, which is then removed. A commit that has raised
 * the counter and not yet committed makes the write wait for it — so the sweep that follows finds
 * its rows; a commit that raises the counter afterwards conflicts with what happened to it here
 * (also with a counter that was created and removed since its snapshot), runs again, and is
 * refused by the `deletedUsers` row it now sees.
 *
 * `timeoutMS` bounds each of the two writes (`MongoOperationTimeoutError`): the wait is for a
 * commit that is normally over in milliseconds, and a deletion must not hang on one that is not.
 */
interface CloseOptions {
    timeoutMS?: number;
    store?: EntityCommitStore;
}

export async function closeAccountToCommits(userId: string, { timeoutMS, store = liveStore() }: CloseOptions = {}): Promise<void> {
    const bounded = timeoutMS === undefined ? {} : { timeoutMS };
    await store.heads.updateOne({ _id: userId }, { $inc: { head: 1 }, $setOnInsert: { user: userId } }, { ...bounded, upsert: true });
    await store.heads.deleteOne({ _id: userId }, bounded);
}

function assertWithinCommitSize(count: number): void {
    if (count > MAX_CHANGES_PER_COMMIT) {
        throw new Error(`[commit] ${count} changes in one commit; a commit takes at most ${MAX_CHANGES_PER_COMMIT} — commit in batches`);
    }
}

/** Both accounts' queues, always taken in the same order, so two moves in opposite directions cannot wait for each other. */
function withBothLocks<T>(queue: KeyedMutex, userIds: readonly [string, string], task: () => Promise<T>): Promise<T> {
    const [first, second] = [...userIds].sort();
    return queue.withLock(first ?? '', () => queue.withLock(second ?? '', task));
}

/**
 * A door over `storeOf()`. One server instance has one; the two exported functions below are its.
 *
 * Commits of one account are queued inside the committer. Mongo would serialize them anyway, but
 * by refusing all but one and having the rest start over; with one Cloud Run instance nearly
 * every conflict would be the server against itself, so they wait their turn in memory instead.
 * Conflicts with another instance (a deploy overlap), or with a writer that has not moved to the
 * door, still end in a retry.
 */
export function createEntityCommitter(storeOf: () => EntityCommitStore, policy: Partial<TransactionPolicy> = {}): EntityCommitter {
    const queue = new KeyedMutex();
    return {
        async commitEntityChanges(userId, origin, changes) {
            assertWithinCommitSize(changes.length);
            const store = storeOf();
            const {
                head,
                changes: outcomes,
                ops,
                attempts,
            } = await queue.withLock(userId, () =>
                committed({ store, policy, userIds: [userId] }, (transaction) => commitChangesIn(transaction, { userId, origin, changes })),
            );
            return { head, changes: outcomes, ops, attempts };
        },
        async commitOwnerMove(fromUserId, toUserId, origin, moves) {
            assertWithinCommitSize(moves.length);
            if (fromUserId === toUserId) {
                throw new Error('[commit] an owner move needs two different accounts');
            }
            const store = storeOf();
            const {
                head,
                moves: outcomes,
                ops,
                attempts,
            } = await withBothLocks(queue, [fromUserId, toUserId], () =>
                committed({ store, policy, userIds: [fromUserId, toUserId] }, (transaction) =>
                    commitMoveIn(transaction, { fromUserId, toUserId, origin, moves }),
                ),
            );
            return { head, moves: outcomes, ops, attempts };
        },
    };
}

/** The live collections. Read at call time: the DAOs are initialised by the loader, after this module is evaluated. */
function liveStore(): EntityCommitStore {
    return entityCommitStoreIn(userSyncStateDAO.dbClient.db(userSyncStateDAO.databaseName));
}

const liveCommitter = createEntityCommitter(liveStore);

/**
 * Commits changes to rows of ONE account: all of them, or none.
 *
 * ```ts
 * await commitEntityChanges(userId, { deviceId: 'server' }, [
 *     { entityType: 'item', entityId, change: (current) => (current ? { ...current, status: 'done' } : 'unchanged') },
 * ]);
 * ```
 *
 * A change that returns `'unchanged'`, or a row equal to the stored one, commits nothing: no
 * revision, no stamp, no op. Several changes to one row are applied in the order given, each to
 * the row its predecessor left.
 *
 * Throws what a `change` throws (nothing is committed, and it is not run again),
 * `EntityKeyConflictError`, `AccountDeletedError`, `TransactionRetriesExhaustedError` when other
 * writers kept getting in first or every run ran out of time, and `TransactionOutcomeUnknownError`
 * when the commit was sent and its answer was lost.
 */
export const commitEntityChanges: EntityCommitter['commitEntityChanges'] = (userId, origin, changes) =>
    liveCommitter.commitEntityChanges(userId, origin, changes);

/**
 * Hands rows of `fromUserId` to `toUserId`, in one transaction over both accounts. Each moved row
 * is replaced by what its `change` returns, under the new owner; the source account keeps a
 * tombstone and gets a delete op, the target a create op. A row the source does not hold is
 * reported `not-owned` and its `change` is not called.
 */
export const commitOwnerMove: EntityCommitter['commitOwnerMove'] = (fromUserId, toUserId, origin, moves) =>
    liveCommitter.commitOwnerMove(fromUserId, toUserId, origin, moves);
