import dayjs from 'dayjs';
import { type IDBPDatabase, type IDBPTransaction, unwrap } from 'idb';
import { ENTITY_STORE_BY_TYPE, type EntityStoreName } from '../lib/entityStores';
import { notifySyncQueueChanged } from '../lib/syncFreshness';
import type {
    EntityType,
    GCalOpMeta,
    MyDB,
    StoredClaudeAsk,
    StoredEntity,
    StoredItem,
    StoredItemBrief,
    StoredPerson,
    StoredReviewInbox,
    StoredRoutine,
    StoredRsvpOpPayload,
    StoredWorkContext,
    SyncOperation,
} from '../types/MyDB';
import { getIntendedActiveAccount } from './accountHelpers';
import { dispatchOpFlush } from './dispatchOpFlush';
import { wasPushAttempted } from './pushAttempts';
import { withRetryAfterConnectionLoss } from './selfHealingDB';
import { confirmDelete, entityKey, isAwaitingDeleteEcho, rememberQueuedDelete } from './unconfirmedDeletes';

/**
 * The one way a local edit reaches IndexedDB: the row(s) and the op(s) that carry them to the
 * server are written in a single transaction, so a tab that dies mid-edit leaves either both or
 * neither. A row changed without its op is an edit the server never hears of — and one the
 * replica check would later "repair" away; an op without its row pushes a change the user cannot
 * see. `tests/localWriteDoor.test.ts` fails when any other module writes a synced store or the
 * queue.
 *
 * IndexedDB commits a transaction as soon as a task ends with no request pending, so nothing but
 * its own requests is awaited between opening it and `tx.done`: the account is resolved before,
 * the flush is dispatched after.
 */

interface StoredRowByType {
    item: StoredItem;
    routine: StoredRoutine;
    person: StoredPerson;
    workContext: StoredWorkContext;
    reviewInbox: StoredReviewInbox;
    itemBrief: StoredItemBrief;
    claudeAsk: StoredClaudeAsk;
}

interface RowSaved {
    opType: 'create' | 'update';
    entityType: EntityType;
    row: StoredEntity;
    /** Google instruction captured with the edit; rides the op through the offline queue. */
    gcalMeta?: GCalOpMeta;
}

interface RowRemoved {
    opType: 'delete';
    entityType: EntityType;
    entityId: string;
    /** The row's owner. Absent only when the caller could not read the row: the active account is used. */
    userId?: string;
}

interface RsvpRecorded {
    opType: 'rsvp';
    entityType: 'item';
    /** The item with the response applied optimistically; the op itself carries no snapshot. */
    row: StoredItem;
    rsvp: StoredRsvpOpPayload;
}

/** One local edit: what the row becomes, and with it the op the server is sent. */
export type LocalChange = RowSaved | RowRemoved | RsvpRecorded;

export const rowCreated = <T extends EntityType>(entityType: T, row: StoredRowByType[T]): LocalChange => ({ opType: 'create', entityType, row });

export const rowUpdated = <T extends EntityType>(entityType: T, row: StoredRowByType[T], gcalMeta?: GCalOpMeta): LocalChange => ({
    opType: 'update',
    entityType,
    row,
    ...(gcalMeta ? { gcalMeta } : {}),
});

export const rowRemoved = (entityType: EntityType, entityId: string, userId?: string): LocalChange => ({
    opType: 'delete',
    entityType,
    entityId,
    ...(userId ? { userId } : {}),
});

export const rsvpRecorded = (row: StoredItem, rsvp: StoredRsvpOpPayload): LocalChange => ({ opType: 'rsvp', entityType: 'item', row, rsvp });

/** A queue row before IndexedDB gives it an id. */
export type UnqueuedOp = Omit<SyncOperation, 'id'>;

/** What an op asks of the queue, before its place and time in it are decided. */
export type OpToQueue = Omit<UnqueuedOp, 'queuedAt'>;

type RowWrite = { store: EntityStoreName; put: StoredEntity } | { store: EntityStoreName; deleteId: string };

interface LocalWrite {
    op: OpToQueue;
    /** Absent only for the test-only op-without-row entry. */
    row?: RowWrite;
}

/** Writes every change, rows and ops, in one transaction; then announces the queue and starts a flush. */
export async function commitLocalChanges(db: IDBPDatabase<MyDB>, changes: readonly LocalChange[]): Promise<void> {
    const writes = await Promise.all(changes.map((change) => asLocalWrite(db, change)));
    await commit(db, writes);
}

export function commitLocalChange(db: IDBPDatabase<MyDB>, change: LocalChange): Promise<void> {
    return commitLocalChanges(db, [change]);
}

async function asLocalWrite(db: IDBPDatabase<MyDB>, change: LocalChange): Promise<LocalWrite> {
    const store = ENTITY_STORE_BY_TYPE[change.entityType];
    if (change.opType === 'delete') {
        const userId = await resolveQueueUserId(db, change.userId);
        return {
            op: { userId, opType: 'delete', entityType: change.entityType, entityId: change.entityId, snapshot: null },
            row: { store, deleteId: change.entityId },
        };
    }
    const { row } = change;
    const identity = { userId: row.userId, entityType: change.entityType, entityId: row._id };
    if (change.opType === 'rsvp') {
        return { op: { ...identity, opType: 'rsvp', snapshot: null, rsvp: change.rsvp }, row: { store, put: row } };
    }
    return { op: { ...identity, opType: change.opType, snapshot: row, ...(change.gcalMeta ? { gcalMeta: change.gcalMeta } : {}) }, row: { store, put: row } };
}

/**
 * The account an op is queued under when its caller named none: the active one. Throws when there
 * is none either — an ownerless op would be silently dropped by the per-account flush.
 */
async function resolveQueueUserId(db: IDBPDatabase<MyDB>, explicitUserId: string | undefined): Promise<string> {
    if (explicitUserId) {
        return explicitUserId;
    }
    // Not the bare pointer: mid-pass it names the account being synced, not the one the user is on.
    const active = await getIntendedActiveAccount(db);
    if (!active) {
        throw new Error('local write: no active account and no explicit userId provided');
    }
    return active.id;
}

// ── The queue rules ──────────────────────────────────────────────────────────

/** What a batch of ops does to the queue. `adds` are in queue order. */
export interface QueuePlan {
    deleteIds: number[];
    adds: PlannedAdd[];
    /** Entities whose delete was queued: pulled ops for them are held back until the delete echoes. */
    heldBackDeletes: string[];
}

interface PlannedAdd {
    op: UnqueuedOp;
    /** False for a create that only absorbed an update: its entity was announced and flushed when the create was queued. */
    isNewToQueue: boolean;
}

/** The queue as the plan sees it while it is built: stored rows, minus planned removals, plus planned additions. */
interface QueueView {
    stored: SyncOperation[];
    plan: QueuePlan;
}

const isSameEntityStream = (op: OpToQueue) => (queued: UnqueuedOp) =>
    // RSVP ops are their own stream: they never collapse with each other (the organizer is told of
    // every response) nor with the entity's create/update/delete ops. Keyed on the (type, id) PAIR:
    // a sidecar entity (itemBrief) borrows its parent item's id.
    queued.entityType === op.entityType && queued.entityId === op.entityId && queued.opType !== 'rsvp';

/**
 * Decides, without touching IndexedDB, what queueing `ops` (in order) does to a queue holding
 * `stored`. The rules:
 *
 * - An update folds into a pending create of its entity — also one a push has carried: the server
 *   applies a create as a last-write-wins upsert, whereas a lone update for a row it does not hold
 *   yet is quarantined. The create keeps its `queuedAt`.
 * - A delete removes the unsent ops of its entity. If the create itself was unsent, the entity
 *   never reached the server and nothing is queued. A create a push has carried (acknowledged or
 *   not — a timed-out request may have committed) stays queued ahead of the delete, which must go
 *   out and hold the entity back until its echo.
 * - Everything else is appended.
 */
export function planQueueWrites(stored: SyncOperation[], ops: readonly OpToQueue[], stamp: WriteStamp): QueuePlan {
    const empty: QueueView = { stored, plan: { deleteIds: [], adds: [], heldBackDeletes: [] } };
    return ops.reduce((view, op) => withOpQueued(view, op, stamp), empty).plan;
}

/** What every queue row of one local write carries. */
export interface WriteStamp {
    queuedAt: string;
    /** Random, one per `commitLocalChanges` call: how a write that is run again recognises its own rows. */
    writeId: string;
}

/**
 * Whether a write that is being run a second time (the connection was lost under the first) did
 * commit: a queue row carries its id. The transaction is atomic, so one row is proof of the whole
 * write — rows and ops — and the second run must then write nothing: a row put again could go
 * over a newer one another tab wrote meanwhile.
 */
export function hasLandedBefore(stored: SyncOperation[], writeId: string): boolean {
    return stored.some((queued) => queued.writeIds?.includes(writeId));
}

type OpIdentity = Pick<OpToQueue, 'entityType' | 'entityId' | 'opType'>;

/** What a second run reads besides its own write id: the queue, and which of the rows it would remove are gone. */
interface FoundOnRetry {
    stored: SyncOperation[];
    /** `entityKey`s of the rows this write removes that are not in their store. */
    missingRows: string[];
}

/**
 * The deletes of a write run a second time that the first run already carried out without leaving
 * a queue row to find: a delete that annihilated a never-sent create removes row and create and
 * queues nothing. Such a delete shows as a row that is gone with no create of its entity queued
 * — neither stored nor earlier in this write. Run again it would queue a delete for an entity the
 * server never had, and hold that entity back from pulls for an echo that never comes.
 */
export function deletesAlreadyDone<T extends OpIdentity>(ops: readonly T[], { stored, missingRows }: FoundOnRetry): T[] {
    const isCreateOf = (deletion: OpIdentity) => (op: OpIdentity) =>
        op.opType === 'create' && op.entityType === deletion.entityType && op.entityId === deletion.entityId;
    return ops.filter(
        (op, index) =>
            op.opType === 'delete' && missingRows.includes(entityKey(op.entityType, op.entityId)) && ![...stored, ...ops.slice(0, index)].some(isCreateOf(op)),
    );
}

/**
 * Everything of a write run a second time that its first run already carried out unseen: the
 * deletes of `deletesAlreadyDone`, and the same write's EARLIER ops for those entities. The first
 * run folded such an update into the create its delete then annihilated; run again on its own, the
 * update would put the removed row back and queue an op for an entity the server never had.
 */
export function opsAlreadyDone<T extends OpIdentity>(ops: readonly T[], found: FoundOnRetry): T[] {
    const doneDeletes = deletesAlreadyDone(ops, found);
    const isDoneWith = (deletion: T) => (op: T, index: number) =>
        op === deletion ||
        (index < ops.indexOf(deletion) && op.opType !== 'rsvp' && entityKey(op.entityType, op.entityId) === entityKey(deletion.entityType, deletion.entityId));
    return ops.filter((op, index) => doneDeletes.some((deletion) => isDoneWith(deletion)(op, index)));
}

function withOpQueued(view: QueueView, op: OpToQueue, stamp: WriteStamp): QueueView {
    const inStream = isSameEntityStream(op);
    const storedOfEntity = view.stored.filter(inStream);
    const plannedOfEntity = view.plan.adds.filter((add) => inStream(add.op));
    const hasPendingCreate = storedOfEntity.some((queued) => queued.opType === 'create') || plannedOfEntity.some((add) => add.op.opType === 'create');
    if (op.opType === 'update' && hasPendingCreate) {
        return withUpdateFoldedIntoCreate(view, op, stamp.writeId);
    }
    if (op.opType === 'delete') {
        return withDeleteQueued(view, op, stamp);
    }
    return withAdd(view, { op: unsent(op, stamp), isNewToQueue: true });
}

/** A row no push has carried yet — said outright, so it is told apart from a row of a build that did not record it. */
const unsent = (op: OpToQueue, { queuedAt, writeId }: WriteStamp): UnqueuedOp => ({ ...op, queuedAt, pushAttempted: false, writeIds: [writeId] });

const withAdd = (view: QueueView, add: PlannedAdd): QueueView => ({ ...view, plan: { ...view.plan, adds: [...view.plan.adds, add] } });

function withUpdateFoldedIntoCreate(view: QueueView, update: OpToQueue, writeId: string): QueueView {
    const inStream = isSameEntityStream(update);
    const plannedCreate = view.plan.adds.find((add) => inStream(add.op) && add.op.opType === 'create');
    if (plannedCreate) {
        const merged: PlannedAdd = { ...plannedCreate, op: mergedCreate(plannedCreate.op, update, writeId) };
        return { ...view, plan: { ...view.plan, adds: view.plan.adds.map((add) => (add === plannedCreate ? merged : add)) } };
    }
    // At most one pending create per entity; extra creates would be queue corruption and are left alone.
    const storedCreate = view.stored.find((queued) => inStream(queued) && queued.opType === 'create' && queued.id !== undefined);
    if (storedCreate?.id === undefined) {
        return view;
    }
    const removed = withStoredRemoved(view, [storedCreate]);
    return withAdd(removed, { op: mergedCreate(storedCreate, update, writeId), isNewToQueue: false });
}

/**
 * The pending create carrying the update's state. It stays as sent or unsent as the create it
 * replaces, and carries the ids of every write folded into it: the create's own write and this one
 * must each find it again. A Google instruction on the update is forwarded so nothing is silently dropped.
 */
function mergedCreate(create: UnqueuedOp, update: OpToQueue, writeId: string): UnqueuedOp {
    return {
        userId: update.userId,
        opType: 'create',
        entityType: update.entityType,
        entityId: update.entityId,
        queuedAt: create.queuedAt,
        snapshot: update.snapshot,
        pushAttempted: wasPushAttempted(create),
        writeIds: [...new Set([...(create.writeIds ?? []), writeId])],
        ...(update.gcalMeta ? { gcalMeta: update.gcalMeta } : {}),
    };
}

function withStoredRemoved(view: QueueView, removed: SyncOperation[]): QueueView {
    const removedIds = removed.flatMap((queued) => (queued.id === undefined ? [] : [queued.id]));
    return {
        stored: view.stored.filter((queued) => !removed.includes(queued)),
        plan: { ...view.plan, deleteIds: [...view.plan.deleteIds, ...removedIds] },
    };
}

function withDeleteQueued(view: QueueView, deletion: OpToQueue, stamp: WriteStamp): QueueView {
    const inStream = isSameEntityStream(deletion);
    const unsentStored = view.stored.filter((queued) => inStream(queued) && !wasPushAttempted(queued));
    const plannedOfEntity = view.plan.adds.filter((add) => inStream(add.op));
    // A planned create that replaced one a push has carried stays, like the stored one it stands for.
    const unsentPlanned = plannedOfEntity.filter((add) => !wasPushAttempted(add.op));
    const neverReachedServer = [...unsentStored, ...unsentPlanned.map((add) => add.op)].some((queued) => queued.opType === 'create');
    const cleared = withStoredRemoved({ ...view, plan: { ...view.plan, adds: view.plan.adds.filter((add) => !unsentPlanned.includes(add)) } }, unsentStored);
    if (neverReachedServer) {
        return cleared;
    }
    const held = {
        ...cleared,
        plan: { ...cleared.plan, heldBackDeletes: [...cleared.plan.heldBackDeletes, entityKey(deletion.entityType, deletion.entityId)] },
    };
    return withAdd(held, { op: unsent(deletion, stamp), isNewToQueue: true });
}

// ── The transaction ──────────────────────────────────────────────────────────

type LocalWriteTransaction = IDBPTransaction<MyDB, ('syncOperations' | EntityStoreName)[], 'readwrite'>;

async function commit(db: IDBPDatabase<MyDB>, writes: LocalWrite[]): Promise<void> {
    if (!writes.length) {
        return;
    }
    // One stamp for the write, also when it is run again: the id is how the second run finds the first one's rows.
    const stamp: WriteStamp = { queuedAt: dayjs().toISOString(), writeId: crypto.randomUUID() };
    // Safari drops IndexedDB connections it suspended; the first write after that must not be lost.
    const committed = await withRetryAfterConnectionLoss(db, (isRetry) => commitOnce(db, { writes, stamp, isRetry }));
    announce(db, committed);
}

/** One local write as one attempt sees it. */
interface CommitAttempt {
    writes: LocalWrite[];
    stamp: WriteStamp;
    /** The first attempt lost its connection; its commit may or may not have landed. */
    isRetry: boolean;
}

async function commitOnce(db: IDBPDatabase<MyDB>, attempt: CommitAttempt): Promise<CommittedWrite> {
    const stores = [...new Set(attempt.writes.flatMap(({ row }) => (row ? [row.store] : [])))];
    const tx: LocalWriteTransaction = db.transaction(['syncOperations', ...stores], 'readwrite');
    return writeAll(tx, attempt).catch(async (err: unknown) => {
        await rollBack(tx);
        throw err;
    });
}

/** What a committed write put in the queue for the first time: the accounts to announce and flush for. */
interface CommittedWrite {
    queuedUserIds: string[];
}

/** What the transaction was asked to do, decided inside the read's callback. */
interface IssuedWrite extends CommittedWrite {
    /** Entities this attempt marked as held back; unmarked again if the transaction fails. */
    newlyHeld: string[];
    requests: Promise<unknown>;
}

/** Reads the queue, plans, and issues every request of the plan and of the rows; resolves once the transaction committed. */
async function writeAll(tx: LocalWriteTransaction, attempt: CommitAttempt): Promise<CommittedWrite> {
    const { newlyHeld, requests, queuedUserIds } = await withQueueRead(tx, rowsToLookFor(attempt), (found) => issueAttempt(tx, attempt, found));
    try {
        await Promise.all([requests, tx.done]);
        return { queuedUserIds };
    } catch (err) {
        newlyHeld.forEach(confirmDelete);
        throw err;
    }
}

function issueAttempt(tx: LocalWriteTransaction, { writes, stamp, isRetry }: CommitAttempt, found: FoundOnRetry): IssuedWrite {
    if (isRetry && hasLandedBefore(found.stored, stamp.writeId)) {
        return landedWrite(writes, found.stored, stamp.writeId);
    }
    const alreadyDone = isRetry
        ? opsAlreadyDone(
              writes.map(({ op }) => op),
              found,
          )
        : [];
    return issueFreshWrite(tx, { writes: writes.filter(({ op }) => !alreadyDone.includes(op)), stamp }, found.stored);
}

/**
 * The first run committed, and nothing is written again. Its deletes are held back once more —
 * the failed first run let go of them — and its accounts announced, which it never got to do.
 */
function landedWrite(writes: LocalWrite[], stored: SyncOperation[], writeId: string): IssuedWrite {
    const queuedDeletes = stored.filter((queued) => queued.opType === 'delete' && queued.writeIds?.includes(writeId));
    queuedDeletes.map((queued) => entityKey(queued.entityType, queued.entityId)).forEach(rememberQueuedDelete);
    return { newlyHeld: [], requests: Promise.resolve(), queuedUserIds: [...new Set(writes.map(({ op }) => op.userId))] };
}

function issueFreshWrite(tx: LocalWriteTransaction, { writes, stamp }: Pick<CommitAttempt, 'writes' | 'stamp'>, stored: SyncOperation[]): IssuedWrite {
    const plan = planQueueWrites(
        stored,
        writes.map(({ op }) => op),
        stamp,
    );
    // Marked before the delete op exists: a pull applying right now reads the queue only once,
    // and a stale op later in its batch must already find the entity held back.
    const newlyHeld = plan.heldBackDeletes.filter((key) => !isAwaitingDeleteEcho(key));
    plan.heldBackDeletes.forEach(rememberQueuedDelete);
    try {
        return { newlyHeld, requests: issueWrites(tx, plan, writes), queuedUserIds: newlyQueuedUserIds(plan) };
    } catch (err) {
        newlyHeld.forEach(confirmDelete);
        throw err;
    }
}

/**
 * A create that only absorbed an update, or a delete that annihilated an unsent create, queues
 * nothing new: the entity's badge already says unsynced, or the entity is gone.
 */
function newlyQueuedUserIds(plan: QueuePlan): string[] {
    return [...new Set(plan.adds.filter((add) => add.isNewToQueue).map((add) => add.op.userId))];
}

/** A row the transaction checks for before it writes. */
interface RowToLookFor {
    store: EntityStoreName;
    entityType: EntityType;
    entityId: string;
}

/** Only a second run needs to know which of the rows it removes are gone already (`opsAlreadyDone`). */
function rowsToLookFor({ writes, isRetry }: CommitAttempt): RowToLookFor[] {
    if (!isRetry) {
        return [];
    }
    return writes.flatMap(({ op, row }) => (row && 'deleteId' in row ? [{ store: row.store, entityType: op.entityType, entityId: op.entityId }] : []));
}

/**
 * Hands what the transaction read to `then` INSIDE the last read's success callback, so the writes
 * it issues are placed while the transaction is certainly still active. Awaiting the reads instead
 * would resume in a microtask — fine in a browser, but one more thing the atomicity would rest on.
 * The reads are issued together and answered in order, so the last one answering means all have.
 */
function withQueueRead<T>(tx: LocalWriteTransaction, rows: RowToLookFor[], then: (found: FoundOnRetry) => T): Promise<T> {
    const queueRead = unwrap(tx.objectStore('syncOperations')).getAll();
    const rowReads = rows.map((row) => ({ row, read: unwrap(tx.objectStore(row.store)).getKey(row.entityId) }));
    const lastRead = rowReads.at(-1)?.read ?? queueRead;
    return new Promise<T>((resolve, reject) => {
        lastRead.onsuccess = () => {
            try {
                const missingRows = rowReads.filter(({ read }) => read.result === undefined).map(({ row }) => entityKey(row.entityType, row.entityId));
                resolve(then({ stored: queueRead.result, missingRows }));
            } catch (err) {
                reject(err);
            }
        };
        [queueRead, ...rowReads.map(({ read }) => read)].forEach((read) => {
            read.onerror = () => reject(read.error);
        });
    });
}

/** Every request of the write, gathered at once: each promise needs its rejection handled the moment the transaction aborts. */
function issueWrites(tx: LocalWriteTransaction, plan: QueuePlan, writes: LocalWrite[]): Promise<unknown> {
    const queue = tx.objectStore('syncOperations');
    const removals = plan.deleteIds.map((id) => issued(() => queue.delete(id)));
    const additions = plan.adds.map(({ op }) => issued(() => queue.add(op)));
    const rows = writes.flatMap(({ row }) => (row ? [issued(() => writeRow(tx, row))] : []));
    return Promise.all([...removals, ...additions, ...rows]);
}

/**
 * A request that throws while it is issued (a row without its key, a full disk) becomes a rejected
 * promise instead: thrown mid-list, it would leave the requests already issued without a handler
 * for the abort that follows.
 */
function issued<T>(issue: () => Promise<T>): Promise<T> {
    try {
        return issue();
    } catch (err) {
        return Promise.reject(err);
    }
}

function writeRow(tx: LocalWriteTransaction, row: RowWrite): Promise<unknown> {
    const store = tx.objectStore(row.store);
    return 'put' in row ? store.put(row.put) : store.delete(row.deleteId);
}

/**
 * Aborts a transaction and waits for it to end, never throwing: `abort()` itself throws on a
 * transaction that already finished, and `done` rejects with the abort — neither may replace the
 * error the caller is about to report.
 */
async function rollBack(tx: LocalWriteTransaction): Promise<void> {
    try {
        tx.abort();
    } catch {
        // Already finished or aborted: nothing left to roll back.
    }
    await tx.done.catch(() => undefined);
}

/** After the commit: tell the UI, and start pushing. */
function announce(db: IDBPDatabase<MyDB>, { queuedUserIds }: CommittedWrite): void {
    if (!queuedUserIds.length) {
        return;
    }
    notifySyncQueueChanged();
    // Fire-and-forget: Safari and Firefox have no Background Sync, so without this the ops would sit
    // in IDB until the next mount or online event. Per account: an op of another account than the
    // active session must be pushed under its own session (see dispatchOpFlush).
    for (const userId of queuedUserIds) {
        void dispatchOpFlush(db, userId).catch((e) => console.warn('Failed to flush sync queue after adding op', e));
    }
    registerBackgroundSync();
}

// Background Sync API isn't in the standard TS DOM lib — cast through unknown.
// Chrome/Edge only; Safari/Firefox fall back to the immediate flush above.
function registerBackgroundSync(): void {
    if (!('serviceWorker' in navigator) || !('sync' in ServiceWorkerRegistration.prototype)) {
        return;
    }
    navigator.serviceWorker.ready
        .then((reg) => (reg as unknown as { sync: { register(tag: string): Promise<void> } }).sync.register('gtd-sync-queue'))
        .catch((e) => console.error('Failed to register background sync', e));
}

/** A bare op for the test entry below: `userId` optional (the active account). */
export type SyncOpParams = Omit<OpToQueue, 'userId'> & { userId?: string };

/**
 * Test-only: queues an op WITHOUT writing a row — the state the helper exists to make impossible,
 * which tests of the queue rules, the flush and the pull still need to set up. Never call it from
 * application code; `tests/localWriteDoor.test.ts` fails if anything outside the tests names it.
 */
export async function __queueOpWithoutRowForTests(db: IDBPDatabase<MyDB>, op: SyncOpParams): Promise<void> {
    const userId = await resolveQueueUserId(db, op.userId);
    await commit(db, [{ op: { ...op, userId } }]);
}
