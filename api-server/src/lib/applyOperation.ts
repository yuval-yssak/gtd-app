import dayjs from 'dayjs';
import operationsDAO from '../dataAccess/operationsDAO.js';
import { type ValidationFailure, validateOperation } from '../schemas/operations/index.js';
import type {
    EntitySnapshot,
    EntityType,
    GCalOpMeta,
    OperationInterface,
    OpFailureReason,
    OpType,
    RoutineInterface,
    RsvpOpPayload,
} from '../types/entities.js';
import type { ApplyEntityOpOutcome } from './applyEntityOp.js';
import { applyOpToStoredRow } from './applyOpToStoredRow.js';
import { maybeScheduleInlineBriefs } from './brief/briefInlineHook.js';
import { buildCalendarProvider } from './buildCalendarProvider.js';
import { stripDeprecatedFocus } from './deprecatedFocus.js';
import type { ItemCarryForwardOptions } from './itemCarryForward.js';
import { type NotifyChangeOptions, notifyChange, notifyChanges } from './notifyChange.js';
import { allocateOpIdentity } from './opIdentity.js';
import { maybeCascadeReferenceRemoval } from './referenceCascades.js';
import { withoutExceptionsPastSeriesEnd } from './routineExceptionPrune.js';
import { replayRsvpOp } from './rsvpReplay.js';
import { withoutNotesAnchor } from './serverOnlyFields.js';

export interface RawOperation {
    entityType: EntityType;
    entityId: string;
    opType: OpType;
    snapshot: EntitySnapshot | null;
    /**
     * Optional GCal sidecar carrying the user's SendUpdatesDialog choice. Forwarded onto the
     * persisted op so `maybePushToGCal` can pass `sendUpdates` through to the provider call.
     * Absent → pushback defaults to `'none'`.
     */
    gcalMeta?: GCalOpMeta;
    /**
     * RSVP payload. Required when `opType === 'rsvp'`, absent otherwise. The replay path in
     * `rsvpReplay.ts` reads this off the persisted op to drive the GCal `events.patch` call.
     */
    rsvp?: RsvpOpPayload;
}

export interface ApplyOptions {
    /** Stamp written into `Operation.deviceId`. `/sync/push` passes the client deviceId; public API passes `api:<tokenId>`. */
    deviceId: string;
    /** Strict mode: if validation fails, throw `OperationValidationError` instead of logging. */
    strict?: boolean;
    /**
     * Override for the SNAPSHOT clock: `updatedTs` clamp/server-stamp anchor and failure markers.
     * Deliberately NOT the op's `ts` — `(ts, _id)` always comes from `allocateOpIdentity` at build
     * time so a stale batch clock can never strand ops behind devices' pull cursors.
     */
    now?: string;
    /**
     * Skip the GCal pushback leg of `notifyChange`. Passed by callers that already managed the
     * GCal side-effect inline (e.g. cross-account calendar-item reassign, where create-on-target
     * + delete-on-source are driven directly by `moveItemAcrossCalendars`). SSE / web push /
     * webhook fan-out still fire — only `maybePushToGCal` is suppressed.
     */
    suppressGCalPushback?: boolean;
    /**
     * Skip the person/workContext → item reference cascade. Passed by the reassign path on its
     * source-delete leg: the entity is not actually disappearing, it's just changing owner, so
     * stripping references + appending `[person removed: …]` breadcrumbs from referencing items
     * would be wrong. Cross-user references are reported back to the caller via
     * `crossUserReferences` instead. No effect for item/routine deletes (cascade already no-ops).
     */
    suppressReferenceCascade?: boolean;
    /**
     * Overwrite caller-supplied `snapshot.updatedTs` with server now (and future-clamp `createdTs`),
     * matching the per-entity /v1 routes' "server-assigned on every write" contract. Public batch
     * surface ONLY. NEVER set on `/sync/push`: a first-party client's `updatedTs` is meaningful
     * offline history that must keep losing LWW to newer edits (see the "leaves a past updatedTs
     * untouched" test in applyOperation.test.ts).
     */
    serverStampUpdatedTs?: boolean;
    /**
     * Skip the calendar-link half of `carryForwardOntoItemOp`. That carry-forward exists for CLIENT-built snapshots,
     * which lack a server-owned calendar field only because the device has not pulled it yet. A
     * server path that builds its snapshots from the stored rows and omits such a field on purpose —
     * today the routine pause, which frees `calendarInstanceEventId` on the items it trashes so the
     * `(user, calendarInstanceEventId)` unique index lets a resume regenerate them — must set this,
     * or the hydrator puts the field straight back.
     */
    skipCalendarLinkCarryForward?: boolean;
}

/** Return shape of `applyAndPublishOperations`: persisted ops + index-aligned apply outcomes. */
export interface ApplyOperationsResult {
    ops: OperationInterface[];
    outcomes: ApplyEntityOpOutcome[];
}

/**
 * Thrown by `applyAndPublishOperation` (in strict mode) when a raw op fails Zod validation or the
 * status→field matrix. Caller is expected to map this to an HTTP 400 with a structured payload.
 */
export class OperationValidationError extends Error {
    readonly failure: ValidationFailure;
    constructor(failure: ValidationFailure) {
        super(failure.message);
        this.name = 'OperationValidationError';
        this.failure = failure;
    }
}

/**
 * Caps a client-supplied `updatedTs` at server time. A device with a fast clock — or an API/MCP
 * caller deriving timestamps from a local date — otherwise stamps `updatedTs` in the future, and
 * every later legitimate edit loses last-write-wins to it: the stale snapshot survives on every
 * device until the poisoned watermark passes (a real incident — a calendar edit was silently
 * dropped for hours). Only the FUTURE side is clamped, deliberately: an old timestamp on an
 * offline edit replayed late is meaningful history and must keep losing LWW to newer edits.
 *
 * This heals the server and every OTHER device, but not the device that wrote the future
 * timestamp — the clamped echo is by construction older than its poisoned local row, so plain
 * LWW rejects it there. The client closes that leg itself: `applyEntityOp` (client
 * `db/syncHelpers.ts`) treats a local `updatedTs` far ahead of the wall clock as a poisoned
 * watermark and lets the inbound snapshot win.
 */
function clampUpdatedTs(snapshot: EntitySnapshot, now: string): EntitySnapshot {
    if (snapshot.updatedTs <= now) {
        return snapshot;
    }
    console.warn(`[apply-op] clamping future updatedTs ${snapshot.updatedTs} -> ${now} | entity=${snapshot._id}`);
    return { ...snapshot, updatedTs: now };
}

/** Returns `ts` capped at `now` (ISO string compare). */
function clampFutureTs(ts: string, now: string): string {
    return ts <= now ? ts : now;
}

/**
 * Re-stamps built ops with fresh write-time identities immediately before their insert.
 * `toServerOperation` allocates at build time, but the apply pipeline runs hydration + apply
 * round-trips between build and insert — re-stamping at the insert site shrinks the
 * identity→commit gap to the insert itself, keeping the pull-side holdback comfortably
 * conservative instead of marginally sufficient. Mutates in place (the same op objects flow to
 * notify/cascade after insert); sequential array order preserves the batch's relative op order.
 */
function restampOpIdentities(ops: OperationInterface[]): void {
    for (const op of ops) {
        const identity = allocateOpIdentity();
        op._id = identity.id;
        op.ts = identity.ts;
    }
}

/** Server-side provenance stamped onto every persisted op: which device wrote it, and when. */
export interface OpStamp {
    deviceId: string;
    now: string;
    /** See `ApplyOptions.serverStampUpdatedTs`. */
    serverStampUpdatedTs?: boolean;
}

/**
 * Ownership + timestamp authority applied to every snapshot. `user` is always re-stamped (defense
 * in depth behind the misroute guard). `updatedTs` is either future-clamped (sync path — client
 * time is meaningful offline history) or fully server-stamped (public batch path — caller time
 * carries no ordering meaning and a stale value would silently lose LWW; `createdTs` is
 * future-clamped there too, but otherwise stays caller-supplied: it is display metadata, not a
 * conflict anchor, and the MCP echoes the true original value).
 */
function stampSnapshot(snapshot: EntitySnapshot, userId: string, stamp: OpStamp): EntitySnapshot {
    // The one place every write path funnels through — so the deprecated `focus` flag dies here
    // rather than at each of the ~40 call sites (see `lib/deprecatedFocus.ts`).
    // So does the notes anchor a snapshot carries: no value from outside is kept (`lib/serverOnlyFields.ts`).
    const owned = { ...withoutNotesAnchor(stripDeprecatedFocus(snapshot)), user: userId };
    if (!stamp.serverStampUpdatedTs) {
        return clampUpdatedTs(owned, stamp.now);
    }
    return { ...owned, updatedTs: stamp.now, createdTs: clampFutureTs(owned.createdTs, stamp.now) };
}

/**
 * A capped routine sheds the exceptions past its end whichever surface (app, API, MCP) capped it,
 * so the persisted row and the op every device pulls carry the same trimmed list.
 */
function withoutDeadRoutineExceptions(entityType: EntityType, snapshot: EntitySnapshot): EntitySnapshot {
    // Cast: the op's entityType is the authority on its snapshot's shape (validation enforced it).
    return entityType === 'routine' ? withoutExceptionsPastSeriesEnd(snapshot as RoutineInterface) : snapshot;
}

/**
 * Builds the server-authoritative op from a raw client op: server-assigned `_id` and `ts`, the
 * caller-supplied `user` stripped and re-stamped (the misroute guard in `/sync/push` rejects
 * mismatches up-front; this is defense in depth), and `updatedTs` clamped to server time.
 * Exported for `lib/ownerMove.ts`, which persists its ops directly (no `applyOpToStoredRow` leg —
 * the atomic owner flip already wrote the collection) but must stamp them identically.
 *
 * `stamp.now` governs only the snapshot's timestamp authority (`updatedTs` clamp / server-stamp).
 * The op's `(ts, _id)` comes from `allocateOpIdentity` at build time so it can never trail the
 * pull cursor by more than the build→insert gap, which the pull-side holdback covers — a shared
 * batch `now` used as `ts` would recreate the stale-run-clock op-skip bug at batch scale.
 */
export function toServerOperation(userId: string, raw: RawOperation, stamp: OpStamp): OperationInterface {
    const { deviceId } = stamp;
    const identity = allocateOpIdentity();
    return {
        _id: identity.id,
        user: userId,
        deviceId,
        ts: identity.ts,
        entityType: raw.entityType,
        entityId: raw.entityId,
        opType: raw.opType,
        snapshot: raw.snapshot ? stampSnapshot(withoutDeadRoutineExceptions(raw.entityType, raw.snapshot), userId, stamp) : null,
        ...(raw.gcalMeta ? { gcalMeta: raw.gcalMeta } : {}),
        ...(raw.rsvp ? { rsvp: raw.rsvp } : {}),
    };
}

/**
 * Single shared apply pipeline. Both `/sync/push` and every `/v1/*` write route flow through here
 * so the contract validation, persistence, op log, and notification fan-out can never drift.
 *
 * Pipeline:
 *   1. Validate (Zod + status×field matrix). Permissive by default; `strict: true` throws.
 *   2. Build server `Operation` (assign _id, ts, server-authoritative user, deviceId).
 *   3. Hydrate the op from the stored row (pre-delete state for the GCal and reference cascades,
 *      the detached calendar row, server-owned field carry-forwards) and
 *   4. persist it last-write-wins, conditional on that same read — `applyOpToStoredRow`.
 *   5. Insert the op into the operations collection.
 *   6. `notifyChange` — SSE + web push + GCal pushback + webhook fan-out.
 *
 * Returns the persisted operation.
 */
export async function applyAndPublishOperation(userId: string, raw: RawOperation, opts: ApplyOptions): Promise<OperationInterface> {
    const { op } = await applyAndPublishOperationWithOutcome(userId, raw, opts);
    return op;
}

/** Return shape of `applyAndPublishOperationWithOutcome`: the persisted op plus what `applyOpToStoredRow` reported. */
export interface ApplyOperationResult {
    op: OperationInterface;
    outcome: ApplyEntityOpOutcome;
}

/**
 * Same pipeline as `applyAndPublishOperation`, also returning the apply outcome. Per-entity /v1
 * routes use it to refuse a write the collection never accepted (`skipped_duplicate_key`,
 * `skipped_stale`) instead of answering 200 with a snapshot that never landed — the 2026-09-27
 * duplicate-calendar-item incident: a PATCH linking an item to a `calendarEventId` another item
 * owned was reported as success, so the caller kept the orphan.
 */
export async function applyAndPublishOperationWithOutcome(userId: string, raw: RawOperation, opts: ApplyOptions): Promise<ApplyOperationResult> {
    // Step 1 — validation. Logged in permissive mode so the audit script (and runtime warnings)
    // surface client violations before strict-mode is flipped. Validate snapshot-carrying ops AND
    // rsvp ops (rsvp has snapshot:null but carries a structured `rsvp` payload that must conform
    // — without this gate a malformed responseStatus would land on the persisted op and push to GCal).
    if ((raw.opType !== 'delete' && raw.snapshot) || raw.opType === 'rsvp') {
        const validation = validateOperation(raw);
        if (!validation.ok) {
            if (opts.strict) {
                throw new OperationValidationError(validation);
            }
            console.warn('[apply-op] permissive-mode validation failure', {
                code: validation.code,
                message: validation.message,
                entityType: raw.entityType,
                opType: raw.opType,
                entityId: raw.entityId,
                ...(validation.code === 'status_field_violation' ? { extra: validation.extra } : {}),
            });
        }
    }

    // Step 2 — server-authoritative op.
    const now = opts.now ?? dayjs().toISOString();
    const op = toServerOperation(userId, raw, { deviceId: opts.deviceId, now, ...(opts.serverStampUpdatedTs ? { serverStampUpdatedTs: true } : {}) });

    // Steps 3 + 4 — hydrate from the stored row and persist, as one conditional step (see
    // `applyOpToStoredRow`): the pre-delete snapshot for the fan-out, the calendar row a status
    // change detaches, and the server-owned fields a client snapshot lacks all come from the same
    // read the write is conditional on. Apply before logging, so a failure here leaves no op in
    // the log; otherwise other devices would replay an op the server's collections never saw.
    const outcome = await applyOpToStoredRow(userId, op, { skipCalendarLink: opts.skipCalendarLinkCarryForward });
    // Quarantine: an update whose row is gone, or whose snapshot claims a unique key another row
    // owns, was NOT applied. The op is still inserted (audit trail + SyncIssuesPanel surface) but
    // marked so `/sync/pull` never delivers it — other devices replaying it would resurrect an
    // entity the server deleted, or keep a linkage the server refused.
    const quarantineReason = quarantineReasonFor(outcome);
    if (quarantineReason) {
        markOpNotApplied(op, now, quarantineReason);
    }
    restampOpIdentities([op]);
    await operationsDAO.insertOne(op);
    if (op.notApplied) {
        return { op, outcome };
    }

    // Step 5b — RSVP replay (offline-first). For `opType: 'rsvp'` ops the GCal push is part of
    // the contract: we await it so the persisted op row can carry `syncFailed` / `failureReason`
    // before the response goes out. Online callers (the dedicated /rsvp endpoint) hit a separate
    // sync path; this branch fires only for ops replayed via /sync/push.
    if (op.opType === 'rsvp') {
        await replayRsvpOp(userId, op, buildCalendarProvider);
    }

    // Step 6 — fan-out. Awaiting only the in-process synchronous legs (SSE + push); GCal +
    // webhooks are fire-and-forget under the hood.
    // A stale op (lost LWW) is still delivered — other devices' LWW skips it too — but its
    // snapshot must never reach Google Calendar: pushing it would overwrite the event with the
    // older state the collection just rejected.
    const notifyOpts: NotifyChangeOptions = {
        ...(opts.deviceId.startsWith('api:') ? {} : { excludeDeviceId: opts.deviceId }),
        ...(opts.suppressGCalPushback || outcome !== 'applied' ? { suppressGCalPushback: true } : {}),
    };
    await notifyChange(op, notifyOpts);

    // Step 7 — reference cascades. See `runReferenceCascades` for the contract.
    if (!opts.suppressReferenceCascade) {
        await runReferenceCascades([op]);
    }

    // Step 8 — inline brief generation (flag-gated, debounced, fire-and-forget; never affects the response).
    maybeScheduleInlineBriefs([op], opts.deviceId);

    return { op, outcome };
}

/** What applying a batch produced: an outcome per op that was attempted, and the first failure if a row's ops stopped short. */
interface BatchApply {
    /** Index-aligned with the batch; a hole is an op never attempted because an earlier op of its row failed. */
    outcomes: (ApplyEntityOpOutcome | undefined)[];
    failure?: { error: unknown };
}

type IndexedOp = { op: OperationInterface; idx: number };

/**
 * Applies a batch: rows in parallel, the ops of one row one after the other in batch order.
 *
 * Each apply is a read of the row followed by a write, so two ops for one row run side by side
 * both decide against the row as it stood before the batch — an older update could overwrite a
 * newer one, a create-then-delete left the row behind, a create-then-update quarantined the
 * update as "row missing". In order, each op meets the row the previous one left.
 */
async function applyInBatchOrderPerRow(userId: string, ops: OperationInterface[], opts: ItemCarryForwardOptions): Promise<BatchApply> {
    const rowResults = await Promise.all(groupedByRow(ops).map((rowOps) => applyRowOpsInOrder(userId, rowOps, opts)));
    const outcomes = ops.map((_, idx) => rowResults.flatMap((row) => row.settled).find((settled) => settled.idx === idx)?.outcome);
    const failure = rowResults.find((row) => row.failure)?.failure;
    return { outcomes, ...(failure ? { failure } : {}) };
}

/** The batch split per row, each row's ops in batch order. (`Map.groupBy` is ES2024; the build targets ES2023.) */
function groupedByRow(ops: OperationInterface[]): IndexedOp[][] {
    const perRow = ops.reduce((rows, op, idx) => {
        const rowKey = `${op.entityType}:${op.entityId}`;
        return rows.set(rowKey, [...(rows.get(rowKey) ?? []), { op, idx }]);
    }, new Map<string, IndexedOp[]>());
    return [...perRow.values()];
}

interface RowApply {
    settled: { idx: number; outcome: ApplyEntityOpOutcome }[];
    failure?: { error: unknown };
}

/** Stops at the first op that throws: a later op of the same row was queued on top of it. */
async function applyRowOpsInOrder(userId: string, rowOps: IndexedOp[], opts: ItemCarryForwardOptions): Promise<RowApply> {
    const settled: RowApply['settled'] = [];
    for (const { op, idx } of rowOps) {
        try {
            settled.push({ idx, outcome: await applyOpToStoredRow(userId, op, opts) });
        } catch (error) {
            return { settled, failure: { error } };
        }
    }
    return { settled };
}

/** `outcomes` is index-aligned with the batch by construction; a hole is a broken invariant, never "applied". */
function outcomeAt(outcomes: (ApplyEntityOpOutcome | undefined)[], idx: number, op: OperationInterface): ApplyEntityOpOutcome {
    const outcome = outcomes[idx];
    if (!outcome) {
        throw new Error(`batch outcome missing for op ${idx} (${op.entityId})`);
    }
    return outcome;
}

/** The failure reasons that quarantine an op (`notApplied`); neither is retryable. */
type QuarantineReason = Extract<OpFailureReason, 'entity_missing' | 'entity_conflict'>;

const QUARANTINE_DETAIL: Record<QuarantineReason, string> = {
    entity_missing: 'target entity no longer exists (deleted or reassigned away) — change not applied',
    entity_conflict: 'snapshot claims a unique key (e.g. calendarEventId) that another row owns — change not applied',
};

/** Maps an apply outcome to the quarantine reason it warrants, or null when the op may be delivered. */
function quarantineReasonFor(outcome: ApplyEntityOpOutcome): QuarantineReason | null {
    switch (outcome) {
        case 'skipped_missing':
            return 'entity_missing';
        case 'skipped_duplicate_key':
            return 'entity_conflict';
        default:
            return null;
    }
}

/**
 * Stamps the quarantine + failure markers onto an op whose apply was skipped because the target
 * row no longer exists or the snapshot's unique key is owned by another row. Mutates in place
 * BEFORE insert so the persisted row and the in-memory op (used for notify filtering) agree.
 * Neither reason is retryable — the entity is not coming back / the other row is the one to edit;
 * the SyncIssuesPanel offers Dismiss only.
 */
function buildNotAppliedMarkers(now: string, reason: QuarantineReason) {
    return {
        syncFailed: true as const,
        failureReason: reason,
        failureDetail: QUARANTINE_DETAIL[reason],
        failedTs: now,
        notApplied: true as const,
    };
}

function markOpNotApplied(op: OperationInterface, now: string, reason: QuarantineReason): void {
    Object.assign(op, buildNotAppliedMarkers(now, reason));
}

/**
 * Runs the person/workContext → item reference cascade for every op that needs one. Iterating
 * sequentially (not Promise.all) is intentional: two deletes targeting the same items would
 * race on the breadcrumb ordering otherwise, since each cascade re-reads the items collection.
 * Items don't themselves trigger cascades, so this loop is bounded.
 */
async function runReferenceCascades(ops: OperationInterface[]): Promise<void> {
    for (const op of ops) {
        await maybeCascadeReferenceRemoval(op);
    }
}

/**
 * Batch variant — `/sync/push` receives an array of client ops in one request. Validates each,
 * builds server ops, applies them (rows in parallel, one row's ops in batch order), logs them and
 * fans out once.
 *
 * Permissive mode: validation failures are logged per-op and the batch proceeds. The audit
 * script + this log feed Phase 1 step 8.
 *
 * Strict mode (post-flip): the first failing op aborts the whole batch — returned as
 * `OperationValidationError`. No partial application: nothing is persisted on failure.
 *
 * Returns the persisted ops plus an index-aligned `outcomes` array (what `applyOpToStoredRow`
 * reported per op) so the public batch route can surface per-op apply status.
 */
export async function applyAndPublishOperations(userId: string, raws: RawOperation[], opts: ApplyOptions): Promise<ApplyOperationsResult> {
    if (!raws.length) {
        return { ops: [], outcomes: [] };
    }

    // Validate all up front so strict-mode rejects the whole batch atomically.
    if (opts.strict) {
        for (const raw of raws) {
            // Validate snapshot-carrying ops AND rsvp ops (rsvp's rsvp payload is validated even
            // though snapshot is null). Skip pure deletes (no payload to validate).
            if (raw.opType === 'delete' || (!raw.snapshot && raw.opType !== 'rsvp')) {
                continue;
            }
            const validation = validateOperation(raw);
            if (!validation.ok) {
                throw new OperationValidationError(validation);
            }
        }
    } else {
        for (const raw of raws) {
            // Validate snapshot-carrying ops AND rsvp ops (rsvp's rsvp payload is validated even
            // though snapshot is null). Skip pure deletes (no payload to validate).
            if (raw.opType === 'delete' || (!raw.snapshot && raw.opType !== 'rsvp')) {
                continue;
            }
            const validation = validateOperation(raw);
            if (!validation.ok) {
                console.warn('[apply-op] permissive-mode validation failure', {
                    code: validation.code,
                    message: validation.message,
                    entityType: raw.entityType,
                    opType: raw.opType,
                    entityId: raw.entityId,
                    ...(validation.code === 'status_field_violation' ? { extra: validation.extra } : {}),
                });
            }
        }
    }

    const now = opts.now ?? dayjs().toISOString();
    const ops: OperationInterface[] = raws.map((raw) =>
        toServerOperation(userId, raw, { deviceId: opts.deviceId, now, ...(opts.serverStampUpdatedTs ? { serverStampUpdatedTs: true } : {}) }),
    );

    const { outcomes, failure } = await applyInBatchOrderPerRow(userId, ops, { skipCalendarLink: opts.skipCalendarLinkCarryForward });
    const settled = ops.flatMap((op, idx) => {
        const outcome = outcomes[idx];
        return outcome ? [{ op, outcome }] : [];
    });
    await logSettledOps(settled, now);
    const publication: BatchPublication = { settled, opts };
    // A row's op failed mid-batch (a Mongo error, a row that kept changing). The request fails, so
    // a first-party client keeps the whole batch queued and pushes it again — but the rows that did
    // settle have changed, and for some of them this is the only chance to act on it: a delete
    // re-pushed later finds no row, so it has no Google link left to remove and nothing to cascade from.
    if (failure) {
        await publishBeforeFailing(publication);
        throw failure.error;
    }

    // RSVP replay (offline-first). Awaited in queue order — every RSVP replays so the organizer
    // sees the full history, per plan ("do NOT coalesce queued RSVPs"). Sequential await (not
    // Promise.all) keeps the per-entity ordering deterministic when multiple RSVPs land on the
    // same item from a single flush batch.
    for (const op of appliedOpsOf(settled)) {
        if (op.opType === 'rsvp') {
            await replayRsvpOp(userId, op, buildCalendarProvider);
        }
    }
    await fanOutAndCascade(publication);
    maybeScheduleInlineBriefs(appliedOpsOf(settled), opts.deviceId);

    return { ops, outcomes: ops.map((op, idx) => outcomeAt(outcomes, idx, op)) };
}

/** An op of a batch that reached its row, with what the apply decided. */
interface SettledOp {
    op: OperationInterface;
    outcome: ApplyEntityOpOutcome;
}

/** The settled ops of one batch, to be announced, and how the caller wants them fanned out. */
interface BatchPublication {
    settled: SettledOp[];
    opts: ApplyOptions;
}

const appliedOpsOf = (settled: SettledOp[]) => settled.map(({ op }) => op).filter((op) => !op.notApplied);

/**
 * Writes the batch's settled ops to the op log, quarantined ones marked first so the persisted row
 * and the in-memory op (the notify/cascade filters) agree.
 *
 * The log is written after the apply: an op's snapshot is only final once it has met the row
 * (carry-forwards, pre-delete state), and for the second op of a row that row is what the first
 * op left. Identities are stamped in batch order, which is also the order each row's ops were
 * applied in — a device replaying the log reaches the state the server holds.
 */
async function logSettledOps(settled: SettledOp[], now: string): Promise<void> {
    for (const { op, outcome } of settled) {
        const reason = quarantineReasonFor(outcome);
        if (reason) {
            markOpNotApplied(op, now, reason);
        }
    }
    const settledOps = settled.map(({ op }) => op);
    restampOpIdentities(settledOps);
    if (settledOps.length) {
        await operationsDAO.insertMany(settledOps);
    }
}

/** Device notification, Google pushback and webhooks for the applied ops, then their reference cascades. */
async function fanOutAndCascade({ settled, opts }: BatchPublication): Promise<void> {
    const appliedOps = appliedOpsOf(settled);
    // Stale ops (lost LWW) are delivered but must not reach Google Calendar — see the single-op path.
    const staleOpIds = new Set(settled.filter(({ outcome }) => outcome === 'skipped_stale').map(({ op }) => op._id));
    const notifyOpts: NotifyChangeOptions = {
        ...(opts.deviceId.startsWith('api:') ? {} : { excludeDeviceId: opts.deviceId }),
        ...(opts.suppressGCalPushback ? { suppressGCalPushback: true } : {}),
        ...(staleOpIds.size ? { suppressGCalPushbackFor: staleOpIds } : {}),
    };
    await notifyChanges(appliedOps, notifyOpts);

    if (!opts.suppressReferenceCascade) {
        await runReferenceCascades(appliedOps);
    }
}

/**
 * The fan-out for a batch that is about to fail. RSVP replays are left to the retry: the client
 * pushes the batch again and each replay can notify the organizer, so replaying here would do it
 * twice. A fan-out error is logged, not thrown — the caller must see the apply error it is failing with.
 */
async function publishBeforeFailing(publication: BatchPublication): Promise<void> {
    await fanOutAndCascade(publication).catch((err: unknown) => {
        console.error('[apply-op] fan-out for the settled ops of a failing batch failed', { opIds: publication.settled.map(({ op }) => op._id), err });
    });
}
