import dayjs from 'dayjs';
import type { IDBPDatabase, IDBPTransaction } from 'idb';
import type { OpCursor, PullPayload, ServerOp } from '#api/syncClient';
import {
    BootstrapRequiredError,
    fetchBootstrap,
    fetchSyncOps,
    PUSH_BATCH_MAX,
    PUSH_TIMEOUT_MS,
    pushSyncOps,
    SessionUserMismatchError,
    SyncAuthError,
} from '#api/syncClient';
import type { ServerItemBriefSnapshot } from '../api/briefApi';
import type { ServerClaudeAskSnapshot } from '../api/claudeRoutineApi';
import type { RestampedRow } from '../api/restampedRows';
import { describeDevice } from '../lib/deviceLabel';
import { ENTITY_STORE_BY_TYPE, type EntityStoreName } from '../lib/entityStores';
import { forgetNetworkVerificationFor, markVerifiedWithNetwork, notifySyncQueueChanged } from '../lib/syncFreshness';
import type {
    MyDB,
    StoredClaudeAsk,
    StoredItem,
    StoredItemBrief,
    StoredPerson,
    StoredReviewInbox,
    StoredRoutine,
    StoredWorkContext,
    SyncOperation,
} from '../types/MyDB';
import { getActiveAccount, getIntendedActiveAccount, isAccountOnDevice } from './accountHelpers';
import { mergeServerOwnedCalendarFields } from './calendarLinkMerge';
import { hasWebLocks, SYNC_APPLY_LOCK, SYNC_FLUSH_LOCK, withCrossContextLock } from './crossContextLock';
import { getOrCreateDeviceId, getSyncCursor, setSyncCursor } from './deviceId';
import { announcePullCompleted } from './pullCompleted';
import { markPushAttempted, queuedOpIds } from './pushAttempts';
import { mergeServerOwnedRank } from './rankMerge';
import { confirmDelete, entityKey, isAwaitingDeleteEcho, rememberPushedDeletes } from './unconfirmedDeletes';

export function remapUser<T extends Record<string, unknown>>(doc: T & { user: string }) {
    const { user, ...rest } = doc;
    return { ...rest, userId: user } as Omit<T, 'user'> & { userId: string };
}

// Per-filter in-context guard so concurrent callers (a local write's fire-and-forget flush, mount effect,
// online handler, service worker message) collapse into a single in-flight pass per scope.
// Without this, two simultaneous flushes read the same queued ops and POST them twice,
// causing the server to send duplicate push notifications for the same change.
// Keyed by `userIdFilter` (like `pullStates`): a flush for user A that is WAITING on the
// cross-context lock must not be handed to the orchestrator's pass for user B — B's ops would
// go unflushed that pass, and A's push would later leave under B's pivoted cookie.
const flushInFlight = new Map<string, Promise<void>>();
const UNFILTERED_FLUSH_KEY = '*';

/** Wait for every in-flight sync flush to settle. Returns immediately if none is running. */
export function waitForPendingFlush(): Promise<void> {
    return Promise.allSettled(flushInFlight.values()).then(() => undefined);
}

export interface FlushOptions {
    /**
     * When set, only ops with `op.userId === userIdFilter` are flushed in this pass. Used by the
     * multi-account orchestrator to flush each user's queue under that user's active session,
     * keeping cross-account auth boundaries strict. Omitting flushes everything (back-compat).
     */
    userIdFilter?: string;
}

export function flushSyncQueue(db: IDBPDatabase<MyDB>, options: FlushOptions = {}): Promise<void> {
    const key = options.userIdFilter ?? UNFILTERED_FLUSH_KEY;
    const existing = flushInFlight.get(key);
    if (existing) return existing;
    const pass = doFlush(db, options).finally(() => flushInFlight.delete(key));
    flushInFlight.set(key, pass);
    return pass;
}

// Cross-context flush lock: the main thread and Service Worker each have their own
// module-level flushInFlight guard, so they can race and POST the same ops twice.
// Preferred: the `gtd-sync-flush` Web Lock — a second context WAITS for the holder and then drains
// whatever the holder left, so a fire-and-forget dispatch can never be silently dropped. The IDB
// `deviceMeta.flushingTs` marker below is the fallback for browsers without Web Locks; it has to
// SKIP when held (no way to wait on it) and self-heals after a TTL.
const FLUSH_LOCK_TTL_MS = 30_000;

/**
 * Bound on waiting for the Web Lock. A holder's single request is capped by `PUSH_TIMEOUT_MS`, so a
 * wait that outlasts it by a margin means the holder is wedged somewhere other than the network (or
 * is draining a very long queue); give up and leave the ops queued for the next trigger (mount,
 * online, SSE, navigation) instead of hanging the caller. Note a flush awaited inside the session
 * gate can outlive the gate's 10s timeout — see `client/CLAUDE.md` § Offline Sync Queue.
 */
export const DEFAULT_FLUSH_LOCK_WAIT_MS = PUSH_TIMEOUT_MS + 15_000;
let flushLockWaitMs = DEFAULT_FLUSH_LOCK_WAIT_MS;

/** Test-only: shorten the Web Lock wait so the give-up path can be exercised without real time passing; restore with `DEFAULT_FLUSH_LOCK_WAIT_MS`. */
export function setFlushLockWaitMs(ms: number): void {
    flushLockWaitMs = ms;
}

type AcquireLockResult = 'acquired' | 'noDeviceState' | 'heldByOther';

// Uses a single readwrite transaction so the check-then-set is atomic — IDB serializes
// overlapping readwrite transactions on the same store, preventing TOCTOU races.
async function acquireFlushLock(db: IDBPDatabase<MyDB>): Promise<AcquireLockResult> {
    const tx = db.transaction('deviceMeta', 'readwrite');
    const store = tx.objectStore('deviceMeta');
    const state = await store.get('local');
    if (!state) {
        // No device meta yet — can't write a lock. No deviceId means pushSyncOps
        // would fail anyway, so skipping is safe.
        return 'noDeviceState';
    }
    if (state.flushingTs) {
        const elapsed = dayjs().diff(dayjs(state.flushingTs));
        if (elapsed < FLUSH_LOCK_TTL_MS) {
            return 'heldByOther';
        }
    }
    await store.put({ ...state, flushingTs: dayjs().toISOString() });
    await tx.done;
    return 'acquired';
}

async function releaseFlushLock(db: IDBPDatabase<MyDB>): Promise<void> {
    const tx = db.transaction('deviceMeta', 'readwrite');
    const store = tx.objectStore('deviceMeta');
    const state = await store.get('local');
    if (state) {
        await store.put({ ...state, flushingTs: null });
    }
    await tx.done;
}

function doFlush(db: IDBPDatabase<MyDB>, options: FlushOptions): Promise<void> {
    return hasWebLocks() ? flushUnderWebLock(db, options) : flushUnderIdbMarker(db, options);
}

/**
 * Queues behind any other context's flush, then drains. The wait is bounded (see `flushLockWaitMs`);
 * on give-up the ops stay queued — same outcome as the old skip, but only after a real attempt to
 * wait the holder out.
 */
async function flushUnderWebLock(db: IDBPDatabase<MyDB>, options: FlushOptions): Promise<void> {
    const lockWait = AbortSignal.timeout(flushLockWaitMs);
    try {
        await withCrossContextLock(SYNC_FLUSH_LOCK, () => pushQueuedOpsUntilEmpty(db, options), { signal: lockWait });
    } catch (err) {
        // Identity, not name: only the wait signal's own reason means "never granted". A DOMException
        // thrown by the task itself (an aborted IDB transaction, an aborted fetch) must propagate.
        if (err !== lockWait.reason) {
            throw err;
        }
        const leftBehind = (await readQueuedOpsForFlush(db, options)).length;
        console.warn(`[sync-flush] gave up waiting ${flushLockWaitMs}ms for the flush lock — ${leftBehind} ops stay queued for the next trigger`);
    }
}

async function flushUnderIdbMarker(db: IDBPDatabase<MyDB>, options: FlushOptions): Promise<void> {
    const lockResult = await acquireFlushLock(db);
    if (lockResult === 'heldByOther') {
        console.log('[sync-flush] skipping — another context holds the flush lock');
        return;
    }
    if (lockResult === 'noDeviceState') {
        return;
    }
    try {
        await pushQueuedOpsUntilEmpty(db, options);
    } finally {
        await releaseFlushLock(db).catch((e) => console.warn('[sync-flush] failed to release flush lock', e));
    }
}

/** Caller holds the flush lock. Mirrors the IDB path's "no device meta → nothing to push" short-circuit. */
async function pushQueuedOpsUntilEmpty(db: IDBPDatabase<MyDB>, options: FlushOptions): Promise<void> {
    if (!(await db.get('deviceMeta', 'local'))) {
        return;
    }
    // Loop until empty: a fire-and-forget flush from a local write may have started before
    // a subsequent mutation added more ops. Without the loop, those late-arriving ops
    // stay in IDB because the in-flight flush already read its batch before they existed.
    while (true) {
        const ops = await readNextPushBatch(db, options);
        if (!ops.length) {
            return;
        }
        await pushBatch(db, ops, options);
    }
}

async function pushBatch(db: IDBPDatabase<MyDB>, batch: SyncOperation[], options: FlushOptions): Promise<void> {
    // Before the request: from here on a local write in ANY context must treat these rows as sent.
    // The batch pushed is the rows as the mark found them, not as they were read a moment ago.
    const ops = await markPushAttempted(db, batch);
    if (!ops.length) {
        return;
    }
    console.log(
        `[sync-flush] pushing ${ops.length} ops to server (filter=${options.userIdFilter ?? 'all'})`,
        ops.map((op) => `${op.opType}:${op.entityType}:${op.entityId}`),
    );
    const deviceId = await getOrCreateDeviceId(db);
    const restamped = await pushSyncOps(deviceId, ops);
    // Before dequeuing: from here until its echo is pulled, the delete is held only in memory.
    rememberPushedDeletes(ops);
    console.log(`[sync-flush] push succeeded, removed ${ops.length} ops from queue`);
    await settleAcknowledgedPush(db, { sent: ops, restamped });
}

/** A batch the server accepted, and the rows it says it stored under another `updatedTs` than the one sent. */
interface AcknowledgedPush {
    sent: SyncOperation[];
    restamped: RestampedRow[];
}

type PushSettlement = IDBPTransaction<MyDB, ('syncOperations' | EntityStoreName)[], 'readwrite'>;

/**
 * Batch succeeded — in ONE transaction, remove the sent ops and adopt the `updatedTs` the server
 * stored for each row it restamped. One transaction so a context dying mid-way can neither leave
 * half the ops to be re-pushed nor drop the ops while keeping a timestamp the server never stored:
 * once the ops are gone no later push would name those rows again. If the request failed, the ops
 * stay for retry.
 *
 * When the adoption cannot be written at all (storage full), the ops are removed without it. The
 * server has them; keeping them would push the same batch again on every flush, jamming the queue
 * behind it and re-sending a snapshot that only gets staler. The rows keep their future timestamp
 * until they are edited again — the lesser harm.
 */
async function settleAcknowledgedPush(db: IDBPDatabase<MyDB>, acknowledged: AcknowledgedPush): Promise<void> {
    await removeSentOpsAndAdopt(db, acknowledged).catch(async (err: unknown) => {
        // An IndexedDB error names the failure, never row content.
        console.warn('[sync-flush] stored timestamps not adopted; acknowledged ops removed without them', {
            opCount: acknowledged.sent.length,
            restampedCount: acknowledged.restamped.length,
            err,
        });
        await removeSentOps(db, acknowledged.sent);
    });
    notifySyncQueueChanged();
}

/** Both or neither: rejects with the write's own error after rolling the transaction back. */
async function removeSentOpsAndAdopt(db: IDBPDatabase<MyDB>, { sent, restamped }: AcknowledgedPush): Promise<void> {
    const adoptable = restampedRowsPushedIn(sent, restamped);
    const stores = [...new Set(adoptable.map(({ row }) => ENTITY_STORE_BY_TYPE[row.entityType]))];
    const tx: PushSettlement = db.transaction(['syncOperations', ...stores], 'readwrite');
    const queue = tx.objectStore('syncOperations');
    try {
        await Promise.all([...queuedOpIds(sent).map((id) => queue.delete(id)), ...adoptable.map((pushed) => adoptStoredUpdatedTs(tx, pushed))]);
    } catch (err) {
        // A write that throws (rather than failing as a request) does not abort the transaction by
        // itself: the removals already issued would commit without the adoption.
        await rollBack(tx);
        throw err;
    }
    await tx.done;
}

/**
 * Aborts a transaction and waits for it to end, never throwing: `abort()` itself throws on a
 * transaction that already finished, and `done` rejects with the abort — neither may replace the
 * error the caller is about to report.
 */
async function rollBack(tx: PushSettlement): Promise<void> {
    try {
        tx.abort();
    } catch {
        // Already finished or aborted: nothing left to roll back.
    }
    await tx.done.catch(() => undefined);
}

async function removeSentOps(db: IDBPDatabase<MyDB>, sent: SyncOperation[]): Promise<void> {
    const tx = db.transaction('syncOperations', 'readwrite');
    await Promise.all([...queuedOpIds(sent).map((id) => tx.store.delete(id)), tx.done]);
}

/** A restamped row together with the account whose batch pushed it. */
interface PushedRestamp {
    row: RestampedRow;
    userId: string;
}

/** Only rows this batch pushed are adopted: the answer is trusted for what was sent, not for arbitrary rows. */
function restampedRowsPushedIn(sent: SyncOperation[], restamped: RestampedRow[]): PushedRestamp[] {
    const pushedBy = new Map(sent.map((op) => [`${op.entityType}:${op.entityId}`, op.userId]));
    return restamped.flatMap((row) => {
        const userId = pushedBy.get(`${row.entityType}:${row.entityId}`);
        return userId === undefined ? [] : [{ row, userId }];
    });
}

/**
 * Replaces a local row's `updatedTs` with the one the server stored — only while the row still
 * carries the timestamp that was pushed. A row edited (or pulled) since holds another timestamp
 * and is left alone: its newer edit has its own queued op, whose push gets its own answer.
 *
 * Only ever downwards. The server restamps by clamping a future timestamp to its clock, so the
 * stored value is the earlier one; an answer naming a later one is not a clamp this build knows,
 * and taking it would plant the future stamp this exists to remove.
 *
 * Without this, a device whose clock runs fast keeps a future `updatedTs` on the row and
 * last-write-wins rejects every later edit from other devices until its clock is passed —
 * `isPoisonedWatermark` only rescues stamps more than five minutes ahead.
 */
async function adoptStoredUpdatedTs(tx: PushSettlement, { row, userId }: PushedRestamp): Promise<void> {
    if (row.updatedTs >= row.pushedUpdatedTs) {
        return;
    }
    const store = tx.objectStore(ENTITY_STORE_BY_TYPE[row.entityType]);
    const local = await store.get(row.entityId);
    if (!local || local.userId !== userId || local.updatedTs !== row.pushedUpdatedTs) {
        return;
    }
    await store.put({ ...local, updatedTs: row.updatedTs });
}

/**
 * Reads the queued ops that this flush pass should send. When `userIdFilter` is set we keep only
 * the ops owned by that user; the multi-account orchestrator pivots `multiSession.setActive`
 * between calls so the server always sees a session matching the ops it receives.
 */
async function readQueuedOpsForFlush(db: IDBPDatabase<MyDB>, options: FlushOptions): Promise<SyncOperation[]> {
    const all = await db.getAll('syncOperations');
    return options.userIdFilter ? all.filter((op) => op.userId === options.userIdFilter) : all;
}

/** The next request's worth of ops, in `queuedAt` (= insertion) order; the drain loop sends the rest. */
async function readNextPushBatch(db: IDBPDatabase<MyDB>, options: FlushOptions): Promise<SyncOperation[]> {
    return (await readQueuedOpsForFlush(db, options)).slice(0, PUSH_BATCH_MAX);
}

/**
 * Throws if the active Better Auth session does not belong to `userId`. A bootstrap is answered as
 * whichever account the cookie points at, so the orchestrator must have pivoted there first; the
 * server refuses a mismatch too (`expectUserId`), this catches a caller that forgot to pivot.
 * Pulls need no such guard — the server serves them for the account they name.
 */
async function assertActiveSessionMatches(db: IDBPDatabase<MyDB>, userId: string, callerName: string): Promise<void> {
    const active = await getActiveAccount(db);
    if (!active || active.id !== userId) {
        throw new Error(
            `${callerName}: active Better Auth session is ${active?.id ?? 'none'} but bootstrap was requested for ${userId}. The orchestrator must pivot the active session before calling.`,
        );
    }
}

// bootstrapFromServer performs a full entity snapshot hydration for a (device, user) pair on its
// first sync. New (device, user) pairs cannot rely on /sync/pull because historical operations may
// have been purged before this user registered on this device. Bootstrap reads from the user's
// entity collections (permanent ground truth) and sets the per-user cursor to serverTs so
// incremental pull starts from now, not epoch.
export function bootstrapFromServer(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    return withSessionGate(() => bootstrapFromServerUnguarded(db, userId));
}

// One bootstrap per account at a time. Two orchestrator passes can overlap past the session gate's
// timeout on a slow link; each found no cursor and downloaded the whole account again, racing the
// cursor and device-row writes. A second caller joins the running bootstrap instead.
const bootstrapsInFlight = new Map<string, Promise<void>>();

/**
 * Bootstrap without acquiring the session gate. Caller must already hold it. The IDB hydration runs
 * under the cross-context apply lock: the session gate is per-context, so without the lock a
 * Service Worker pull could interleave entity writes with this tab's snapshot hydration. The
 * network fetch stays OUTSIDE the lock — holding it across a slow request would wedge every other
 * context's sync for the duration (the exact failure mode the session gate's timeout exists for).
 */
export function bootstrapFromServerUnguarded(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    const running = bootstrapsInFlight.get(userId);
    if (running) {
        return running;
    }
    const bootstrap = runBootstrap(db, userId).finally(() => bootstrapsInFlight.delete(userId));
    bootstrapsInFlight.set(userId, bootstrap);
    return bootstrap;
}

async function runBootstrap(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    await assertActiveSessionMatches(db, userId, 'bootstrapFromServer');
    const deviceId = await getOrCreateDeviceId(db);

    // describeDevice gives the row a human-readable label for Settings → Connected devices.
    // navigator.userAgent exists in both window and Service Worker globals.
    const { items, routines, people, workContexts, reviewInboxes, itemBriefs, claudeAsks, serverTs, serverId } = await fetchBootstrap({
        deviceId,
        deviceLabel: describeDevice(navigator.userAgent),
        expectUserId: userId,
    });

    const mappedItems = items.map((doc) => remapUser(doc) as unknown as StoredItem);
    const mappedRoutines = routines.map((doc) => remapUser(doc) as unknown as StoredRoutine);
    const mappedPeople = people.map((doc) => remapUser(doc) as unknown as StoredPerson);
    const mappedWorkContexts = workContexts.map((doc) => remapUser(doc) as unknown as StoredWorkContext);
    // `?? []` — a server deployed before the reviewInboxes entity omits the field entirely.
    const mappedReviewInboxes = (reviewInboxes ?? []).map((doc) => remapUser(doc) as unknown as StoredReviewInbox);
    // Same `?? []` for itemBriefs — a server deployed before the entity omits the field entirely.
    const mappedItemBriefs = (itemBriefs ?? []).map((doc) => remapUser(doc) as unknown as StoredItemBrief);
    // And for claudeAsks — servers predating "Ask Claude" omit it.
    const mappedClaudeAsks = (claudeAsks ?? []).map((doc) => remapUser(doc) as unknown as StoredClaudeAsk);

    const outcome = await withCrossContextLock(SYNC_APPLY_LOCK, async () => {
        if (await isRemovedFromDevice(db, userId)) {
            return 'accountRemoved';
        }
        const itemsTx = db.transaction('items', 'readwrite');
        // tx.done belongs in the Promise.all — awaited separately after the puts it would miss writes still pending.
        await Promise.all([...mappedItems.map((item) => itemsTx.store.put(item)), itemsTx.done]);

        const routinesTx = db.transaction('routines', 'readwrite');
        await Promise.all([...mappedRoutines.map((r) => routinesTx.store.put(r)), routinesTx.done]);

        const peopleTx = db.transaction('people', 'readwrite');
        await Promise.all([...mappedPeople.map((p) => peopleTx.store.put(p)), peopleTx.done]);

        const workContextsTx = db.transaction('workContexts', 'readwrite');
        await Promise.all([...mappedWorkContexts.map((wc) => workContextsTx.store.put(wc)), workContextsTx.done]);

        const reviewInboxesTx = db.transaction('reviewInboxes', 'readwrite');
        await Promise.all([...mappedReviewInboxes.map((ri) => reviewInboxesTx.store.put(ri)), reviewInboxesTx.done]);

        const itemBriefsTx = db.transaction('itemBriefs', 'readwrite');
        await Promise.all([...mappedItemBriefs.map((brief) => itemBriefsTx.store.put(brief)), itemBriefsTx.done]);

        const claudeAsksTx = db.transaction('claudeAsks', 'readwrite');
        await Promise.all([...mappedClaudeAsks.map((ask) => claudeAsksTx.store.put(ask)), claudeAsksTx.done]);

        // Per-user compound cursor at (serverTs, serverId) — the snapshot already delivered the current
        // state, so incremental pull starts from here. The server holds the boundary a few seconds back
        // (serverId '' re-checks the boundary ms) so ops committing around the snapshot read are
        // re-delivered — idempotently — instead of skipped. `?? ''` is a type-level belt only (the
        // payload requires serverId); '' keeps the safe re-check-the-boundary-ms semantics if it ever
        // fires — the legacy MAX_OP_ID sentinel would skip that ms, the exact loss the holdback closes.
        await setSyncCursor(db, userId, serverTs, serverId ?? '');
        markVerifiedWithNetwork(userId);
        return 'stored';
    });
    // Outside the apply lock: what listens (the replica check) takes that lock itself.
    if (outcome === 'stored') {
        announcePullCompleted(db, userId);
    }
}

// Operations that depend on the active session (sync passes, bootstraps, pushes for another account)
// all read or switch the global Better Auth session cookie. We serialize them through a single mutex
// so one can't observe another's switch mid-request and act as the wrong user. Pulls stay outside it:
// they name their account (see `pullFromServer`).
let sessionGate: Promise<void> = Promise.resolve();

/**
 * Hard deadline for any single gate task. A stalled fetch (e.g. a session pivot retrying behind
 * a slow Google Calendar API call) used to wedge the gate forever, blocking every queued caller —
 * surfaced as the item editor hanging on cross-account reassign. After this deadline the gate is
 * released so queued tasks proceed; the original task keeps running and its eventual settlement
 * is logged but does not block the caller chain.
 *
 * Exposed for tests (via `setSessionGateTimeoutMs`) so timing-dependent specs can run fast.
 */
export const DEFAULT_SESSION_GATE_TIMEOUT_MS = 10_000;
let sessionGateTimeoutMs = DEFAULT_SESSION_GATE_TIMEOUT_MS;

/** Test-only: override the gate timeout. Restored to the default at the end of each test. */
export function setSessionGateTimeoutMs(ms: number): void {
    sessionGateTimeoutMs = ms;
}

/** Run `task` after any in-flight session-dependent op completes. Returns the task's result. */
export function withSessionGate<T>(task: () => Promise<T>): Promise<T> {
    const previous = sessionGate;
    let release!: () => void;
    sessionGate = new Promise<void>((resolve) => {
        release = resolve;
    });
    // Hard timeout to release the gate even if `task` never settles. Without this, one stuck
    // task wedges every queued caller until page refresh.
    const timeoutMs = sessionGateTimeoutMs;
    const result = previous.then(task);
    let released = false;
    const releaseOnce = () => {
        if (released) {
            return;
        }
        released = true;
        release();
    };
    const timer = setTimeout(() => {
        if (!released) {
            console.warn(`[sync] session gate task exceeded ${timeoutMs}ms — releasing gate; task continues in background`);
        }
        releaseOnce();
    }, timeoutMs);
    // When the task settles (either before or after the timeout) clear the timer and ensure
    // release fires exactly once. The trailing `.catch(() => {})` swallows the rejection on
    // this internal-only chain — the caller's rejection handler runs on `result`, not here.
    result
        .finally(() => {
            clearTimeout(timer);
            releaseOnce();
        })
        .catch(() => {});
    return result;
}

/**
 * The user-selected active account. Read inside the session gate: a sync pass pivots IDB's active
 * pointer to each account it syncs and restores it before releasing the gate, so a bare read
 * mid-pass returns whichever account is being synced. A pass that outlives the gate's hard timeout
 * releases it early, so the read also resolves past any pivot still in flight.
 */
export function readSettledActiveAccount(db: IDBPDatabase<MyDB>) {
    return withSessionGate(() => getIntendedActiveAccount(db));
}

/** Per-user pull bookkeeping. */
interface UserPullState {
    /** The pull in progress — joinable while it has not started reading. */
    running?: Promise<void> | undefined;
    /** The running pull has sent its request: what it returns was read before any later commit. */
    isReading: boolean;
    /** One follow-up shared by every request made while the running pull was reading. */
    followUp?: Promise<void> | undefined;
}

const pullStates = new Map<string, UserPullState>();

function pullStateOf(userId: string): UserPullState {
    const existing = pullStates.get(userId);
    if (existing) {
        return existing;
    }
    const created: UserPullState = { isReading: false };
    pullStates.set(userId, created);
    return created;
}

/**
 * Pulls one account's changes. Needs neither the session gate nor a cookie pivot: the request names
 * its account (`expectUserId`) and the server answers for that one — any account signed in on this
 * device — or refuses. So all accounts can pull at once, whatever pass holds the gate.
 *
 * A request joins a pull that has not sent its request yet (it will read the change the request
 * announces — SSE notifies after the commit). Once the pull is reading, it may have read the server
 * before that change was committed (a server burst sends one notification per op), so the request
 * gets one fresh pull after it instead: at most one extra pull per in-flight pull, shared by every
 * request made meanwhile.
 */
export function pullFromServer(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    const state = pullStateOf(userId);
    if (!state.running) {
        return runTrackedPull(db, userId);
    }
    return state.isReading ? followUpPull(db, userId, state.running) : state.running;
}

/** Registers the pull as running for the whole of `doPull`, and clears it — and its reading flag — when it settles. */
function runTrackedPull(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    const state = pullStateOf(userId);
    const running = doPull(db, userId).finally(() => {
        if (state.running === running) {
            state.running = undefined;
            state.isReading = false;
        }
    });
    state.running = running;
    return running;
}

/** The server answered and refused: a second request fails the same way until someone recovers the account. */
export function isTerminalPullFailure(err: unknown): boolean {
    return err instanceof SyncAuthError || err instanceof BootstrapRequiredError || err instanceof SessionUserMismatchError;
}

function followUpPull(db: IDBPDatabase<MyDB>, userId: string, running: Promise<void>): Promise<void> {
    const state = pullStateOf(userId);
    if (state.followUp) {
        return state.followUp;
    }
    const startFollowUp = () => {
        state.followUp = undefined;
        return pullFromServer(db, userId);
    };
    // A plain failure did not cover the request either, so the follow-up still runs; an auth or
    // reaped-device failure is handed to every waiting request instead.
    const followUp = running.then(startFollowUp, (err: unknown) => {
        if (isTerminalPullFailure(err)) {
            state.followUp = undefined;
            throw err;
        }
        return startFollowUp();
    });
    state.followUp = followUp;
    return followUp;
}

/**
 * Fetches and applies server operations for a single user from the sync endpoint.
 * Must not run concurrently for the same userId — call through `pullFromServer()` which provides a guard.
 * Parallel runs for the same user can race on the cursor and silently drop ops from one run.
 */
async function doPull(db: IDBPDatabase<MyDB>, userId: string): Promise<void> {
    const deviceId = await getOrCreateDeviceId(db);
    const outcome = await storeAllPages(db, userId, pullPages(db, userId, deviceId)).catch((err: unknown) => {
        // A page failed to arrive or to apply: the device may have missed changes — its badges say
        // so, and the catch-up retrier tries again. Pages stored before it stay stored.
        forgetNetworkVerificationFor(userId);
        throw err;
    });
    recordPullOutcome(db, userId, outcome);
}

/**
 * Ops a pull may ask for in one page. A device back from weeks offline otherwise downloads every
 * missed op in one response — slow, and on a weak link easily cut off and started over.
 */
export const PULL_PAGE_SIZE = 200;
const pullPaging = { pageSize: PULL_PAGE_SIZE };

/** Test-only (e2e harness): a small page size lets a spec page through a handful of ops. */
export function setPullPageSize(size: number): void {
    pullPaging.pageSize = size;
}

/** How a pull ended. Only `complete` means the device now holds everything the server had. */
type PullOutcome = 'complete' | 'accountRemoved' | 'cursorStalled';

interface PulledPage {
    page: PullPayload;
    /** The stored cursor the page was requested from (and acknowledged). */
    requestedFrom: OpCursor;
}

/**
 * Yields `/sync/pull` pages until the server reports none left. Each request reads the cursor the
 * consumer stored for the previous page, so it both resumes from and acknowledges exactly what the
 * device has durably written — the server never advances the purge floor past it.
 */
async function* pullPages(db: IDBPDatabase<MyDB>, userId: string, deviceId: string): AsyncGenerator<PulledPage> {
    for (;;) {
        const requestedFrom = await getSyncCursor(db, userId);
        // From the first request on, the server's answer may predate a write: a pull requested now
        // gets a follow-up instead of joining this one (see UserPullState). Cleared by the wrapper.
        pullStateOf(userId).isReading = true;
        const page = await fetchSyncOps({ cursor: requestedFrom, acked: requestedFrom, deviceId, limit: pullPaging.pageSize, expectUserId: userId });
        console.log('[sync] pull page', {
            userId,
            since: requestedFrom,
            next: { ts: page.serverTs, id: page.serverId },
            opCount: page.ops.length,
            hasMore: page.hasMore === true,
        });
        yield { page, requestedFrom };
        if (page.hasMore !== true) {
            return;
        }
    }
}

/** Stores each page in turn, checking before every further request that paging may go on. */
async function storeAllPages(db: IDBPDatabase<MyDB>, userId: string, pages: AsyncGenerator<PulledPage>): Promise<PullOutcome> {
    for await (const { page, requestedFrom } of pages) {
        const stored = await storePulledPage(db, userId, page);
        if (stored === 'accountRemoved') {
            return stored;
        }
        const blocker = page.hasMore === true ? await reasonNotToRequestNextPage(db, userId, requestedFrom) : undefined;
        if (blocker) {
            return blocker;
        }
    }
    return 'complete';
}

/** A page that claims more remain but did not move the cursor would be requested forever. */
async function reasonNotToRequestNextPage(db: IDBPDatabase<MyDB>, userId: string, requestedFrom: OpCursor): Promise<PullOutcome | undefined> {
    const stored = await getSyncCursor(db, userId);
    return stored.ts === requestedFrom.ts && stored.id === requestedFrom.id ? 'cursorStalled' : undefined;
}

function recordPullOutcome(db: IDBPDatabase<MyDB>, userId: string, outcome: PullOutcome): void {
    if (outcome === 'complete') {
        markVerifiedWithNetwork(userId);
        announcePullCompleted(db, userId);
        return;
    }
    if (outcome !== 'accountRemoved') {
        // The pull stopped short of the server's head: what the device holds is not verified.
        console.log('[sync] pull stopped before the last page', { userId, outcome });
        forgetNetworkVerificationFor(userId);
    }
}

/**
 * Applies one page and advances the cursor past it. `accountRemoved` when the account left the
 * device while the request was in flight: the page is dropped and paging stops.
 *
 * Cross-context lock around apply + ack: `pullStates`/`sessionGate` only dedupe within THIS
 * context, but every tab and the Service Worker share one IndexedDB. Two contexts pulling
 * different accounts can interleave applies for the same entityId (a cross-account reassign emits
 * delete+create under two users) — the delete's owner guard then reads a row the other context is
 * mid-replace, and the entity vanishes from IDB while the server stays correct. The network fetch
 * stays OUTSIDE the lock so a slow request can't wedge every other context's sync; the per-op
 * transaction in `applyEntityOp` is the second layer for browsers without Web Locks.
 */
function storePulledPage(db: IDBPDatabase<MyDB>, userId: string, { ops, serverTs, serverId }: PullPayload): Promise<'stored' | 'accountRemoved'> {
    return withCrossContextLock(SYNC_APPLY_LOCK, async () => {
        if (await isRemovedFromDevice(db, userId)) {
            return 'accountRemoved';
        }
        await applyPulledOps(db, userId, ops);
        await advanceSyncCursor(db, userId, serverTs, serverId ?? '');
        return 'stored';
    });
}

/**
 * The account left this device while its request was in flight (deleted and evaporated, or signed
 * out). Checked inside the apply lock — `removeAccountAndData` takes the same lock — so the
 * response is dropped instead of writing rows and a cursor back for an account the wipe removed.
 */
async function isRemovedFromDevice(db: IDBPDatabase<MyDB>, userId: string) {
    const isRemoved = !(await isAccountOnDevice(db, userId));
    if (isRemoved) {
        console.log('[sync] dropping a response for an account removed from this device', { userId });
    }
    return isRemoved;
}

/**
 * Applies a pull's ops in server order, skipping stale re-deliveries for entities this device has
 * deleted: the server re-sends the last few seconds of ops on every pull (the holdback window), and
 * a pull fetched before a local delete can land after it. With the row gone there is nothing for
 * LWW to compare against, so applying it would resurrect what the user just deleted. Held back
 * while the delete is still queued, and after it is pushed until the server's own delete op comes
 * back (see unconfirmedDeletes.ts). In order, so an op after that echo — a genuine re-create — applies.
 */
async function applyPulledOps(db: IDBPDatabase<MyDB>, userId: string, ops: ServerOp[]): Promise<void> {
    const queuedDeletes = await readQueuedDeleteKeys(db);
    for (const op of ops) {
        const key = entityKey(op.entityType, op.entityId);
        if (op.opType !== 'delete' && (queuedDeletes.has(key) || isAwaitingDeleteEcho(key))) {
            continue;
        }
        await applyServerOp(db, userId, op);
        // Released only once applied: a delete whose apply threw keeps holding until a pull re-delivers it.
        if (op.opType === 'delete') {
            confirmDelete(key);
        }
    }
}

/** Entities this device deleted locally and has not pushed yet. Read inside the apply lock, per pull. */
async function readQueuedDeleteKeys(db: IDBPDatabase<MyDB>): Promise<Set<string>> {
    const queued = await db.getAll('syncOperations');
    return new Set(queued.filter((op) => op.opType === 'delete').map((op) => entityKey(op.entityType, op.entityId)));
}

/**
 * Forward-only cursor write. Because the fetch runs outside the apply lock, another context may
 * have pulled the SAME user meanwhile and advanced the cursor past this response's `serverTs` —
 * re-applying that older op range is harmless (idempotent LWW snapshots), but blindly writing its
 * boundary would REWIND the cursor and re-fetch the range on every subsequent pull.
 * `serverId ?? ''` (caller) is a type-level belt only (the payload requires serverId); '' keeps
 * boundary-ms re-check semantics if it ever fires. Note `isForward === false` is also NORMAL on a
 * healthy pull: the server clamps its advertised boundary to the incoming cursor when the held-back
 * high-water sits at or below it, so an echoed-back cursor is simply a no-op here.
 */
async function advanceSyncCursor(db: IDBPDatabase<MyDB>, userId: string, serverTs: string, serverId: string): Promise<void> {
    const current = await getSyncCursor(db, userId);
    const isForward = serverTs > current.ts || (serverTs === current.ts && serverId > current.id);
    if (isForward) {
        await setSyncCursor(db, userId, serverTs, serverId);
    }
}

async function applyServerOp(db: IDBPDatabase<MyDB>, pullUserId: string, op: ServerOp): Promise<void> {
    // Exhaustive switch rather than a lookup map: pairing each entityType literal with its store
    // literal keeps `tx.store.put` typed to THAT store's value. A union-typed store name would
    // widen put to accept any entity into any store, silently allowing cross-store corruption from
    // a malformed wire op.
    switch (op.entityType) {
        case 'item':
            return applyEntityOp(db, 'items', pullUserId, op);
        case 'routine':
            return applyEntityOp(db, 'routines', pullUserId, op);
        case 'person':
            return applyEntityOp(db, 'people', pullUserId, op);
        case 'workContext':
            return applyEntityOp(db, 'workContexts', pullUserId, op);
        case 'reviewInbox':
            return applyEntityOp(db, 'reviewInboxes', pullUserId, op);
        case 'itemBrief':
            return applyEntityOp(db, 'itemBriefs', pullUserId, op);
        case 'claudeAsk':
            return applyEntityOp(db, 'claudeAsks', pullUserId, op);
        default: {
            // Compile-time exhaustiveness: a new EntityType without a case here becomes a type
            // error. At runtime this branch IS reachable — a server deployed ahead of this client
            // build can emit entity types we don't know. Skip (never throw): a throw here aborts
            // doPull's apply loop before advanceSyncCursor, so the device would re-fetch the same
            // op and re-throw forever, halting sync for every entity type — not just the new one.
            const unreachable: never = op.entityType;
            console.warn(`[sync] skipping op for unknown entityType ${String(unreachable)} — client build predates it`);
            return;
        }
    }
}

/**
 * Applies a brief row the server handed straight back to this device (the on-demand generate
 * endpoint) through the SAME owner/LWW rule the pull path uses, so the SSE-driven pull that
 * delivers the identical op moments later is an idempotent no-op — and an older snapshot can
 * never clobber a newer local row. Server-authored, so no sync op is queued. A `text: null`
 * (skipped) row is stored verbatim; the UI derives `none` from it.
 */
export async function applyServerItemBrief(db: IDBPDatabase<MyDB>, snapshot: ServerItemBriefSnapshot): Promise<void> {
    await applyEntityOp(db, 'itemBriefs', snapshot.user, { entityType: 'itemBrief', entityId: snapshot._id, opType: 'update', snapshot });
}

/**
 * Applies the ask row the start endpoint handed back through the same owner/LWW rule as the pull
 * path, so the SSE-driven pull delivering the identical op moments later is an idempotent no-op.
 * Server-authored, so no sync op is queued.
 */
export async function applyServerClaudeAsk(db: IDBPDatabase<MyDB>, snapshot: ServerClaudeAskSnapshot): Promise<void> {
    await applyEntityOp(db, 'claudeAsks', snapshot.user, { entityType: 'claudeAsk', entityId: snapshot._id, opType: 'update', snapshot });
}

/**
 * Ordinary clock skew between devices must never trip the poisoned-watermark escape below —
 * only a genuinely wrong timestamp (hours ahead, e.g. derived from a local date) qualifies.
 */
const POISONED_WATERMARK_TOLERANCE_MINUTES = 5;

/**
 * A local row stamped in the FUTURE rejects every legitimately-newer inbound edit until the wall
 * clock catches up — the poisoned-watermark incident (a calendar edit was silently dropped for
 * hours). The server now clamps future `updatedTs` on write, but its correcting echo is by
 * construction OLDER than the poisoned local row, so plain LWW can never repair the device that
 * created the poison. When the local watermark is impossibly far ahead of now, let the inbound
 * snapshot win regardless of LWW.
 */
function isPoisonedWatermark(existingUpdatedTs: string): boolean {
    return dayjs(existingUpdatedTs).isAfter(dayjs().add(POISONED_WATERMARK_TOLERANCE_MINUTES, 'minute'));
}

/**
 * The one LWW rule, named: the incoming snapshot wins when its `updatedTs` is newer than — or
 * TIED with — the stored row's (ISO-string compare). Tie → incoming wins, which converges across
 * devices because every device replays the same totally-ordered `(ts, _id)` op log. Mirror of the
 * server's `incomingWinsLww` in `api-server/src/lib/applyEntityOp.ts` — change both together.
 */
function incomingWinsLww(existingUpdatedTs: string, incomingUpdatedTs: string): boolean {
    return existingUpdatedTs <= incomingUpdatedTs;
}

/**
 * `pullUserId` is the user whose cursor is being advanced (i.e. the user the server scoped this
 * pull to). Used to scope deletes: a delete op only removes the local row when it still belongs
 * to that user. Without this guard, a cross-account reassign emits two ops with the same entityId
 * (delete under source, create under target). If the orchestrator pulls target before source, the
 * source's later delete blindly removes the post-move row by `_id` — the entity disappears.
 *
 * The whole read-check-write runs inside ONE readwrite transaction: IndexedDB serializes
 * overlapping readwrite transactions per store, so the owner/LWW check and the write it guards are
 * atomic even against another JS context (tab or Service Worker) applying ops or a local mutation
 * landing concurrently. Separate awaited get-then-put calls left a TOCTOU window that let a
 * reassign's delete op remove the freshly-reassigned row another context had just written.
 */
async function applyEntityOp<Name extends EntityStoreName>(db: IDBPDatabase<MyDB>, storeName: Name, pullUserId: string, op: ServerOp): Promise<void> {
    const tx = db.transaction(storeName, 'readwrite');
    const existing = (await tx.store.get(op.entityId)) as { updatedTs: string; userId: string } | undefined;
    if (op.opType === 'delete') {
        if (existing && existing.userId !== pullUserId) {
            console.log(
                `[debug-gcal-sync][client] applyEntityOp delete skipped — owner mismatch | type=${op.entityType} id=${op.entityId} pullUserId=${pullUserId} existingUserId=${existing.userId}`,
            );
            await tx.done;
            return;
        }
        await tx.store.delete(op.entityId);
        await tx.done;
        return;
    }
    if (!op.snapshot) {
        await tx.done;
        return;
    }
    // Wire-data trust boundary: the remapped server snapshot is cast to this store's value type —
    // the same trust the previous per-entity helpers placed in `e as StoredItem` etc.
    const incoming = remapUser(op.snapshot as Record<string, unknown> & { user: string }) as unknown as MyDB[Name]['value'] & { updatedTs: string };
    if (!existing || incomingWinsLww(existing.updatedTs, incoming.updatedTs) || isPoisonedWatermark(existing.updatedTs)) {
        await tx.store.put(incoming);
        console.log(
            `[debug-gcal-sync][client] applyEntityOp put | type=${op.entityType} id=${op.entityId} existingTs=${existing?.updatedTs ?? 'none'} incomingTs=${incoming.updatedTs}`,
        );
        await tx.done;
        return;
    }
    console.log(
        `[debug-gcal-sync][client] applyEntityOp skipped (LWW) | type=${op.entityType} id=${op.entityId} existingTs=${existing.updatedTs} incomingTs=${incoming.updatedTs}`,
    );
    // The lost snapshot may still carry server-owned calendar fields this device never saw (the
    // Google link stamped after the create) — merge those in without touching the newer local state.
    const merged = mergeServerOwnedFieldsIntoNewerRow(storeName, existing, incoming);
    if (merged) {
        await tx.store.put(merged);
        console.log(`[debug-gcal-sync][client] applyEntityOp merged server-owned fields (calendar link / rank) into newer local row | id=${op.entityId}`);
    }
    await tx.done;
}

/**
 * Store-dispatched wrapper around the items store's field-level LWW exceptions — the server-owned
 * calendar fields (`mergeServerOwnedCalendarFields`) and the priority `rank` (`mergeServerOwnedRank`).
 * The casts narrow the generic store value to `StoredItem` once `storeName` has proven it — the
 * same trust the caller places in the wire snapshot.
 */
function mergeServerOwnedFieldsIntoNewerRow<Name extends EntityStoreName>(
    storeName: Name,
    existing: { updatedTs: string; userId: string },
    incoming: MyDB[Name]['value'],
): MyDB[Name]['value'] | null {
    if (storeName !== 'items') {
        return null;
    }
    const local = existing as StoredItem;
    const withCalendar = mergeServerOwnedCalendarFields(local, incoming as StoredItem);
    const withRank = mergeServerOwnedRank(withCalendar ?? local, incoming as StoredItem);
    return (withRank ?? withCalendar) as MyDB[Name]['value'] | null;
}
