import dayjs from 'dayjs';
import type { CalendarProvider, CreatedCalendarEvent, GCalEvent } from '../calendarProviders/CalendarProvider.js';
import { attendeesEqual, buildDeterministicGCalId, isDuplicateIdError, isGoogleApiError } from '../calendarProviders/GoogleCalendarProvider.js';
import calendarIntegrationsDAO from '../dataAccess/calendarIntegrationsDAO.js';
import calendarSyncConfigsDAO from '../dataAccess/calendarSyncConfigsDAO.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import operationsDAO from '../dataAccess/operationsDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import type {
    CalendarIntegrationInterface,
    CalendarSyncConfigInterface,
    ItemInterface,
    OperationInterface,
    OpFailureReason,
    OpType,
    RoutineInterface,
} from '../types/entities.js';
import { CALENDAR_DETACH_STATUSES } from './applyEntityOp.js';
import { withAuthFailureHandling } from './calendarAuthEscalation.js';
import { integrationStatus } from './calendarIntegrationStatus.js';
import { propagateRoutineNotesToItems } from './calendarItemNotes.js';
import { applyDoneMarker, DONE_COLOR_ID } from './doneMarker.js';
import { categorizeGCalError } from './gcalErrorCategorization.js';
import { markdownToHtml } from './markdownHtml.js';
import { isDuplicateKeyError } from './mongoErrors.js';
import { writeManyStamped, writeStamped } from './monotonicStamp.js';
import { recordOperation } from './operationHelpers.js';
import { clearOpFailure, markOpFailed, RETRYABLE_FAILURE_REASONS } from './opFailure.js';
import { type PushedResume, releaseOccurrencesLiveInGoogle } from './resumeInstanceRelease.js';
import { isGoogleInvisibleRoutineChange } from './routineGoogleInvisibleChange.js';
import {
    buildCalendarInstanceEventId,
    normalizeMasterEventId,
    regenerateFutureRoutineItems,
    routineGeneratesOccurrenceOnDate,
} from './routineItemRegeneration.js';
import { isPastSeriesEnd } from './splitChainResolution.js';
import type { TrashGoogleEffect } from './trashGoogleEffect.js';
import { hasAtLeastOne } from './typeUtils.js';

type ProviderFactory = (integration: CalendarIntegrationInterface, userId: string) => CalendarProvider;

// Tracks entity IDs with a GCal creation in-flight. When a second `create` op arrives for the
// same entity (e.g. from a parallel flush batch), the duplicate is skipped rather than racing
// through the DB re-read guard's TOCTOU window.
// Exported for test cleanup only.
export const gcalCreationInFlight = new Set<string>();

/** Resolved calendar context for push-back: decrypted integration, sync config, provider, and timezone. */
export interface PushContext {
    integration: CalendarIntegrationInterface;
    config: CalendarSyncConfigInterface;
    provider: CalendarProvider;
    timeZone: string;
}

/**
 * Wraps a GCal create call with the deterministic-id idempotency contract: if Google rejects
 * with 409 (the supplied id is already on Google's side from a prior push that crashed before
 * we could write the link locally), treat it as success and return `relinkResult` — we can trust
 * the event is ours because we generated the id ourselves. `relinkResult` carries only the
 * deterministic id (no htmlLink for item creates): the insert response is unavailable on 409 and
 * we deliberately avoid an extra events.get on this rare retry path.
 */
async function createOr409Relink<T>(integrationId: string, deterministicId: string, doInsert: () => Promise<T>, relinkResult: T): Promise<T> {
    try {
        return await withAuthFailureHandling(integrationId, doInsert);
    } catch (err) {
        if (isDuplicateIdError(err)) {
            console.log(`[gcal-pushback] GCal event ${deterministicId} already exists (409) — relinking`);
            return relinkResult;
        }
        throw err;
    }
}

/** Identifiers linking an entity to its calendar source — avoids threading 4+ args through helpers. */
interface CalendarLink {
    integrationId: string | undefined;
    configId: string | undefined;
}

/**
 * Identifies the entity whose stale link should be healed when `resolvePushContext` falls back to
 * the user's default integration. Threaded through every callsite that holds an entity in hand —
 * the heal rewrites `calendarIntegrationId`/`calendarSyncConfigId` on the row in place and records
 * an op so other devices converge.
 */
interface HealContext {
    entityType: 'item' | 'routine';
    entityId: string;
}

/**
 * Inspects a server operation and pushes calendar-relevant changes back to Google Calendar.
 * Called fire-and-forget from the sync push handler — errors are logged, not thrown to the caller.
 * Picks up `op.gcalMeta.sendUpdates` (populated by the client's SendUpdatesDialog choice) and
 * threads it through to the provider call; absent → defaults to `'none'`. Resolves to the ops the
 * push recorded server-side (the post-create link stamp) for the caller to fan out — see
 * `recordedOpsOf`.
 */
export async function maybePushToGCal(op: OperationInterface, buildProvider: ProviderFactory): Promise<OperationInterface[]> {
    // OperationInterface.snapshot is a union of all entity types — TypeScript cannot narrow it
    // via entityType since it's not a discriminated union. The casts below are safe because
    // the entityType check guarantees the snapshot shape.
    console.log(`[gcal-pushback] op=${op.opType} entityType=${op.entityType} entityId=${op.entityId} opId=${op._id} ts=${op.ts}`);
    const sendUpdates = op.gcalMeta?.sendUpdates ?? 'none';
    // Item-delete ops travel snapshot:null over the wire. `applyOpToStoredRow` fills the
    // snapshot from the pre-delete row before this fires, so we can read calendarEventId /
    // routineId here. We must NOT route delete ops through `handleItemPush` — that branches on
    // `snapshot.status`, which for a hydrated delete is whatever the item's status was *before*
    // it was hard-deleted (often 'calendar'), so it would push an update for a row that no
    // longer exists.
    if (op.entityType === 'item' && op.opType === 'delete') {
        const deleteSnapshot = op.snapshot as ItemInterface | null;
        const outcome = await captureFailedOutcome(`GCal cleanup for deleted item ${op.entityId}`, () =>
            handleItemDelete(deleteSnapshot, op.user, buildProvider),
        );
        await surfacePushFailure(op, outcome);
        return [];
    }
    // Calendar → active-status transition (nextAction/somedayMaybe/waitingFor/inbox). The update
    // snapshot itself carries no GCal linkage anymore (the status matrix stripped it), so the
    // pre-update row rides on the op as `detachedCalendar` — remove its GCal presence and stop:
    // the new status has no calendar representation left to push.
    const detachedCalendar = op.detachedCalendar;
    if (op.entityType === 'item' && detachedCalendar) {
        const outcome = await captureFailedOutcome(`GCal removal for detached item ${op.entityId}`, () =>
            removeItemGCalPresence(detachedCalendar, op.user, buildProvider),
        );
        await surfacePushFailure(op, outcome);
        return [];
    }
    if (leavesGoogleUntouched(op)) {
        console.log('[gcal-pushback] trash that keeps the Google event — nothing pushed', { entityId: op.entityId, opId: op._id });
        return [];
    }
    if (op.entityType === 'item' && op.snapshot) {
        const outcome = await handleItemPush(op.snapshot as ItemInterface, op.user, buildProvider, sendUpdates);
        await surfacePushFailure(op, outcome);
        return recordedOpsOf(outcome);
    }
    if (op.entityType === 'routine' && op.snapshot) {
        const outcome = await handleRoutinePush(op.snapshot as RoutineInterface, op.user, op.opType, op._id, op.ts, buildProvider);
        await surfacePushFailure(op, outcome);
        return recordedOpsOf(outcome);
    }
    return [];
}

/**
 * A trash op that must not touch Google: an edit of an already-trashed row (only the move into
 * trash removes anything), or a missed routine occurrence (`gcalMeta.keepGoogleEvent`), which
 * Google keeps as history. The flag is honoured for routine occurrences only — a standalone
 * event left live would revive its trashed row on the next inbound sync and free its event id
 * for another row to claim.
 */
function leavesGoogleUntouched(op: OperationInterface) {
    const snapshot = op.entityType === 'item' ? (op.snapshot as ItemInterface | null) : null;
    if (snapshot?.status !== 'trash') {
        return false;
    }
    const isRoutineOccurrence = snapshot.routineId !== undefined && snapshot.calendarEventId === undefined;
    return op.rowAlreadyTrash === true || (op.gcalMeta?.keepGoogleEvent === true && isRoutineOccurrence);
}

/**
 * The ops a push recorded on the server's behalf — today the link stamp after a Google create
 * (`stampItemCalendarLink` / the routine equivalent). The caller must fan them out to every
 * device, the originating one included: until it pulls the link, its next edit of the entity
 * ships a snapshot without it (see `carryForwardOntoItemOp` for the server-side guard).
 */
export function recordedOpsOf(outcome: PushOutcome | undefined): OperationInterface[] {
    return [outcome?.recordedOp, outcome?.followUpOp].filter((op): op is OperationInterface => op !== undefined);
}

/**
 * Marks the driving op `syncFailed` when its GCal push failed so the failure lands in the
 * SyncIssuesPanel with the right remediation. The raw provider error is categorized via
 * `categorizeGCalError` (same convention as rsvpReplay): invalid_grant → scope_missing (retryable
 * once the user has reconnected in Settings), 404/410/plain 403 → terminal (Dismiss-only),
 * rate-limit 403/unknown/network → transient_exhausted (Retry, which re-fires the idempotent push
 * via `maybePushToGCal`). No retry loop runs here — the first throw is surfaced.
 */
export async function surfacePushFailure(op: OperationInterface, outcome: PushOutcome | undefined): Promise<void> {
    if (outcome?.status !== 'failed') {
        return;
    }
    await markOpFailed(op._id, categorizeGCalError(outcome.failureError), outcome.failureDetail ?? 'GCal push failed');
}

/**
 * Runs one GCal-mutating push helper and converts a throw into a `failed` PushOutcome instead of
 * letting it escape to the fire-and-forget catch in `notifyChange` (console-only). Every branch of
 * `maybePushToGCal` / `handleItemPush` / `handleRoutinePush` funnels through this so transient
 * provider failures — rate limits, 5xx, network blips — land on the driving op as a retryable
 * SyncIssuesPanel row rather than leaving Google silently stale (a 9-item burst-trash once dropped
 * 2 of its 9 instance-cancellation PATCHes to a rate limit with zero visibility).
 *
 * Helpers that only mutate GCal (no create bookkeeping) resolve to `undefined` on success/skip —
 * only the create paths mint their own non-failed outcomes.
 */
async function captureFailedOutcome(pushDescription: string, push: () => Promise<PushOutcome | undefined>): Promise<PushOutcome | undefined> {
    try {
        return await push();
    } catch (err) {
        console.error(`[calendar-pushback] ${pushDescription} failed:`, err);
        return { status: 'failed', failureDetail: err instanceof Error ? err.message : 'unknown error', failureError: err };
    }
}

/**
 * GCal-side cleanup when an item is hard-deleted (via `opType: 'delete'`, not a `status: 'trash'`
 * update). Delegates the shape handling to `removeItemGCalPresence`.
 *
 * Snapshot:null reaches here only when the row was already gone at hydration time (concurrent
 * delete from another device). No way to recover GCal state in that case — just no-op.
 */
async function handleItemDelete(snapshot: ItemInterface | null, userId: string, buildProvider: ProviderFactory): Promise<PushOutcome | undefined> {
    if (!snapshot) {
        return;
    }
    return await removeItemGCalPresence(snapshot, userId, buildProvider);
}

/**
 * Removes an item's Google Calendar presence given its last calendar-linked snapshot. Shared by
 * two callers whose snapshots describe a row state that no longer exists in the items collection:
 *  - `handleItemDelete` — hard delete; the row is gone.
 *  - the `detachedCalendar` branch of `maybePushToGCal` — the row still exists but was just
 *    rewritten to an active non-calendar status, so its GCal event must be trashed.
 * Same three shapes either way: linked standalone item → delete the event; routine-generated
 * instance → cancel that single occurrence on the master; no linkage → no-op.
 */
async function removeItemGCalPresence(snapshot: ItemInterface, userId: string, buildProvider: ProviderFactory): Promise<PushOutcome | undefined> {
    // Disconnect-with-keep renamed the live linkage to lastKnown* — there is no live GCal event
    // to remove. Defensive: today `calendarEventId` is always absent alongside lastKnown* (the
    // rename invariant), but deleting by a stale id after a relink would hit the wrong event.
    if (snapshot.lastKnownCalendarEventId) {
        console.debug(`[debug-gcal-sync][pushback] skipping GCal removal — disconnect-kept item | itemId=${snapshot._id}`);
        return;
    }
    if (snapshot.calendarEventId) {
        // Same defense as pushExistingItemToGCal: if this id is a routine's MASTER recurring event,
        // deleting it would wipe the entire series for all attendees. ANY owning routine counts —
        // active or a split's retired capped base (whose master still holds past occurrences) —
        // because series deletion is owned by routine deletion (pushRoutineDeletion), never by
        // removing a duplicate item.
        const routinesOnMaster = await findRoutinesOnMasterEvent(snapshot.calendarEventId, userId);
        if (hasAtLeastOne(routinesOnMaster)) {
            console.log(`[gcal-pushback] removed/detached item ${snapshot._id} targets recurring master ${snapshot.calendarEventId} — skipping series delete`);
            return;
        }
        const link: CalendarLink = { integrationId: snapshot.calendarIntegrationId, configId: snapshot.calendarSyncConfigId };
        // The row is either hard-deleted or rewritten without its GCal linkage by the time
        // pushback runs, so heal has nothing valid to write back. Skip the heal context — the
        // fallback inside resolvePushContext still kicks in.
        const ctx = await resolvePushContext(link, userId, buildProvider);
        if (!ctx) {
            return;
        }
        console.log(`[gcal-pushback] deleting GCal event for removed/detached item | eventId=${snapshot.calendarEventId} itemId=${snapshot._id}`);
        await withAuthFailureHandling(ctx.integration._id, () => ctx.provider.deleteEvent(ctx.config.calendarId, snapshot.calendarEventId as string));
        return;
    }
    if (snapshot.routineId && snapshot.timeStart) {
        return await pushRoutineInstanceCancellation(snapshot, userId, buildProvider, { skipStamp: true });
    }
    return;
}

// ── Item push-back ───────────────────────────────────────────────────────────

/**
 * Status-dispatched push of one item snapshot. Exported for the repair sweeps in
 * `routes/calendar.ts`, which push rows they just relinked through the same guards as a live op.
 */
export async function handleItemPush(
    snapshot: ItemInterface,
    userId: string,
    buildProvider: ProviderFactory,
    sendUpdates: 'all' | 'none',
): Promise<PushOutcome | undefined> {
    // This entity was unlinked by disconnect-with-keep and will be relinked by the next inbound
    // pull (strong-key restore via lastKnownCalendarEventId). Don't create a duplicate by pushing now.
    if (snapshot.lastKnownCalendarEventId) {
        console.debug(
            `[debug-gcal-sync][pushback] skipping item — awaiting reconnect relink | itemId=${snapshot._id} lastKnownEventId=${snapshot.lastKnownCalendarEventId}`,
        );
        return undefined;
    }
    if (snapshot.calendarEventId) {
        return await captureFailedOutcome(`event update for item ${snapshot._id}`, () => pushExistingItemToGCal(snapshot, userId, buildProvider, sendUpdates));
    }
    // Routine-generated instance trashed locally → cancel that single GCal occurrence.
    // The item op carries `routineId` + `timeStart`; the master event lives on the routine.
    // Mirrors the `skipped` routineException the client just wrote (matrix A4).
    // `done` is intentionally GTD-local — the GCal occurrence must remain (matrix A8); otherwise
    // the GCal echo round-trips a `deleted` exception back and the app-side item flips to `trash`.
    if (snapshot.routineId && snapshot.status === 'trash') {
        return await captureFailedOutcome(`instance cancellation for item ${snapshot._id}`, () =>
            pushRoutineInstanceCancellation(snapshot, userId, buildProvider),
        );
    }
    // Routine-generated calendar items carry routineId but no calendarEventId — their GCal
    // presence is the routine's master recurring event. Per-instance edits push a single-instance
    // override on that master (matrix A2/A3); marking done applies the ✓-prefix + sage colorId
    // to that instance (matrix A8); reopen clears both back to the master's defaults.
    if (snapshot.routineId && (snapshot.status === 'calendar' || snapshot.status === 'done')) {
        return await captureFailedOutcome(`instance override for item ${snapshot._id}`, () =>
            pushRoutineInstanceOverride(snapshot, userId, buildProvider, sendUpdates),
        );
    }
    if (snapshot.status === 'calendar') {
        // Wrapped even though pushNewItemToGCal converts its own create errors — resolvePushContext
        // (timezone fetch, config lookup) runs before that internal try and can still throw.
        return await captureFailedOutcome(`event creation for item ${snapshot._id}`, () => pushNewItemToGCal(snapshot, userId, buildProvider, sendUpdates));
    }
    return undefined;
}

/**
 * Pushes a per-instance override (time / title / description) to the routine's GCal master
 * recurring event. Used when the user edits a routine-generated calendar item locally, and
 * when marking it done — the latter applies the ✓ title marker + sage colorId on the instance,
 * leaving the master and other occurrences untouched (matrix A8). Reopen (status → 'calendar')
 * clears both: clean title + colorId: null reverts the instance to the master's defaults.
 * No-ops gracefully when the routine isn't linked to GCal yet.
 */
async function pushRoutineInstanceOverride(
    snapshot: ItemInterface,
    userId: string,
    buildProvider: ProviderFactory,
    sendUpdates: 'all' | 'none',
): Promise<PushOutcome | undefined> {
    if (!snapshot.routineId || !snapshot.timeStart || !snapshot._id) {
        return;
    }
    // Defensive: a routine-instance shouldn't carry fromGmail in practice (Google never produces
    // recurring events from Gmail), but routineExceptions can mirror eventType via
    // GCAL_OWNED_ROUTINE_KEYS. The override below patches title/times, which Google rejects (400)
    // on a Gmail-created event, so skip rather than build a color-only instance variant for a
    // path nobody reaches.
    if (snapshot.eventType === 'fromGmail') {
        console.log(`[gcal-pushback] skipping routine-instance override for fromGmail item | itemId=${snapshot._id}`);
        return;
    }
    const routine = await routinesDAO.findByOwnerAndId(snapshot.routineId, userId);
    if (!routine?.calendarEventId) {
        return;
    }
    const originalDate = resolveOriginalDate(routine, snapshot);
    if (isPastSeriesEnd(routine, originalDate)) {
        console.log('[gcal-pushback] skipping instance override past series end', { routineId: routine._id, originalDate });
        return;
    }
    const link: CalendarLink = { integrationId: routine.calendarIntegrationId, configId: routine.calendarSyncConfigId };
    // Heal targets the routine — the routine owns the integration link for all generated items.
    const ctx = await resolvePushContext(link, userId, buildProvider, { entityType: 'routine', entityId: routine._id });
    if (!ctx) {
        return;
    }
    const { provider, config, timeZone, integration } = ctx;
    const isDone = snapshot.status === 'done';
    const calendarEventId = routine.calendarEventId;
    // Server-side gate: only forward `attendees` when the snapshot's list actually diverges from
    // the routine master's list. `buildCalendarItem` mirrors master attendees onto every generated
    // item, so a title-only edit on a routine instance would otherwise carry attendees identical
    // to the master — forwarding them would silently fork the occurrence per RFC 5545 (the
    // detach-warning client dialog only fires on actual membership changes; the server must be
    // the gate of last resort for non-attendee edits and replayed legacy ops).
    // `attendeesEqual` canonicalizes shape + sort order so key-order drift between the master
    // mirror and the item snapshot doesn't trigger a false-positive divergence.
    const attendeesDiverge = !attendeesEqual(routine.attendees, snapshot.attendees);
    console.log(
        `[gcal-pushback] overriding routine instance | routineId=${snapshot.routineId} eventId=${calendarEventId} originalDate=${originalDate} status=${snapshot.status} attendeesDiverge=${attendeesDiverge}`,
    );
    await withAuthFailureHandling(integration._id, () =>
        provider.updateRecurringInstance(
            calendarEventId,
            originalDate,
            {
                title: isDone ? applyDoneMarker(snapshot.title) : snapshot.title,
                ...(snapshot.timeStart ? { timeStart: snapshot.timeStart } : {}),
                ...(snapshot.timeEnd ? { timeEnd: snapshot.timeEnd } : {}),
                description: snapshot.notes != null ? markdownToHtml(snapshot.notes) : '',
                colorId: isDone ? DONE_COLOR_ID : null,
                // allDay drives {date} vs {dateTime} serialization. attendees forwarding is the
                // explicit "detach this occurrence" gesture (RFC 5545: per-instance attendee list
                // severs inheritance from the master). Gated by the JSON-equality diff above so a
                // title/time/notes edit on a routine instance does NOT silently fork attendees.
                ...(snapshot.allDay !== undefined ? { allDay: snapshot.allDay } : {}),
                ...(attendeesDiverge ? { attendees: snapshot.attendees } : {}),
            },
            config.calendarId,
            timeZone,
            // Patch the known GCal instance directly when the item carries its `calendarInstanceEventId`
            // (set by buildCalendarItem on linked routines). This skips the date-window `events.instances`
            // lookup, which silently misses already-modified instances — the cause of routine-item `done`
            // markers never reaching GCal. Absent (legacy items) → provider falls back to the date lookup.
            { sendUpdates, ...(snapshot.calendarInstanceEventId ? { instanceEventId: snapshot.calendarInstanceEventId } : {}) },
        ),
    );
    await stampItemLastPushed(userId, snapshot._id);
    return;
}

/**
 * Cancels the single GCal occurrence that corresponds to a routine-generated item trashed or
 * completed locally. Mirrors `pushRoutineInstanceOverride` structurally — resolves routine,
 * context, and original rrule date, then calls `provider.cancelRecurringInstance`.
 *
 * Skips when the routine is paused: the same batch carries a routine-pause op that caps the
 * master with UNTIL, making per-instance cancellation patches redundant. Skipping also avoids
 * a race we observed in production where N parallel cancellations against the just-capped
 * master caused GCal to drop UNTIL from the master's recurrence.
 *
 * No-ops gracefully when the routine isn't linked to GCal yet or the item lacks a timeStart.
 */
async function pushRoutineInstanceCancellation(
    snapshot: ItemInterface,
    userId: string,
    buildProvider: ProviderFactory,
    opts: { skipStamp?: boolean } = {},
): Promise<PushOutcome | undefined> {
    if (!snapshot.routineId || !snapshot.timeStart || !snapshot._id) {
        return;
    }
    // See pushRoutineInstanceOverride for the fromGmail rationale.
    if (snapshot.eventType === 'fromGmail') {
        console.log(`[gcal-pushback] skipping routine-instance cancellation for fromGmail item | itemId=${snapshot._id}`);
        return;
    }
    const routine = await routinesDAO.findByOwnerAndId(snapshot.routineId, userId);
    if (!routine?.calendarEventId) {
        return;
    }
    if (!routine.active) {
        return;
    }
    const originalDate = resolveOriginalDate(routine, snapshot);
    if (isDroppedFromSchedule(routine, originalDate)) {
        console.log('[gcal-pushback] skipping instance cancellation for a date the schedule no longer produces', { routineId: routine._id, originalDate });
        return;
    }
    const link: CalendarLink = { integrationId: routine.calendarIntegrationId, configId: routine.calendarSyncConfigId };
    // Heal targets the routine — see pushRoutineInstanceOverride.
    const ctx = await resolvePushContext(link, userId, buildProvider, { entityType: 'routine', entityId: routine._id });
    if (!ctx) {
        return;
    }
    const { provider, config, integration } = ctx;
    const calendarEventId = routine.calendarEventId;
    console.log(
        `[gcal-pushback] cancelling routine instance | routineId=${snapshot.routineId} eventId=${calendarEventId} originalDate=${originalDate} status=${snapshot.status}`,
    );
    await withAuthFailureHandling(integration._id, () =>
        // Patch the known GCal instance directly when available — see pushRoutineInstanceOverride.
        provider.cancelRecurringInstance(
            calendarEventId,
            originalDate,
            config.calendarId,
            snapshot.calendarInstanceEventId ? { instanceEventId: snapshot.calendarInstanceEventId } : undefined,
        ),
    );
    // Skip stamping when the caller is `removeItemGCalPresence` — the item row is either already
    // hard-deleted (the `updateOne` would silently no-op) or freshly rewritten to a non-calendar
    // status (stamping `lastPushedToGCalTs` would smear GCal residue onto e.g. a nextAction row).
    if (!opts.skipStamp) {
        await stampItemLastPushed(userId, snapshot._id);
    }
    return;
}

/**
 * What trashing `item` (its pre-trash row) will do in Google Calendar — for the API caller to tell
 * the user. Runs the trash path's own guards so the two cannot drift: a disconnect-kept row and
 * a row pointing at a routine's master pushes nothing; an occurrence needs an active, linked
 * routine that still produces its date, and no Gmail-created event; the integration must be
 * active (otherwise `googleSyncPaused`, since the push is dropped). An integration row that is
 * gone reads as no effect — the heal fallback may or may not find another one.
 */
export async function predictTrashGoogleEffect(item: ItemInterface, userId: string) {
    if (item.lastKnownCalendarEventId) {
        return undefined;
    }
    if (item.calendarEventId) {
        const isMasterLinked = hasAtLeastOne(await findRoutinesOnMasterEvent(item.calendarEventId, userId));
        return isMasterLinked ? undefined : effectUnlessPaused('eventDeleted', item.calendarIntegrationId, userId);
    }
    const routine = await cancellableOccurrenceRoutine(item, userId);
    return routine ? effectUnlessPaused('occurrenceCancelled', routine.calendarIntegrationId, userId) : undefined;
}

/** The routine whose Google instance `pushRoutineInstanceCancellation` would cancel for this item, if any. */
async function cancellableOccurrenceRoutine(item: ItemInterface, userId: string) {
    if (!item.routineId || !item.timeStart || item.eventType === 'fromGmail') {
        return null;
    }
    const routine = await routinesDAO.findByOwnerAndId(item.routineId, userId);
    if (!routine?.calendarEventId || !routine.active || isDroppedFromSchedule(routine, resolveOriginalDate(routine, item))) {
        return null;
    }
    return routine;
}

async function effectUnlessPaused(effect: TrashGoogleEffect, integrationId: string | undefined, userId: string) {
    // Only the status is needed: a plain owner-scoped read keeps the OAuth credentials encrypted.
    const integration = integrationId ? await calendarIntegrationsDAO.findOne({ _id: integrationId, user: userId }, { projection: { status: 1 } }) : null;
    if (!integration) {
        return undefined;
    }
    return integrationStatus(integration) === 'active' ? effect : 'googleSyncPaused';
}

/**
 * True when the routine's current rule no longer produces an occurrence on `date` — past its end,
 * or off-pattern after a rule edit (DAILY → weekly). Google has no such instance on the updated
 * master, so a cancellation would be a doomed call; a schedule edit drops many dates at once.
 * A malformed rule, a routine without a startDate, or a date before it reads as "still produced"
 * so the push goes ahead as before.
 */
function isDroppedFromSchedule(routine: RoutineInterface, date: string): boolean {
    if (isPastSeriesEnd(routine, date)) {
        return true;
    }
    // Only an explicit startDate anchors the rule the way Google's DTSTART does. A createdTs anchor
    // can postdate the series' real start, or sit on another weekday than a BYDAY-less weekly
    // master — trusting it would skip cancellations Google still needs. Same before the anchor.
    if (!routine.startDate || date < routine.startDate) {
        return false;
    }
    try {
        return !routineGeneratesOccurrenceOnDate(routine, date);
    } catch {
        return false;
    }
}

/**
 * Returns the rrule occurrence date this item was originally generated for.
 * For an un-moved item, `timeStart` still matches the rrule date — use that.
 * For an already-moved item, `timeStart` is the *new* date, so the rrule date only lives
 * on the routine's `modified` exception. Look it up by `itemId` or by its moved start time, and
 * fall back to `timeStart` if no exception exists yet (first-ever override).
 */
function resolveOriginalDate(routine: RoutineInterface, snapshot: ItemInterface): string {
    // In-app moves carry the item id and win; moves made in Google never do, so those are matched by
    // their verbatim new start time — the same pin the regeneration and the client planner use.
    const modified = (routine.routineExceptions ?? []).filter((e) => e.type === 'modified');
    const existing =
        modified.find((e) => e.itemId === snapshot._id) ?? modified.find((e) => typeof e.newTimeStart === 'string' && e.newTimeStart === snapshot.timeStart);
    if (existing) {
        return existing.date;
    }
    return dayjs(snapshot.timeStart).format('YYYY-MM-DD');
}

/** Pushes edits or deletion of an existing calendar-linked item back to Google Calendar. */
async function pushExistingItemToGCal(
    snapshot: ItemInterface,
    userId: string,
    buildProvider: ProviderFactory,
    sendUpdates: 'all' | 'none',
): Promise<PushOutcome | undefined> {
    const eventId = snapshot.calendarEventId;
    const itemId = snapshot._id;
    if (!eventId || !itemId) {
        return;
    }

    // Defense-in-depth: an item can be left pointing at a routine's MASTER recurring event id (the
    // event was imported as a one-off before its series was recognized as a routine, and predates
    // the absorb-on-import convergence). Patching that id would smear the change — most damagingly
    // the ✓ done marker + sage color — across every occurrence for all attendees, and the trash
    // branch would delete the entire series. Reroute done/open edits to a single-instance override
    // on the item's own occurrence; never touch the master.
    const routinesOnMaster = await findRoutinesOnMasterEvent(eventId, userId);
    if (hasAtLeastOne(routinesOnMaster)) {
        await rerouteMasterLinkedItemPush(snapshot, routinesOnMaster, userId, buildProvider, sendUpdates);
        return;
    }

    const link: CalendarLink = { integrationId: snapshot.calendarIntegrationId, configId: snapshot.calendarSyncConfigId };
    const ctx = await resolvePushContext(link, userId, buildProvider, { entityType: 'item', entityId: itemId });
    if (!ctx) {
        return;
    }

    const { provider, config, timeZone, integration } = ctx;

    if (snapshot.status === 'trash') {
        console.log(`[gcal-pushback] deleting GCal event | eventId=${eventId} itemId=${itemId}`);
        await withAuthFailureHandling(integration._id, () => provider.deleteEvent(config.calendarId, eventId));
        await stampItemLastPushed(userId, itemId);
        return;
    }

    if (snapshot.eventType === 'fromGmail') {
        await pushFromGmailDoneColor(snapshot, ctx, sendUpdates);
        await stampItemLastPushed(userId, itemId);
        return;
    }

    // Done items keep their GCal event but signal completion via a leading "✓ " title marker and
    // a sage colorId. The stored title stays clean — the marker lives only in GCal. Reopen
    // (status → 'calendar') is handled by the generic-update branch below, which sends a clean
    // title and colorId: null to revert both.
    if (snapshot.status === 'done') {
        console.log(`[gcal-pushback] marking GCal event done | eventId=${eventId} itemId=${itemId}`);
        await withAuthFailureHandling(integration._id, () =>
            provider.updateEvent(
                config.calendarId,
                eventId,
                {
                    title: applyDoneMarker(snapshot.title),
                    ...(snapshot.timeStart ? { timeStart: snapshot.timeStart } : {}),
                    ...(snapshot.timeEnd ? { timeEnd: snapshot.timeEnd } : {}),
                    description: snapshot.notes != null ? markdownToHtml(snapshot.notes) : '',
                    colorId: DONE_COLOR_ID,
                    // allDay/attendees forwarded so the done-marker patch preserves them and
                    // GCal interprets timeStart/timeEnd correctly when the item is all-day.
                    ...(snapshot.allDay !== undefined ? { allDay: snapshot.allDay } : {}),
                    ...(snapshot.attendees !== undefined ? { attendees: snapshot.attendees } : {}),
                },
                timeZone,
                { sendUpdates },
            ),
        );
        const htmlForSync = snapshot.notes != null ? markdownToHtml(snapshot.notes) : undefined;
        await stampItemLastPushed(userId, itemId, htmlForSync);
        return;
    }

    console.log(`[gcal-pushback] updating existing item | eventId=${eventId} itemId=${snapshot._id} status=${snapshot.status}`);
    // colorId: null clears any prior done-marker color (sage) so a reopened item reverts to the
    // calendar's default color. Idempotent for items that never carried a colorId.
    await withAuthFailureHandling(integration._id, () =>
        provider.updateEvent(
            config.calendarId,
            eventId,
            {
                title: snapshot.title,
                ...(snapshot.timeStart ? { timeStart: snapshot.timeStart } : {}),
                ...(snapshot.timeEnd ? { timeEnd: snapshot.timeEnd } : {}),
                description: snapshot.notes != null ? markdownToHtml(snapshot.notes) : '',
                colorId: null,
                // allDay drives {date} vs {dateTime} serialization in the provider; attendees is the
                // pushable local-write into the otherwise GCal-owned set.
                ...(snapshot.allDay !== undefined ? { allDay: snapshot.allDay } : {}),
                ...(snapshot.attendees !== undefined ? { attendees: snapshot.attendees } : {}),
            },
            timeZone,
            { sendUpdates },
        ),
    );
    const htmlForSync = snapshot.notes != null ? markdownToHtml(snapshot.notes) : undefined;
    await stampItemLastPushed(userId, itemId, htmlForSync);
    return;
}

/**
 * Done marker for an event Google auto-created from Gmail. The API rejects any patch touching its
 * summary, times or description (400), but accepts colorId — so the marker is the sage color alone,
 * with no ✓ title prefix, and every other status clears it. Title/notes edits stay local.
 */
async function pushFromGmailDoneColor(snapshot: ItemInterface, ctx: PushContext, sendUpdates: 'all' | 'none'): Promise<void> {
    const eventId = snapshot.calendarEventId;
    if (!eventId) {
        return;
    }
    const colorId = snapshot.status === 'done' ? DONE_COLOR_ID : null;
    console.log('[gcal-pushback] setting fromGmail event color', { eventId, itemId: snapshot._id, status: snapshot.status });
    await withAuthFailureHandling(ctx.integration._id, () =>
        ctx.provider.updateEvent(ctx.config.calendarId, eventId, { colorId }, ctx.timeZone, { sendUpdates }),
    );
}

/**
 * Routines whose GCal master series id matches the given event id. User-scoped, deliberately NOT
 * integration-scoped: stale integration ids after a disconnect/reconnect must not defeat the
 * master guards. May legitimately hold several rows — a "this and all following" split keeps the
 * capped base and its successor(s) on the same bare id.
 */
async function findRoutinesOnMasterEvent(eventId: string, userId: string): Promise<RoutineInterface[]> {
    return await routinesDAO.findArray({ user: userId, calendarEventId: normalizeMasterEventId(eventId) });
}

/**
 * The routine a master-linked item push should be rerouted onto: the ACTIVE routine on the series.
 * A split's capped base legitimately shares the bare id, but its retired segment must not supply
 * the push context or exception lookup — its capped rrule would make the instance-window lookup
 * come up empty and silently drop the push. When two integrations each hold an active routine on
 * the same shared meeting, prefer the item's own integration; then the most recently updated.
 */
function pickLiveRerouteTarget(routinesOnMaster: RoutineInterface[], itemIntegrationId: string | undefined): RoutineInterface | undefined {
    const activeByRecency = routinesOnMaster.filter((routine) => routine.active).sort((a, b) => b.updatedTs.localeCompare(a.updatedTs));
    return activeByRecency.find((routine) => routine.calendarIntegrationId === itemIntegrationId) ?? activeByRecency[0];
}

/**
 * Handles a push for an item whose `calendarEventId` turned out to be a routine's MASTER recurring
 * event. Done/open edits become a single-instance override for the item's own occurrence date
 * (`pushRoutineInstanceOverride` resolves the routine via the injected `routineId`); anything else
 * — notably trash, whose normal branch would delete the whole series, or a series with no live
 * routine to reroute onto — is skipped with a log. The master itself is never patched or deleted.
 */
async function rerouteMasterLinkedItemPush(
    snapshot: ItemInterface,
    routinesOnMaster: RoutineInterface[],
    userId: string,
    buildProvider: ProviderFactory,
    sendUpdates: 'all' | 'none',
): Promise<void> {
    const target = pickLiveRerouteTarget(routinesOnMaster, snapshot.calendarIntegrationId);
    const isInstancePatchable = (snapshot.status === 'done' || snapshot.status === 'calendar') && Boolean(snapshot.timeStart);
    if (!target || !isInstancePatchable) {
        console.log(
            `[gcal-pushback] item ${snapshot._id} targets recurring master ${snapshot.calendarEventId} (status=${snapshot.status}) — skipping master patch`,
        );
        return;
    }
    console.log(
        `[gcal-pushback] item ${snapshot._id} targets recurring master ${snapshot.calendarEventId} — rerouting to instance override | routineId=${target._id}`,
    );
    // The duplicate's `attendees` were captured at import time and are never refreshed again
    // (master ids route to the routine import path, so updateExistingCalendarItem skips this row).
    // A single RSVP since import would read as divergence in pushRoutineInstanceOverride's gate and
    // permanently fork this occurrence off the master's attendee list (RFC 5545 per-instance
    // override). Mirror the routine's own list instead so the gate reads "inherit from master".
    const { attendees: _frozenAtImportTime, ...snapshotSansAttendees } = snapshot;
    const rerouted = { ...snapshotSansAttendees, routineId: target._id, ...(target.attendees !== undefined ? { attendees: target.attendees } : {}) };
    await pushRoutineInstanceOverride(rerouted, userId, buildProvider, sendUpdates);
}

/**
 * Outcome of a context-explicit push helper — informs the caller whether GCal-side state changed
 * and surfaces the recorded operation so the caller can include it in any downstream notify
 * fan-out (web push, etc.) without round-tripping the DB.
 */
export type PushOutcome = {
    status: 'created' | 'already-linked' | 'skipped' | 'relinked' | 'failed';
    eventId?: string;
    recordedOp?: OperationInterface;
    /** A second server-recorded op from a create whose row moved on mid-flight (see `pushStateReachedDuringCreate`). */
    followUpOp?: OperationInterface;
    /** Present when status === 'failed' — capped error summary for the op row / SyncIssuesPanel. */
    failureDetail?: string;
    /** Raw provider error when status === 'failed' — categorized by the caller into an OpFailureReason. */
    failureError?: unknown;
};

/**
 * True when the row's user-visible state no longer matches the snapshot the create was built from:
 * a done / edit / trash / detach op applied while `events.insert` was in flight. Compared on content
 * rather than `updatedTs` because the link stamp itself re-stamps `updatedTs`.
 */
function rowMovedOnDuringCreate(pushed: ItemInterface, row: ItemInterface): boolean {
    return (
        pushed.status !== row.status ||
        pushed.title !== row.title ||
        pushed.timeStart !== row.timeStart ||
        pushed.timeEnd !== row.timeEnd ||
        (pushed.notes ?? '') !== (row.notes ?? '') ||
        Boolean(pushed.allDay) !== Boolean(row.allDay)
    );
}

/**
 * Closes the in-flight window of a create: an op that applied while `events.insert` was running
 * found a row with no link, so its own pushback matched no branch (done/edit) or was skipped by
 * the in-flight guard — Google holds the create-time state and nothing would ever re-push it (the
 * stamp's `lastPushedToGCalTs` even hides the row from the missed-push sweep). Once the row is
 * linked, push its CURRENT state through the ordinary linked-item paths: done → ✓ marker, edit →
 * update, trash → delete; a detach status means the event must go again and the link we just
 * stamped onto a non-calendar row must come off. A failure surfaces on the driving create op, and
 * its Retry re-enters through the `already-linked` branch, which runs this again.
 */
async function pushStateReachedDuringCreate(
    pushed: ItemInterface,
    linkedRow: ItemInterface,
    userId: string,
    ctx: PushContext,
    sendUpdates: 'all' | 'none',
): Promise<PushOutcome | undefined> {
    if (!rowMovedOnDuringCreate(pushed, linkedRow)) {
        return undefined;
    }
    console.log(`[gcal-pushback] row moved on while its create was in flight — pushing current state | itemId=${linkedRow._id} status=${linkedRow.status}`);
    return await pushCurrentStateOfJustLinkedRow(linkedRow, userId, ctx, sendUpdates);
}

/**
 * The follow-up of a create op that finds its row linked already (a duplicate create, or a Sync
 * issues Retry). Besides a row that moved on from the op's snapshot, it catches a row Google never
 * caught up with: a relinked event whose catch-up push failed has the same content as the retried
 * snapshot, and only its anchors say that nothing reached Google.
 */
async function pushStateBehindOnGoogle(pushed: ItemInterface, linkedRow: ItemInterface, userId: string, ctx: PushContext, sendUpdates: 'all' | 'none') {
    if (!rowMovedOnDuringCreate(pushed, linkedRow) && !isMissedPush(linkedRow)) {
        return undefined;
    }
    console.log('[gcal-pushback] linked row is ahead of its Google event — pushing current state', { itemId: linkedRow._id, status: linkedRow.status });
    return await pushCurrentStateOfJustLinkedRow(linkedRow, userId, ctx, sendUpdates);
}

/**
 * A create that collided with its own deterministic id (409) found an event an EARLIER attempt
 * left on Google — one whose answer never arrived (timed out, connection lost) or whose link stamp
 * failed. That event holds what the row said then, and the snapshot of this push never reached
 * Google (the insert was refused), so comparing the two tells nothing: push the row's current state.
 */
async function bringRelinkedEventUpToDate(linkedRow: ItemInterface, userId: string, ctx: PushContext, sendUpdates: 'all' | 'none') {
    console.log('[gcal-pushback] relinked an event an earlier create left behind — pushing current state', { itemId: linkedRow._id, status: linkedRow.status });
    return await pushCurrentStateOfJustLinkedRow(linkedRow, userId, ctx, sendUpdates);
}

/** The ordinary linked-item push for a row whose link was stamped a moment ago; a row that left the calendar meanwhile loses the event and the link. */
async function pushCurrentStateOfJustLinkedRow(linkedRow: ItemInterface, userId: string, ctx: PushContext, sendUpdates: 'all' | 'none') {
    if (CALENDAR_DETACH_STATUSES.has(linkedRow.status)) {
        return await captureFailedOutcome(`post-create removal for detached item ${linkedRow._id}`, () =>
            removeEventOfRowDetachedDuringCreate(linkedRow, userId, ctx),
        );
    }
    return await handleItemPush(linkedRow, userId, () => ctx.provider, sendUpdates);
}

/** What a create leaves once the link is stamped: the snapshot it sent, the row as stamped, and whether the event was there already. */
interface FinishedCreate {
    pushed: ItemInterface;
    stampedRow: ItemInterface;
    isRelink: boolean;
}

async function followUpOfCreate({ pushed, stampedRow, isRelink }: FinishedCreate, userId: string, ctx: PushContext, sendUpdates: 'all' | 'none') {
    if (isRelink) {
        return await bringRelinkedEventUpToDate(stampedRow, userId, ctx, sendUpdates);
    }
    return await pushStateReachedDuringCreate(pushed, stampedRow, userId, ctx, sendUpdates);
}

/** Deletes the just-created event of a row that left the calendar mid-flight and clears the link the stamp put on it. */
async function removeEventOfRowDetachedDuringCreate(row: ItemInterface, userId: string, ctx: PushContext): Promise<PushOutcome | undefined> {
    if (!row._id || !row.calendarEventId) {
        return undefined;
    }
    await withAuthFailureHandling(ctx.integration._id, () => ctx.provider.deleteEvent(ctx.config.calendarId, row.calendarEventId as string));
    const now = dayjs().toISOString();
    const unlinked = await writeStamped(itemsDAO, {
        filter: { _id: row._id, user: userId },
        unset: ['calendarEventId', 'calendarIntegrationId', 'calendarSyncConfigId', 'htmlLink'],
        clock: now,
    });
    const recordedOp = unlinked
        ? await recordOperation(userId, { entityType: 'item', entityId: row._id, snapshot: unlinked, opType: 'update', now })
        : undefined;
    return { status: 'skipped', ...(recordedOp ? { recordedOp } : {}) };
}

/** Folds a follow-up push into the create outcome: its op rides along, and its failure becomes the create's. */
function withFollowUp(created: PushOutcome, followUp: PushOutcome | undefined): PushOutcome {
    if (!followUp) {
        return created;
    }
    const followUpOp = followUp.recordedOp ? { followUpOp: followUp.recordedOp } : {};
    if (followUp.status !== 'failed') {
        return { ...created, ...followUpOp };
    }
    return {
        ...created,
        ...followUpOp,
        status: 'failed',
        ...(followUp.failureDetail !== undefined ? { failureDetail: followUp.failureDetail } : {}),
        ...(followUp.failureError !== undefined ? { failureError: followUp.failureError } : {}),
    };
}

/** What a link stamp may claim about Google: the push that just created the event, or nothing newer than `rowAsOf`. */
type GoogleEventState = { pushedNotes?: string } | { rowAsOf: string };

/** The item whose link is being stamped, and what its Google event is known to hold. */
interface LinkStampTarget {
    userId: string;
    itemId: string;
    /** Absent: this push created the event, without notes. */
    googleHolds?: GoogleEventState;
}

/**
 * The sync anchors a link stamp writes. A fresh create pushed the row a moment ago: the push time
 * and the notes that went out. A relinked event holds what some EARLIER attempt sent, so the stamp
 * claims no push — only that Google is no newer than the row was before this stamp, which leaves
 * `updatedTs` ahead of the anchor until the catch-up push lands. If that push fails, the Retry
 * (`isBehindOnGoogle`) and the missed-push sweep both still see a row Google has not caught up with.
 */
function anchorsOfLinkStamp(googleHolds: GoogleEventState | undefined, now: string) {
    if (googleHolds && 'rowAsOf' in googleHolds) {
        // Both anchors: the inbound sync takes any event newer than `lastSyncedFromGCalTs`, and without
        // it would write the earlier attempt's state back over the edits made since.
        return { lastPushedToGCalTs: googleHolds.rowAsOf, lastSyncedFromGCalTs: googleHolds.rowAsOf };
    }
    return { lastPushedToGCalTs: now, ...(googleHolds?.pushedNotes !== undefined ? { lastSyncedNotes: googleHolds.pushedNotes } : {}) };
}

/** The Google event an item is now linked to — the three ids plus the deep link when the insert returned one. */
export interface ItemCalendarLink {
    calendarEventId: string;
    calendarIntegrationId: string;
    calendarSyncConfigId: string;
    htmlLink?: string;
}

/**
 * Writes the Google link onto the item after a successful create and records the op other devices
 * learn it from. The server-stamped `updatedTs` makes the link win last-write-wins on every device
 * that has not edited the item since; a device that HAS keeps its newer row, which is why the apply
 * pipeline carries these fields forward (`carryForwardOntoItemOp`) and the client merges
 * them into a newer local row. Exported for the dev seam that stands in for a Google create in e2e.
 * Returns the recorded op, or undefined when the item vanished between the create and the stamp.
 */
export async function stampItemCalendarLink(target: LinkStampTarget, link: ItemCalendarLink): Promise<OperationInterface | undefined> {
    const now = dayjs().toISOString();
    const updated = await writeStamped(itemsDAO, {
        filter: { _id: target.itemId, user: target.userId },
        set: {
            // `htmlLink` rides in the same write (and the same recorded op) as the link ids, so the
            // "Open in Google Calendar" affordance costs no extra op or GCal round-trip.
            ...link,
            // The push time itself, not the stamp: an edit made while the create was in flight leaves
            // `updatedTs` ahead of this anchor, so the missed-push sweep still sees it as unpushed.
            ...anchorsOfLinkStamp(target.googleHolds, now),
        },
        clock: now,
    });
    if (!updated) {
        return undefined;
    }
    return await recordOperation(target.userId, { entityType: 'item', entityId: target.itemId, snapshot: updated, opType: 'update', now });
}

/** Creates a new Google Calendar event for an app-created calendar item. */
async function pushNewItemToGCal(
    snapshot: ItemInterface,
    userId: string,
    buildProvider: ProviderFactory,
    sendUpdates: 'all' | 'none',
): Promise<PushOutcome | undefined> {
    if (!snapshot._id) {
        return undefined;
    }
    // Routine-managed items are represented by the routine's GCal recurring series.
    if (snapshot.routineId) {
        return undefined;
    }
    // Prefer the snapshot's stamped link when present — a cross-account reassign stamps the
    // TARGET calendar's integration/syncConfig ids onto the create-leg snapshot precisely so this
    // push lands on the calendar the user picked, not the target user's default. Unlinked
    // snapshots (a plain app-created calendar item) fall back to the default context as before.
    const ctx = snapshot.calendarIntegrationId
        ? await resolvePushContext({ integrationId: snapshot.calendarIntegrationId, configId: snapshot.calendarSyncConfigId }, userId, buildProvider, {
              entityType: 'item',
              entityId: snapshot._id,
          })
        : await resolveDefaultPushContext(userId, buildProvider);
    if (!ctx) {
        return undefined;
    }
    return await pushItemToGCalWithContext(snapshot, ctx, userId, { sendUpdates });
}

/**
 * Creates a GCal event for the given item using a caller-supplied push context. Used by the
 * `Sync now` backfill path which already has the integration/config/provider in scope and wants
 * to operate on items that don't yet carry a `calendarIntegrationId`. Idempotent: a deterministic
 * id is sent to GCal, and a 409 response is treated as already-linked (we re-use the same id).
 * `options.sendUpdates`: defaults to `'none'`; the backfill path leaves this as default since it
 * mints fresh events, while the live edit path threads the SendUpdatesDialog choice through.
 */
export async function pushItemToGCalWithContext(
    snapshot: ItemInterface,
    ctx: PushContext,
    userId: string,
    options?: { sendUpdates?: 'all' | 'none' },
): Promise<PushOutcome> {
    if (!snapshot.timeStart || !snapshot.timeEnd || !snapshot._id) {
        return { status: 'skipped' };
    }
    // Routine-managed items are represented by the routine's GCal recurring series.
    if (snapshot.routineId) {
        return { status: 'skipped' };
    }
    // Disconnect-with-keep marker — let the next inbound pull strong-key restore the link instead
    // of minting a new GCal event whose id will collide with the original on reconnect.
    if (snapshot.lastKnownCalendarEventId) {
        return { status: 'skipped' };
    }
    // Locally bind narrowed values so they survive into the closure passed to withAuthFailureHandling.
    const { timeStart, timeEnd } = snapshot;

    // Guard against concurrent GCal creation for the same item (e.g. duplicate create ops
    // from back-to-back flush batches). Claim the slot synchronously (before any await) so a
    // second call in the same microtask sees the entry and bails out.
    if (gcalCreationInFlight.has(snapshot._id)) {
        console.log(`[gcal-pushback] item ${snapshot._id} GCal creation already in-flight — skipping`);
        return { status: 'skipped' };
    }
    gcalCreationInFlight.add(snapshot._id);
    try {
        // Re-read from DB: a previous (now-completed) push-back may have already linked this entity.
        const current = await itemsDAO.findByOwnerAndId(snapshot._id, userId);
        if (current?.calendarEventId) {
            console.log(`[gcal-pushback] item ${snapshot._id} already linked to GCal event ${current.calendarEventId} — skipping create`);
            // A retried create (SyncIssues Retry after a failed follow-up) lands here with a row that
            // moved on since; the follow-up below is what brings Google up to date.
            const followUp = await pushStateBehindOnGoogle(snapshot, current, userId, ctx, options?.sendUpdates ?? 'none');
            return withFollowUp({ status: 'already-linked', eventId: current.calendarEventId }, followUp);
        }

        const { provider, config, integration, timeZone } = ctx;
        // Deterministic id: same (item, integration) pair always maps to the same GCal id, so a
        // retry after a partial failure (GCal succeeded, DB write failed) collides on 409 instead
        // of creating a second event.
        const deterministicId = buildDeterministicGCalId(snapshot._id, integration._id);
        console.log(`[gcal-pushback] creating new GCal event | itemId=${snapshot._id} gcalId=${deterministicId}`);
        const sendUpdates = options?.sendUpdates ?? 'none';
        const eventLeftByEarlierCreate: CreatedCalendarEvent = { eventId: deterministicId };
        const createdEvent = await createOr409Relink(
            integration._id,
            deterministicId,
            () =>
                provider.createEvent(
                    config.calendarId,
                    {
                        title: snapshot.title,
                        timeStart,
                        timeEnd,
                        ...(snapshot.notes !== undefined ? { description: markdownToHtml(snapshot.notes) } : {}),
                        // allDay drives the provider's {date} vs {dateTime} serialization. Attendees is
                        // the second local-write into the GCal-owned set (alongside RSVP) — sent verbatim.
                        ...(snapshot.allDay !== undefined ? { allDay: snapshot.allDay } : {}),
                        ...(snapshot.attendees !== undefined ? { attendees: snapshot.attendees } : {}),
                    },
                    timeZone,
                    { id: deterministicId, sendUpdates },
                ),
            eventLeftByEarlierCreate,
        );
        const { eventId: calendarEventId, htmlLink } = createdEvent;
        const isRelink = createdEvent === eventLeftByEarlierCreate;

        const googleHolds: GoogleEventState = isRelink
            ? { rowAsOf: current?.updatedTs ?? snapshot.updatedTs }
            : { ...(snapshot.notes !== undefined ? { pushedNotes: markdownToHtml(snapshot.notes) } : {}) };
        const recordedOp = await stampItemCalendarLink(
            { userId, itemId: snapshot._id, googleHolds },
            { calendarEventId, calendarIntegrationId: integration._id, calendarSyncConfigId: config._id, ...(htmlLink ? { htmlLink } : {}) },
        );
        const created: PushOutcome = { status: 'created', eventId: calendarEventId, ...(recordedOp ? { recordedOp } : {}) };
        const stampedRow = recordedOp?.snapshot as ItemInterface | undefined;
        const followUp = stampedRow ? await followUpOfCreate({ pushed: snapshot, stampedRow, isRelink }, userId, ctx, sendUpdates) : undefined;
        return withFollowUp(created, followUp);
    } catch (err) {
        console.error(`[calendar-pushback] failed to create GCal event for item ${snapshot._id}:`, err);
        // 'failed' (not 'skipped') so the caller can mark the driving op syncFailed — the
        // SyncIssuesPanel then surfaces the categorized remediation; a Retry re-fires this push
        // with the same deterministic event id (idempotent — a half-created event relinks via 409).
        return { status: 'failed', failureDetail: err instanceof Error ? err.message : 'unknown error', failureError: err };
    } finally {
        gcalCreationInFlight.delete(snapshot._id);
    }
}

// ── Routine push-back ────────────────────────────────────────────────────────

async function handleRoutinePush(
    snapshot: RoutineInterface,
    userId: string,
    opType: OpType,
    currentOpId: string,
    currentOpTs: string,
    buildProvider: ProviderFactory,
): Promise<PushOutcome | undefined> {
    if (opType === 'delete') {
        return await captureFailedOutcome(`series deletion for routine ${snapshot._id}`, () => pushRoutineDeletion(snapshot, userId, buildProvider));
    }
    // This routine was unlinked by disconnect-with-keep and will be relinked by the next inbound pull
    // (strong-key restore via lastKnownCalendarEventId). Don't create a duplicate by pushing now.
    if (snapshot.lastKnownCalendarEventId) {
        console.debug(
            `[debug-gcal-sync][pushback] skipping routine — awaiting reconnect relink | routineId=${snapshot._id} lastKnownEventId=${snapshot.lastKnownCalendarEventId}`,
        );
        return undefined;
    }
    // Pushback fires after the op has been inserted and the entity has been upserted. Look up the
    // single newest op strictly before this one in (ts, _id) lex order to compare prior vs current
    // active flag. Strictly-before is critical: back-to-back pause ops (e.g. flush batches with
    // identical snapshots) must not see each other as "prior" — the second one would then think
    // there's no active transition and skip the cap, leaving the first pause un-capped in GCal if
    // it also raced on the same lookup.
    const prior = await readPriorRoutineSnapshot(snapshot._id, userId, currentOpId, currentOpTs);
    const activeTransitioned = prior !== null && prior.active !== snapshot.active;
    if (activeTransitioned && !snapshot.active) {
        return await captureFailedOutcome(`pause cap for routine ${snapshot._id}`, () => pushRoutinePause(snapshot, userId, buildProvider));
    }
    if (activeTransitioned && snapshot.active) {
        // Resume captures its own GCal failure internally so local item regeneration still runs
        // after a failed series push; the captured outcome propagates here for surfacing.
        return await pushRoutineResume(snapshot, userId, buildProvider);
    }
    // A /routines reorder or the generator's `lastGeneratedDate` stamp changes nothing Google shows;
    // pushing the series for it is a pointless write (and, right after a save's push, a rate-limited one).
    if (prior && isGoogleInvisibleRoutineChange(prior, snapshot)) {
        return undefined;
    }
    // Steady-state update (or first-ever push): no active transition — skip GCal mutation entirely
    // if the routine is paused to avoid resurrecting a capped series.
    if (!snapshot.active) {
        return undefined;
    }
    if (snapshot.calendarEventId) {
        return await captureFailedOutcome(`series update for routine ${snapshot._id}`, () => pushExistingRoutineToGCal(snapshot, userId, buildProvider));
    }
    // Wrapped for the same reason as the item-create branch: resolvePushContext runs before
    // pushRoutineToGCalWithContext's internal try and can still throw.
    return await captureFailedOutcome(`series creation for routine ${snapshot._id}`, () => pushNewRoutineToGCal(snapshot, userId, buildProvider));
}

/**
 * Reads the routine's snapshot as of the operation immediately preceding the current push (its
 * `active` flag detects pause/resume; the whole row detects a rank-only reorder).
 * "Preceding" means strictly earlier in (ts, _id) lex order — ops with `ts < currentOpTs`, or the
 * same `ts` but an `_id` that sorts before the current op's `_id`. This ordering:
 *  - makes same-updatedTs collisions from two devices deterministic (the op with the smaller `_id`
 *    is treated as "prior"), and
 *  - makes back-to-back pause ops from one device safe: the second pause op sees the first as prior
 *    (`active=false`) and correctly skips the cap, while the first sees the pre-pause `active=true`
 *    op and fires the cap exactly once.
 * Returns null if this is the routine's first op (no prior op exists).
 */
async function readPriorRoutineSnapshot(routineId: string, userId: string, currentOpId: string, currentOpTs: string): Promise<RoutineInterface | null> {
    const [latest] = await operationsDAO.findArray(
        {
            user: userId,
            entityType: 'routine',
            entityId: routineId,
            $or: [{ ts: { $lt: currentOpTs } }, { ts: currentOpTs, _id: { $lt: currentOpId } }],
        },
        { sort: { ts: -1, _id: -1 }, limit: 1 },
    );
    if (!latest) {
        return null;
    }
    return latest.snapshot as RoutineInterface | null;
}

/**
 * Pause pushback: trash future generated items and cap the GCal master with UNTIL=<yesterday>.
 * Keeps calendarEventId stable so a future resume can patch the same series. Past GCal occurrences
 * remain intact. No-ops gracefully if the routine isn't linked to GCal.
 */
async function pushRoutinePause(snapshot: RoutineInterface, userId: string, buildProvider: ProviderFactory): Promise<PushOutcome | undefined> {
    const now = dayjs().toISOString();
    // Pause only hits the trash branch (`routine.active === false` short-circuits inside
    // regenerateFutureRoutineItems), so the TZ is never read and a missing value is safe here.
    // Pass `undefined` explicitly so the call site reads intentionally rather than "we forgot".
    await regenerateFutureRoutineItems(snapshot, userId, now, undefined);
    if (!snapshot.calendarEventId) {
        return;
    }
    const link: CalendarLink = { integrationId: snapshot.calendarIntegrationId, configId: snapshot.calendarSyncConfigId };
    const ctx = await resolvePushContext(link, userId, buildProvider, { entityType: 'routine', entityId: snapshot._id });
    if (!ctx) {
        return;
    }
    // UNTIL=<today - 1 day>T235959Z: RFC 5545 format (YYYYMMDDTHHMMSSZ, no separators) in UTC.
    const untilDate = `${dayjs().subtract(1, 'day').utc().format('YYYYMMDD')}T235959Z`;
    const calendarEventId = snapshot.calendarEventId;
    console.log(`[gcal-pushback] capping GCal master for routine pause | routineId=${snapshot._id} until=${untilDate}`);
    // A cap failure propagates to handleRoutinePush's captureFailedOutcome wrapper (the local item
    // trash above has already run, so nothing app-side is lost) and surfaces as a retryable op.
    await withAuthFailureHandling(ctx.integration._id, () => ctx.provider.capRecurringEvent(calendarEventId, untilDate, ctx.config.calendarId, ctx.timeZone));
    return;
}

/**
 * Resume pushback: clears the pause's UNTIL by patching the full current rrule back to GCal
 * (events.patch replaces the whole recurrence array), then regenerates future items from the (possibly new) startDate/rrule in the
 * snapshot. When the series push succeeded it first frees the instance ids of trashed occurrences
 * Google shows live again (`releaseOccurrencesLiveInGoogle`), so the regeneration revives them.
 * No-ops gracefully if the routine isn't linked to GCal yet.
 */
async function pushRoutineResume(snapshot: RoutineInterface, userId: string, buildProvider: ProviderFactory): Promise<PushOutcome | undefined> {
    const now = dayjs().toISOString();
    // Captured (not rethrown) so a GCal transient failure doesn't block local item regen below,
    // yet still surfaces on the driving op via handleRoutinePush → surfacePushFailure. A panel
    // Retry (or the next resume-on-save) re-pushes the full current rrule and overwrites any
    // stale UNTIL.
    const seriesPushOutcome = snapshot.calendarEventId
        ? await captureFailedOutcome(`resume series push for routine ${snapshot._id}`, () => pushExistingRoutineToGCal(snapshot, userId, buildProvider))
        : undefined;
    // Re-read after the GCal push: if resolvePushContext healed a stale calendarIntegrationId on
    // the routine row, the in-memory `snapshot` still carries the dead ids. Without this re-read,
    // `regenerateFutureRoutineItems` would stamp the dead ids onto every freshly-inserted item
    // (which copies from `routine.calendarIntegrationId`/`calendarSyncConfigId` per
    // routineItemRegeneration.ts), defeating the point of the heal.
    const refreshed = (await routinesDAO.findByOwnerAndId(snapshot._id, userId)) ?? snapshot;
    // The context gives the calendar TZ for `calendarInstanceEventId` on generated items. Resolution can
    // fail (integration revoked, no config link); when it does we still regenerate, just without the
    // instance id — the backfill script covers those rows later.
    const ctx = await resolveRoutinePushContext(refreshed, userId, buildProvider);
    if (ctx && refreshed.calendarEventId && seriesPushOutcome?.status !== 'failed') {
        await releaseLiveOccurrencesQuietly({ routine: { ...refreshed, calendarEventId: refreshed.calendarEventId }, userId, ctx, now });
    }
    await regenerateFutureRoutineItems(refreshed, userId, now, ctx?.timeZone);
    return seriesPushOutcome;
}

/**
 * The release is a repair on top of the resume, never a reason to fail it: a Google read error leaves
 * the trashed rows as they were (the regeneration then skips those dates, as before the repair existed).
 */
async function releaseLiveOccurrencesQuietly(resume: PushedResume): Promise<void> {
    try {
        await releaseOccurrencesLiveInGoogle(resume);
    } catch (err) {
        console.error('[gcal-pushback] resume could not read the live occurrences; trashed occurrences keep their instance ids', {
            routineId: resume.routine._id,
            err,
        });
    }
}

/** The routine's pushback context, or undefined when it has no Google series or the link cannot be resolved. */
async function resolveRoutinePushContext(snapshot: RoutineInterface, userId: string, buildProvider: ProviderFactory): Promise<PushContext | undefined> {
    if (!snapshot.calendarEventId) {
        return undefined;
    }
    const link: CalendarLink = { integrationId: snapshot.calendarIntegrationId, configId: snapshot.calendarSyncConfigId };
    // Heal the routine here too — the resume path probes for timezone, and if the link is stale
    // the heal also fixes pause+resume's downstream pushes via the same routine row.
    return (await resolvePushContext(link, userId, buildProvider, { entityType: 'routine', entityId: snapshot._id })) ?? undefined;
}

/**
 * Cascades a routine delete: removes the GCal master recurring event (if any) and trashes
 * every generated item — both `calendar`-status occurrences and any still-open (non-done,
 * non-trash) `nextAction`-status item — so nothing keeps pointing at a routine that no longer
 * exists. Each trashed item records its own server-origin update op so other devices converge
 * via the sync pull. The item cascades run before the GCal delete, so a provider failure never
 * blocks them — it propagates to handleRoutinePush's captureFailedOutcome wrapper and surfaces
 * as a retryable op instead of being swallowed.
 *
 * `skipGCalDelete: true` keeps the GCal master event intact — used by the integration-disconnect
 * path, which trashes the routine app-side but leaves the user's Google Calendar untouched.
 */
export async function pushRoutineDeletion(
    snapshot: RoutineInterface,
    userId: string,
    buildProvider: ProviderFactory,
    options: { skipGCalDelete?: boolean } = {},
): Promise<PushOutcome | undefined> {
    await trashGeneratedCalendarItems(snapshot._id, userId);
    await trashGeneratedOpenNextActionItems(snapshot._id, userId);
    if (options.skipGCalDelete) {
        return;
    }
    if (!snapshot.calendarEventId) {
        return;
    }
    const link: CalendarLink = { integrationId: snapshot.calendarIntegrationId, configId: snapshot.calendarSyncConfigId };
    // Routine-delete: row is about to disappear, but the heal write inside resolvePushContext is
    // a no-op against a deleted row — safe to pass the heal context regardless. The fallback
    // resolution is what matters here so the GCal delete actually fires.
    const ctx = await resolvePushContext(link, userId, buildProvider, { entityType: 'routine', entityId: snapshot._id });
    if (!ctx) {
        return;
    }
    const calendarEventId = snapshot.calendarEventId;
    console.log(`[gcal-pushback] deleting GCal recurring event for routine | routineId=${snapshot._id} eventId=${calendarEventId}`);
    await withAuthFailureHandling(ctx.integration._id, () => ctx.provider.deleteRecurringEvent(calendarEventId, ctx.config.calendarId));
    return;
}

/**
 * Moves every item generated by the given routine (status 'calendar') to 'trash' and records
 * an op per item so other devices sync the change. The delete-the-routine action explicitly
 * wins over any concurrent in-flight edits to these items — no last-write-wins guard.
 */
async function trashGeneratedCalendarItems(routineId: string, userId: string): Promise<void> {
    const generated = await itemsDAO.findArray({ user: userId, routineId, status: 'calendar' });
    const withId = generated.filter((i): i is ItemInterface & { _id: string } => !!i._id);
    if (!withId.length) {
        return;
    }
    const now = dayjs().toISOString();
    // Free calendarInstanceEventId on trash so a re-import of this series (the GCal master deletion is
    // best-effort and may fail, leaving the series live) can regenerate occurrences without colliding
    // on the presence-partial (user, calendarInstanceEventId) unique index.
    await writeManyStamped(itemsDAO, {
        filter: { user: userId, routineId, status: 'calendar' },
        set: { status: 'trash' },
        unset: ['calendarInstanceEventId'],
        clock: now,
    });
    await recordTrashOps(
        userId,
        withId.map((item) => item._id),
        now,
    );
}

/**
 * Records one op per trashed row, from the rows as stored. A snapshot built from the pre-write read
 * would drop an edit that landed in between and carry a stamp the stored row may have moved past.
 * Rows another writer took out of the trash meanwhile are theirs to publish.
 */
async function recordTrashOps(userId: string, itemIds: string[], now: string): Promise<void> {
    const trashed = await itemsDAO.findArray({ _id: { $in: itemIds }, user: userId, status: 'trash' });
    await Promise.all(
        trashed.flatMap((item) =>
            item._id ? [recordOperation(userId, { entityType: 'item', entityId: item._id, snapshot: item, opType: 'update', now })] : [],
        ),
    );
}

/**
 * Moves every still-open (non-done, non-trash) `nextAction`-status item generated by the given
 * routine to 'trash' and records an op per item. Excludes `calendar`-status items — those are
 * owned by `trashGeneratedCalendarItems`, which additionally frees `calendarInstanceEventId` for
 * GCal re-import; keeping the two cascades disjoint avoids double-processing the same item.
 * Unlike the pause composite (`trashFutureOpenItemsForRoutine`), there is no date filter — a
 * deleted routine has no "let me finish the backlog" nuance, so past-due open items are trashed
 * too.
 */
async function trashGeneratedOpenNextActionItems(routineId: string, userId: string): Promise<void> {
    const generated = await itemsDAO.findArray({ user: userId, routineId, status: { $nin: ['done', 'trash', 'calendar'] } });
    const withId = generated.filter((i): i is ItemInterface & { _id: string } => !!i._id);
    if (!withId.length) {
        return;
    }
    const now = dayjs().toISOString();
    await writeManyStamped(itemsDAO, {
        filter: { user: userId, routineId, status: { $nin: ['done', 'trash', 'calendar'] } },
        set: { status: 'trash' },
        clock: now,
    });
    await recordTrashOps(
        userId,
        withId.map((item) => item._id),
        now,
    );
}

/** Pushes edits to an existing GCal recurring event when the routine already has a calendarEventId. */
async function pushExistingRoutineToGCal(snapshot: RoutineInterface, userId: string, buildProvider: ProviderFactory): Promise<PushOutcome | undefined> {
    const { calendarEventId } = snapshot;
    if (!calendarEventId) {
        return;
    }
    const link: CalendarLink = { integrationId: snapshot.calendarIntegrationId, configId: snapshot.calendarSyncConfigId };
    const ctx = await resolvePushContext(link, userId, buildProvider, { entityType: 'routine', entityId: snapshot._id });
    if (!ctx) {
        return;
    }
    await updateSeriesWithContext({ routine: snapshot, calendarEventId }, ctx);
    return;
}

/**
 * The full series patch plus its bookkeeping: `lastSyncedNotes` keeps the inbound sync from reading
 * our own description back as a Google edit, and generated items pick up the routine's notes.
 */
async function updateSeriesWithContext(series: LinkedSeries, ctx: PushContext): Promise<void> {
    const { routine, calendarEventId } = series;
    await withAuthFailureHandling(ctx.integration._id, () => ctx.provider.updateRecurringEvent(calendarEventId, routine, ctx.config.calendarId, ctx.timeZone));
    const htmlForSync = routine.template.notes !== undefined ? markdownToHtml(routine.template.notes) : undefined;
    await stampRoutineLastPushed(routine.user, routine._id, htmlForSync);
    await propagateRoutineNotesToItems(routine._id, routine.template.notes, routine.user);
}

/** Creates a new GCal recurring event for a calendar routine that isn't linked yet. */
async function pushNewRoutineToGCal(snapshot: RoutineInterface, userId: string, buildProvider: ProviderFactory): Promise<PushOutcome | undefined> {
    if (snapshot.routineType !== 'calendar') {
        return undefined;
    }
    // An unlinked routine (e.g. created over MCP / the public API) lands on the default calendar, like an unlinked item.
    const ctx = await resolveRoutineCreateContext(snapshot, userId, buildProvider);
    if (!ctx) {
        return undefined;
    }
    return await pushRoutineToGCalWithContext(snapshot, ctx, userId);
}

/** The routine's stamped calendar when it names one, otherwise the user's default calendar. */
async function resolveRoutineCreateContext(snapshot: RoutineInterface, userId: string, buildProvider: ProviderFactory): Promise<PushContext | null> {
    if (!snapshot.calendarIntegrationId) {
        return await resolveDefaultPushContext(userId, buildProvider);
    }
    const link: CalendarLink = { integrationId: snapshot.calendarIntegrationId, configId: snapshot.calendarSyncConfigId };
    return await resolvePushContext(link, userId, buildProvider, { entityType: 'routine', entityId: snapshot._id });
}

/**
 * Creates a GCal recurring event for a calendar-type routine using a caller-supplied push context.
 * Used by the `Sync now` backfill path and by `pushNewRoutineToGCal`, which resolves the ctx itself.
 * `calendarIntegrationId` is written onto the routine as part of the link. Idempotent:
 * deterministic id collides with prior pushes on 409.
 */
export async function pushRoutineToGCalWithContext(snapshot: RoutineInterface, ctx: PushContext, userId: string): Promise<PushOutcome> {
    if (snapshot.routineType !== 'calendar' || !snapshot.calendarItemTemplate) {
        return { status: 'skipped' };
    }
    if (snapshot.active === false) {
        // Mirror handleRoutinePush: inactive routines do not produce GCal mutations.
        return { status: 'skipped' };
    }
    // Disconnect-with-keep marker — wait for the next inbound pull to strong-key restore the link.
    if (snapshot.lastKnownCalendarEventId) {
        return { status: 'skipped' };
    }

    // Guard against concurrent GCal creation for the same routine. See pushItemToGCalWithContext for rationale.
    if (gcalCreationInFlight.has(snapshot._id)) {
        console.log(`[gcal-pushback] routine ${snapshot._id} GCal creation already in-flight — skipping`);
        return { status: 'skipped' };
    }
    gcalCreationInFlight.add(snapshot._id);
    try {
        // Re-read from DB: a previous (now-completed) push-back may have already linked this entity.
        const current = await routinesDAO.findByOwnerAndId(snapshot._id, userId);
        if (current?.calendarEventId) {
            console.log(`[gcal-pushback] routine ${snapshot._id} already linked to GCal event ${current.calendarEventId} — skipping create`);
            return { status: 'already-linked', eventId: current.calendarEventId };
        }

        const deterministicId = buildDeterministicGCalId(snapshot._id, ctx.integration._id);
        const calendarEventId = await createOr409Relink(
            ctx.integration._id,
            deterministicId,
            () => ctx.provider.createRecurringEvent(snapshot, ctx.config.calendarId, ctx.timeZone, { id: deterministicId }),
            deterministicId,
        );
        const now = dayjs().toISOString();
        const updated = await writeStamped(routinesDAO, {
            filter: { _id: snapshot._id, user: userId },
            set: {
                calendarEventId,
                // Stamp the integration link too — backfill targets routines that don't have it yet.
                calendarIntegrationId: ctx.integration._id,
                calendarSyncConfigId: ctx.config._id,
                lastPushedToGCalTs: now,
                ...(snapshot.template.notes !== undefined ? { lastSyncedNotes: markdownToHtml(snapshot.template.notes) } : {}),
            },
            clock: now,
        });
        // Record an operation so other devices sync the newly-linked calendar event ID.
        const recordedOp = updated
            ? await recordOperation(userId, { entityType: 'routine', entityId: snapshot._id, snapshot: updated, opType: 'update', now })
            : undefined;
        return { status: 'created', eventId: calendarEventId, ...(recordedOp ? { recordedOp } : {}) };
    } catch (err) {
        console.error(`[calendar-pushback] failed to create recurring event for routine ${snapshot._id}:`, err);
        // Mirrors pushItemToGCalWithContext: surface as 'failed' so the driving op is marked
        // syncFailed with the categorized reason; a retry re-fires this idempotent create.
        return { status: 'failed', failureDetail: err instanceof Error ? err.message : 'unknown error', failureError: err };
    } finally {
        gcalCreationInFlight.delete(snapshot._id);
    }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Resolves the push context for an entity that already has integration/config IDs.
 *
 * Self-heal: when the named integration row is gone (typical after disconnect+reconnect, which
 * creates a brand-new integration with a different `_id`) or the named sync config is gone, fall
 * back to the user's default active integration/config. The heal also rewrites the stale link on
 * the entity row in place and records an op for cross-device convergence — so subsequent ops on
 * the same entity don't re-pay this lookup. `(user, provider)` is unique on `calendarIntegrations`,
 * so the fallback target is unambiguous when an active integration exists.
 *
 * `heal` is the entity identity. Required for heal to engage — callsites that don't have an entity
 * in hand (`resolveRoutinePushContext`'s resume probe) pass undefined and behave as before.
 */
async function resolvePushContext(link: CalendarLink, userId: string, buildProvider: ProviderFactory, heal?: HealContext): Promise<PushContext | null> {
    if (!link.integrationId) {
        // Symmetric to the "integration row was deleted" branch: a snapshot can also arrive with
        // `calendarIntegrationId` entirely absent (e.g. a client mutation that drops link fields
        // when staging the snapshot). Caller has a `heal` context AND a calendarEventId, so we
        // can repoint the entity to the user's default active integration just like the stale-id
        // case. The fallback resolves through `tryHealStaleLink → resolveDefaultPushContext` and
        // persists the new ids back onto the entity row.
        console.warn(`[calendar-pushback] resolvePushContext: no integrationId — attempting heal fallback`);
        return await tryHealStaleLink(link, userId, buildProvider, heal, 'integration-absent');
    }
    const integration = await calendarIntegrationsDAO.findByOwnerAndIdDecrypted(link.integrationId, userId);
    if (!integration) {
        console.warn(`[calendar-pushback] resolvePushContext: integration ${link.integrationId} not found for user ${userId}`);
        return await tryHealStaleLink(link, userId, buildProvider, heal, 'integration-missing');
    }
    // Suspended/revoked integrations: pushback is a no-op. The auth-escalation flow owns their
    // lifecycle and hitting Google again would re-trigger the same invalid_grant.
    if (integrationStatus(integration) !== 'active') {
        console.log(`[calendar-pushback] skipping ${integrationStatus(integration)} integration ${integration._id}`);
        return null;
    }
    const config = link.configId
        ? await calendarSyncConfigsDAO.findByOwnerAndId(link.configId, userId)
        : ((await calendarSyncConfigsDAO.findEnabledByIntegration(link.integrationId)).find((c) => c.isDefault) ?? null);
    if (!config) {
        console.warn(`[calendar-pushback] resolvePushContext: no sync config found (configId=${link.configId ?? 'none'}, integrationId=${link.integrationId})`);
        return await tryHealStaleLink(link, userId, buildProvider, heal, 'config-missing');
    }
    const provider = buildProvider(integration, userId);
    const timeZone = await withAuthFailureHandling(integration._id, () => ensureTimeZone(config, provider));
    return { integration, config, provider, timeZone };
}

/**
 * Heals a stale `calendarIntegrationId` / `calendarSyncConfigId` on the entity row by repointing
 * it to the user's current default active integration. Returns the healed push context, or null
 * when no fallback exists (e.g. user is currently disconnected). Records an op so other devices
 * converge to the healed link without going through their own pushback path first.
 *
 * Skips the persist step when `heal` is undefined — that means the caller is doing a read-only
 * probe (`resolveRoutinePushContext`) and doesn't own a single entity to rewrite. The fallback
 * context is still returned so the probe gets a usable timezone.
 */
async function tryHealStaleLink(
    link: CalendarLink,
    userId: string,
    buildProvider: ProviderFactory,
    heal: HealContext | undefined,
    reason: 'integration-missing' | 'config-missing' | 'integration-absent',
): Promise<PushContext | null> {
    const fallback = await resolveDefaultPushContext(userId, buildProvider);
    if (!fallback) {
        return null;
    }
    if (!heal) {
        return fallback;
    }
    // Skip persist if the fallback ids match the stale ids — happens when the config row exists
    // but the integration row was filtered out by status, etc. We log + return the fallback ctx
    // but don't waste a write or an op when nothing about the link actually changed.
    if (fallback.integration._id === link.integrationId && fallback.config._id === link.configId) {
        return fallback;
    }
    const now = dayjs().toISOString();
    const newIntegrationId = fallback.integration._id;
    const newConfigId = fallback.config._id;
    console.log(
        `[calendar-pushback] healing stale link | reason=${reason} entity=${heal.entityType}:${heal.entityId} oldIntegrationId=${link.integrationId ?? 'none'} newIntegrationId=${newIntegrationId} oldConfigId=${link.configId ?? 'none'} newConfigId=${newConfigId}`,
    );
    const updated = await persistHealedLink(heal, userId, newIntegrationId, newConfigId);
    if (updated) {
        await recordOperation(userId, { entityType: heal.entityType, entityId: heal.entityId, snapshot: updated, opType: 'update', now });
    }
    return fallback;
}

/**
 * Writes the healed link onto the entity row and returns the updated snapshot (or null if the row vanished).
 * Intentionally does NOT bump `updatedTs` — these are plumbing-only id rewrites, not user-meaningful
 * changes. Mirrors the `stampItemLastPushed` precedent: bumping the LWW anchor for a server-internal
 * write would let a heal that races a concurrent offline client edit silently lock that edit out on
 * replay (existing.updatedTs would be artificially newer than the legitimate client snapshot.updatedTs).
 * The recorded op carries the entity's unchanged `updatedTs`, so cross-device LWW stays correct.
 * The cost: an `(id, updatedTs)` comparison cannot see a device that missed that op. Its stale ids
 * are harmless — the next push from it is healed again — and the write is listed as an unstamped
 * replicated write in tests/syncedRowWrites.test.ts.
 */
async function persistHealedLink(
    heal: HealContext,
    userId: string,
    newIntegrationId: string,
    newConfigId: string,
): Promise<ItemInterface | RoutineInterface | null> {
    const dao = heal.entityType === 'item' ? itemsDAO : routinesDAO;
    await dao.updateOne({ _id: heal.entityId, user: userId }, { $set: { calendarIntegrationId: newIntegrationId, calendarSyncConfigId: newConfigId } });
    return await dao.findByOwnerAndId(heal.entityId, userId);
}

/** Resolves the push context using the user's default sync config (for new app-created items). */
async function resolveDefaultPushContext(userId: string, buildProvider: ProviderFactory): Promise<PushContext | null> {
    const configs = await calendarSyncConfigsDAO.findByUser(userId);
    const defaultConfig = configs.find((c) => c.isDefault && c.enabled);
    if (!defaultConfig) {
        return null;
    }
    const integration = await calendarIntegrationsDAO.findByOwnerAndIdDecrypted(defaultConfig.integrationId, userId);
    if (!integration) {
        return null;
    }
    // Mirror resolvePushContext — pushback is a no-op for suspended/revoked integrations.
    if (integrationStatus(integration) !== 'active') {
        console.log(`[calendar-pushback] skipping ${integrationStatus(integration)} integration ${integration._id}`);
        return null;
    }
    const provider = buildProvider(integration, userId);
    const timeZone = await ensureTimeZone(defaultConfig, provider);
    return { integration, config: defaultConfig, provider, timeZone };
}

/** Returns the cached timezone from the config, or fetches it from Google and persists it. */
export async function ensureTimeZone(config: CalendarSyncConfigInterface, provider: CalendarProvider): Promise<string> {
    if (config.timeZone) {
        return config.timeZone;
    }
    const timeZone = await provider.getCalendarTimeZone(config.calendarId);
    await calendarSyncConfigsDAO.upsertTimeZone(config._id, timeZone);
    return timeZone;
}

/** Stamps `lastPushedToGCalTs` on an item so the inbound sync can detect its own echo. */
async function stampItemLastPushed(userId: string, itemId: string, lastSyncedNotes?: string): Promise<void> {
    const now = dayjs().toISOString();
    // updatedTs intentionally omitted — stamping the echo-detection marker should not change the
    // conflict-resolution anchor; otherwise a subsequent GCal edit would always appear "older".
    await itemsDAO.updateOne(
        { _id: itemId, user: userId },
        { $set: { lastPushedToGCalTs: now, ...(lastSyncedNotes !== undefined ? { lastSyncedNotes } : {}) } },
    );
}

/** Stamps `lastPushedToGCalTs` on a routine so the inbound sync can detect its own echo. */
async function stampRoutineLastPushed(userId: string, routineId: string, lastSyncedNotes?: string): Promise<void> {
    const now = dayjs().toISOString();
    // updatedTs intentionally omitted — see stampItemLastPushed for rationale.
    await routinesDAO.updateOne(
        { _id: routineId, user: userId },
        { $set: { lastPushedToGCalTs: now, ...(lastSyncedNotes !== undefined ? { lastSyncedNotes } : {}) } },
    );
}

// ── Missed-push sweep ────────────────────────────────────────────────────────

/** Inter-call pacing for the missed-push sweep — mirrors the outbound backfill's ~7 req/s. */
const MISSED_PUSH_PACE_MS = 150;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Latest of the given ISO timestamps, or undefined when none are present (ISO-8601 compares lexicographically). */
function latestTs(...timestamps: Array<string | undefined>): string | undefined {
    const present = timestamps.filter((ts): ts is string => Boolean(ts));
    return present.length > 0 ? present.reduce((a, b) => (a > b ? a : b)) : undefined;
}

/**
 * True when the item's local state post-dates every sync anchor — a local edit whose outbound push
 * never reached Google (typically made while the integration was suspended/revoked). Requires at
 * least one anchor: an anchor-less linked item gives no evidence of which side is newer, and
 * re-pushing it could clobber a Google-side edit that predates incremental sync history.
 * Exported for unit tests.
 */
export function isMissedPush(item: Pick<ItemInterface, 'updatedTs' | 'lastPushedToGCalTs' | 'lastSyncedFromGCalTs'>, fallbackAnchor?: string): boolean {
    const anchor = latestTs(item.lastPushedToGCalTs, item.lastSyncedFromGCalTs, fallbackAnchor);
    return anchor !== undefined && item.updatedTs > anchor;
}

/** A routine-instance re-push candidate: the item plus the exception that proves it diverged. */
interface RoutineInstanceRef {
    routine: RoutineInterface;
    exceptionItemId: string;
    exceptionDate: string;
}

/**
 * Scope of one missed-push sweep. `before` is the moment the enclosing sync run started: a missed
 * push is by definition an edit made BEFORE this sync — anything with a later `updatedTs` was just
 * written by the sync itself (inbound apply, relink sweep, heal) and must not be pushed back out.
 */
export interface MissedPushSweepScope {
    userId: string;
    integrationId: string;
    before: string;
}

/**
 * Re-pushes locally-newer linked calendar items whose outbound push never reached Google —
 * edits made while the integration was suspended/revoked are dropped by the per-op pushback and
 * were previously never retried, leaving GCal permanently stale. Runs inside "Sync now" after the
 * inbound pass (so the anchors are fresh and any Google-side change has already been applied
 * locally) and pushes via the same per-op handler, inheriting all its guards. Returns the number
 * of items re-pushed for the route's summary payload.
 */
export async function runMissedPushSweep(scope: MissedPushSweepScope, buildProvider: ProviderFactory): Promise<{ repushedItems: number }> {
    const { userId } = scope;
    const [routineInstances, standaloneItems] = await Promise.all([collectRoutineInstanceMissedPushes(scope), collectStandaloneMissedPushes(scope)]);
    const candidates = [...routineInstances, ...standaloneItems];
    if (candidates.length === 0) {
        return { repushedItems: 0 };
    }
    console.log(`[gcal-pushback] missed-push sweep | userId=${userId} integrationId=${scope.integrationId} candidates=${candidates.length}`);
    // Sequential + paced like the outbound backfill; one failing push must not abort the sweep.
    // handleItemPush converts provider throws into a `failed` outcome (captureFailedOutcome), so
    // failure detection reads the outcome instead of catching (captureFailedOutcome has already
    // logged the error). The sweep has no driving op to mark syncFailed — see settleFailedRepush.
    const outcomes = await candidates.reduce(async (prevPromise: Promise<number>, item) => {
        const repushed = await prevPromise;
        const outcome = await handleItemPush(item, userId, buildProvider, 'none');
        await sleep(MISSED_PUSH_PACE_MS);
        if (outcome?.status === 'failed') {
            await settleFailedRepush(item, userId, outcome.failureError);
            return repushed;
        }
        return repushed + 1;
    }, Promise.resolve(0));
    return { repushedItems: outcomes };
}

/** A routine with the Google series it is linked to — the id narrowed once, where the link is checked. */
interface LinkedSeries {
    routine: RoutineInterface;
    calendarEventId: string;
}

/** Most routines one sweep re-sends: each costs Google calls, and the sync route runs on every client sync cycle. */
const ROUTINE_SERIES_SWEEP_LIMIT = 20;

/** One routine whose series push failed, with the failed ops on record for it (oldest first). Null routine = deleted since. */
interface FailedRoutinePush {
    routineId: string;
    routine: RoutineInterface | null;
    failedOps: OperationInterface[];
}

/**
 * Re-sends routines whose series push failed retryably (rate limit, outage) — the same rows the
 * SyncIssuesPanel offers a Retry for — and clears those rows when Google accepts. Without it a
 * rate-limited pause left Google running a series Done showed paused until someone pressed Retry.
 * Keyed on recorded failures, never on timestamps: an inactive or freshly-touched routine is not
 * proof of a lost push (duplicates, retirements and server bookkeeping all look like that).
 */
export async function runRoutineSeriesSweep(scope: MissedPushSweepScope, buildProvider: ProviderFactory): Promise<{ repushedRoutines: number }> {
    const failures = await collectFailedRoutinePushes(scope);
    if (!hasAtLeastOne(failures)) {
        return { repushedRoutines: 0 };
    }
    console.log('[gcal-pushback] routine series sweep', { userId: scope.userId, integrationId: scope.integrationId, candidates: failures.length });
    const repushedRoutines = await failures.reduce(async (prevPromise: Promise<number>, failure) => {
        const repushed = await prevPromise;
        const isSettled = await settleFailedRoutinePush(failure, buildProvider);
        await sleep(MISSED_PUSH_PACE_MS);
        return isSettled ? repushed + 1 : repushed;
    }, Promise.resolve(0));
    return { repushedRoutines };
}

async function collectFailedRoutinePushes(scope: MissedPushSweepScope): Promise<FailedRoutinePush[]> {
    const failedOps = await operationsDAO.findArray(
        {
            user: scope.userId,
            entityType: 'routine',
            opType: { $ne: 'delete' },
            syncFailed: true,
            failureReason: { $in: [...RETRYABLE_FAILURE_REASONS] },
            ts: { $lt: scope.before },
        },
        { sort: { ts: 1 } },
    );
    const routineIds = [...new Set(failedOps.map((op) => op.entityId))];
    const routines = await routinesDAO.findArray({ user: scope.userId, _id: { $in: routineIds } });
    const routineById = new Map(routines.map((routine) => [routine._id, routine]));
    // Filtered before the limit: another integration's leftovers (a dead connection's copies) would
    // otherwise hold the oldest slots forever and starve this integration's routines.
    return routineIds
        .map((routineId) => ({ routineId, routine: routineById.get(routineId) ?? null, failedOps: failedOps.filter((op) => op.entityId === routineId) }))
        .filter(({ routine }) => !routine || routine.calendarIntegrationId === scope.integrationId)
        .slice(0, ROUTINE_SERIES_SWEEP_LIMIT);
}

/** Re-sends one failed routine and records the result on its failed ops. True when Google now matches Done. */
async function settleFailedRoutinePush(failure: FailedRoutinePush, buildProvider: ProviderFactory): Promise<boolean> {
    const { routine } = failure;
    if (!routine) {
        await markOpsFailed(failure.failedOps, 'entity_missing', 'The routine no longer exists');
        return false;
    }
    const outcome = await captureSeriesRepush({ routine, pausedAt: pausedAtOf(failure.failedOps, routine) }, buildProvider);
    return await recordSeriesRepush(failure.failedOps, outcome);
}

/**
 * When a paused routine was paused: the first failed paused snapshot after the last failed active
 * one (an earlier pause cycle was undone by a resume), else its last edit. The snapshot's
 * `updatedTs`, never the op's `ts` — a Sync issues Retry republishes the op under a fresh `ts`.
 */
function pausedAtOf(failedOps: OperationInterface[], routine: RoutineInterface): string {
    const snapshots = failedOps.map((op) => op.snapshot as RoutineInterface | null);
    const lastActiveIndex = snapshots.findLastIndex((snapshot) => snapshot?.active === true);
    const pauseSnapshot = snapshots.slice(lastActiveIndex + 1).find((snapshot) => snapshot?.active === false);
    return pauseSnapshot?.updatedTs ?? routine.updatedTs;
}

/** What one series re-push did. `blocked` can never succeed as things stand; `unavailable` may later. */
type SeriesRepushResult =
    | { kind: 'pushed' }
    | { kind: 'inSync' }
    | { kind: 'blocked'; reason: string }
    | { kind: 'unavailable' }
    | { kind: 'failed'; error: unknown };

/** The routine to re-send and, for a paused one, when it was paused — the series ends the day before. */
interface SeriesRepush {
    routine: RoutineInterface;
    pausedAt: string;
}

async function captureSeriesRepush(repush: SeriesRepush, buildProvider: ProviderFactory): Promise<SeriesRepushResult> {
    try {
        return await repushRoutineSeries(repush, buildProvider);
    } catch (error) {
        console.error('[gcal-pushback] routine series re-push failed', { routineId: repush.routine._id, err: error });
        return { kind: 'failed', error };
    }
}

/** Clears the failed ops when Google now matches; marks them Dismiss-only when it never will. */
async function recordSeriesRepush(failedOps: OperationInterface[], result: SeriesRepushResult): Promise<boolean> {
    if (result.kind === 'pushed' || result.kind === 'inSync') {
        await clearOpFailures(failedOps);
        return true;
    }
    if (result.kind === 'blocked') {
        await markOpsFailed(failedOps, 'terminal', result.reason);
        return false;
    }
    if (result.kind === 'failed' && isGoogleApiError(result.error) && PERMANENT_REJECTION_STATUSES.has(result.error.code)) {
        await markOpsFailed(failedOps, 'terminal', 'Google Calendar rejected the change');
    }
    return false;
}

async function markOpsFailed(ops: OperationInterface[], reason: OpFailureReason, detail: string): Promise<void> {
    await Promise.all(ops.map((op) => markOpFailed(op._id, reason, detail)));
}

async function clearOpFailures(ops: OperationInterface[]): Promise<void> {
    await Promise.all(ops.map((op) => clearOpFailure(op._id, op.user)));
}

/**
 * Sync issues Retry of a routine op. A linked routine is re-sent as stored NOW: replaying the op
 * diffs it against the op before it, so a retried pause after another paused op saw no transition
 * and never capped the series. A delete replays; a routine that is gone or disconnected (`lastKnown*`)
 * has nothing to push; a never-linked one replays its creation from the current row, not the op's
 * possibly stale snapshot. An integration that is not active marks the op `scope_missing` — the
 * reconnect remediation — rather than reporting a push that never happened as a success.
 */
export async function retryRoutineOp(op: OperationInterface, buildProvider: ProviderFactory): Promise<OperationInterface[]> {
    if (op.opType === 'delete') {
        return await maybePushToGCal(op, buildProvider);
    }
    const routine = await routinesDAO.findByOwnerAndId(op.entityId, op.user);
    if (!routine || routine.lastKnownCalendarEventId) {
        return [];
    }
    if (!routine.calendarEventId) {
        return await maybePushToGCal({ ...op, snapshot: routine }, buildProvider);
    }
    const pausedAt = pausedAtOf([op], routine);
    await recordRetriedSeriesRepush(op, await captureSeriesRepush({ routine, pausedAt }, buildProvider));
    return [];
}

async function recordRetriedSeriesRepush(op: OperationInterface, result: SeriesRepushResult): Promise<void> {
    if (result.kind === 'failed') {
        await markOpFailed(op._id, categorizeGCalError(result.error), result.error instanceof Error ? result.error.message : 'GCal push failed');
        return;
    }
    if (result.kind === 'blocked') {
        await markOpFailed(op._id, 'terminal', result.reason);
        return;
    }
    if (result.kind === 'unavailable') {
        await markOpFailed(op._id, 'scope_missing', 'Google Calendar is not connected — reconnect it in Settings');
    }
}

/**
 * Re-sends one routine's series as stored now. An active routine gets the full series patch; a
 * paused one is capped at the day before `pausedAt`, only while Google still runs it open-ended.
 * Refuses (`blocked`) whatever could hit a series that is not this routine's alone: another routine
 * on the same event id (a demoted duplicate, an 18 June reconnect copy), a series Google retired or
 * deleted, a link whose integration or calendar is gone — never the default-calendar fallback.
 */
async function repushRoutineSeries(repush: SeriesRepush, buildProvider: ProviderFactory): Promise<SeriesRepushResult> {
    const series = await linkedSeriesOf(repush.routine);
    if ('reason' in series) {
        return { kind: 'blocked', reason: series.reason };
    }
    const ctx = await resolveOwnPushContext(repush.routine, buildProvider);
    if (ctx === 'missing') {
        return { kind: 'blocked', reason: 'The routine’s Google Calendar link no longer exists' };
    }
    if (!ctx) {
        return { kind: 'unavailable' };
    }
    if (repush.routine.active) {
        await updateSeriesWithContext(series, ctx);
        return { kind: 'pushed' };
    }
    return await capPausedSeries(series, repush.pausedAt, ctx);
}

/** The routine's series when it is this routine's alone, or why it must not be pushed. */
async function linkedSeriesOf(routine: RoutineInterface): Promise<LinkedSeries | { reason: string }> {
    const { calendarEventId } = routine;
    if (routine.routineType !== 'calendar' || !calendarEventId || routine.lastKnownCalendarEventId) {
        return { reason: 'The routine is not linked to Google Calendar' };
    }
    if (routine.retiredByGCal) {
        return { reason: 'Google Calendar ended this series' };
    }
    const others = (await findRoutinesOnMasterEvent(calendarEventId, routine.user)).filter((other) => other._id !== routine._id);
    if (hasAtLeastOne(others.filter((other) => blocksRepushOf(routine, other)))) {
        return { reason: 'Another routine is linked to the same Google series' };
    }
    return { routine, calendarEventId };
}

/**
 * Whether another routine on the same event id makes re-pushing this one unsafe. Capping ends the
 * series for every routine on it, so a paused routine yields to any of them; an active routine's
 * patch carries its own state, and only another active routine (one per series and integration
 * by index — so a different integration's) could be overwritten by it. A demoted inactive copy
 * therefore never blocks repairing the live routine.
 */
function blocksRepushOf(routine: RoutineInterface, other: RoutineInterface): boolean {
    return !routine.active || other.active;
}

/**
 * The push context of the routine's own integration and calendar. `'missing'` when either is gone
 * or they don't belong together; null when the integration is not active (suspended/revoked).
 */
async function resolveOwnPushContext(routine: RoutineInterface, buildProvider: ProviderFactory): Promise<PushContext | null | 'missing'> {
    const { calendarIntegrationId, calendarSyncConfigId } = routine;
    if (!calendarIntegrationId || !calendarSyncConfigId) {
        return 'missing';
    }
    const [integration, config] = await Promise.all([
        calendarIntegrationsDAO.findByOwnerAndIdDecrypted(calendarIntegrationId, routine.user),
        calendarSyncConfigsDAO.findByOwnerAndId(calendarSyncConfigId, routine.user),
    ]);
    if (!integration || config?.integrationId !== calendarIntegrationId) {
        return 'missing';
    }
    return await resolvePushContext({ integrationId: calendarIntegrationId, configId: calendarSyncConfigId }, routine.user, buildProvider);
}

/**
 * Caps a paused routine's series while Google still runs it open-ended. A series Google already
 * ends is left alone; one Google deleted is not this code's to interpret.
 */
async function capPausedSeries(series: LinkedSeries, pausedAt: string, ctx: PushContext): Promise<SeriesRepushResult> {
    const { routine, calendarEventId } = series;
    const googleMaster = await withAuthFailureHandling(ctx.integration._id, () => ctx.provider.getEvent(ctx.config.calendarId, calendarEventId));
    const googleRule = googleMaster?.status === 'cancelled' ? undefined : googleMaster && googleRRule(googleMaster);
    if (!googleRule) {
        return { kind: 'blocked', reason: 'The series no longer exists in Google Calendar' };
    }
    if (seriesHasEnd(googleRule)) {
        return { kind: 'inSync' };
    }
    const untilDate = `${dayjs(pausedAt).subtract(1, 'day').utc().format('YYYYMMDD')}T235959Z`;
    console.log('[gcal-pushback] capping a paused routine series still running in Google', { routineId: routine._id, untilDate });
    await withAuthFailureHandling(ctx.integration._id, () => ctx.provider.capRecurringEvent(calendarEventId, untilDate, ctx.config.calendarId, ctx.timeZone));
    return { kind: 'pushed' };
}

/** The master's RRULE body (without the `RRULE:` prefix), or undefined when Google holds none. */
function googleRRule(googleMaster: GCalEvent): string | undefined {
    return googleMaster.recurrence?.find((line) => line.startsWith('RRULE:'))?.slice('RRULE:'.length);
}

function seriesHasEnd(rrule: string): boolean {
    return rrule.split(';').some((part) => part.startsWith('UNTIL=') || part.startsWith('COUNT='));
}

/**
 * Google statuses that reject the request itself: resending the same state can never succeed.
 * Narrower than the panel's `terminal` bucket on purpose — a non-rate-limit 403 can be a daily
 * quota or a missing scope, which clear on their own, and the sweep has no panel row to show it.
 */
const PERMANENT_REJECTION_STATUSES = new Set([400, 404, 410]);

/**
 * A failed re-push normally stays a missed push and the next sweep retries it. A permanent
 * rejection would then fail on every client sync forever, so the item is stamped as pushed: it
 * drops out of `isMissedPush` until its next edit, the only thing that could change the answer.
 */
async function settleFailedRepush(item: ItemInterface, userId: string, failureError: unknown): Promise<void> {
    if (!(isGoogleApiError(failureError) && PERMANENT_REJECTION_STATUSES.has(failureError.code))) {
        console.log('[gcal-pushback] missed-push re-push failed; retrying on the next sweep', { itemId: item._id });
        return;
    }
    console.log('[gcal-pushback] missed-push re-push rejected by Google; not retrying until the item changes', { itemId: item._id, status: failureError.code });
    await stampRejectedRepush(item, userId);
}

/** Matches the `updatedTs` the push was built from, so an edit made while it was in flight still counts as missed. */
async function stampRejectedRepush(item: ItemInterface, userId: string): Promise<void> {
    const { _id: itemId, updatedTs } = item;
    if (!itemId) return;
    await itemsDAO.updateOne({ _id: itemId, user: userId, updatedTs }, { $set: { lastPushedToGCalTs: dayjs().toISOString() } });
}

/**
 * Routine-generated items proven diverged by a `modified` routineException that references them.
 * The exception is required: an unmodified generated item mirrors the master, and re-pushing it
 * would mint a needless per-instance override on the GCal series.
 */
async function collectRoutineInstanceMissedPushes(scope: MissedPushSweepScope): Promise<ItemInterface[]> {
    const routines = await routinesDAO.findArray({
        user: scope.userId,
        calendarIntegrationId: scope.integrationId,
        calendarEventId: { $exists: true },
        'routineExceptions.type': 'modified',
    });
    const refs = routines.flatMap((routine) =>
        (routine.routineExceptions ?? []).flatMap((exception) =>
            exception.type === 'modified' && exception.itemId ? [{ routine, exceptionItemId: exception.itemId, exceptionDate: exception.date }] : [],
        ),
    );
    const loaded = await Promise.all(refs.map((ref) => loadRoutineInstanceCandidate(ref, scope)));
    return loaded.filter((item): item is ItemInterface => item !== null);
}

/** Loads one exception-referenced item and applies the missed-push eligibility filters. */
async function loadRoutineInstanceCandidate(ref: RoutineInstanceRef, scope: MissedPushSweepScope): Promise<ItemInterface | null> {
    const { userId } = scope;
    const item = await itemsDAO.findByOwnerAndId(ref.exceptionItemId, userId);
    if (!item || item.lastKnownCalendarEventId) {
        return null;
    }
    if (item.status !== 'calendar' && item.status !== 'done') {
        return null;
    }
    // Written during this very sync run (inbound apply / relink / heal) — not a missed push.
    if (item.updatedTs >= scope.before) {
        return null;
    }
    // Item-level anchors are authoritative; the routine's inbound-sync anchor is the fallback for
    // legacy rows that predate per-item stamping (they had no lastPushed/lastSynced fields).
    if (!isMissedPush(item, ref.routine.lastSyncedFromGCalTs)) {
        return null;
    }
    return await withInstanceEventId(item, ref, userId);
}

/**
 * Backfills `calendarInstanceEventId` on a routine item that predates instance-id stamping.
 * Without it the push falls back to a date-window `events.instances` lookup, which silently
 * misses instances already moved on Google — exactly the rows this sweep re-pushes. Leaves the
 * item unchanged when the timezone can't be resolved or another item already claims the computed
 * id (the presence-partial `(user, calendarInstanceEventId)` unique index).
 */
async function withInstanceEventId(item: ItemInterface, ref: RoutineInstanceRef, userId: string): Promise<ItemInterface> {
    if (item.calendarInstanceEventId || !ref.routine.calendarEventId || !item._id) {
        return item;
    }
    const itemId = item._id;
    const timeZone = await resolveRoutineTimeZone(ref.routine, userId);
    if (!timeZone) {
        return item;
    }
    // utc() pins the occurrence date: a local-TZ Date east of UTC would render the previous day.
    const occurrenceDate = dayjs.utc(ref.exceptionDate).toDate();
    const instanceEventId = buildCalendarInstanceEventId(ref.routine.calendarEventId, occurrenceDate, ref.routine.calendarItemTemplate?.timeOfDay, timeZone);
    const conflicting = await itemsDAO.findOne({ user: userId, calendarInstanceEventId: instanceEventId });
    if (conflicting) {
        return item;
    }
    try {
        return (await storeInstanceEventId({ userId, itemId }, instanceEventId)) ?? item;
    } catch (err) {
        // Lost the (user, calendarInstanceEventId) unique-index race to a concurrent inbound
        // orphan-create — fall back to the date-window push path rather than failing the sweep.
        if (isDuplicateKeyError(err)) {
            return item;
        }
        throw err;
    }
}

/**
 * Writes the id and logs the stored row, so devices learn it on their next pull. `updatedTs` stays:
 * the sweep runs on rows last edited long ago, and a stamp here would reject an offline edit made
 * since — at an unchanged `updatedTs` a device takes the op only if it holds nothing newer. No
 * fan-out: nothing the user sees changed. Listed as an unstamped replicated write in
 * tests/syncedRowWrites.test.ts. Null when the row is gone.
 */
async function storeInstanceEventId({ userId, itemId }: { userId: string; itemId: string }, calendarInstanceEventId: string): Promise<ItemInterface | null> {
    const stored = await itemsDAO.findOneAndUpdate({ _id: itemId, user: userId }, { $set: { calendarInstanceEventId } });
    if (stored) {
        await recordOperation(userId, { entityType: 'item', entityId: itemId, snapshot: stored, opType: 'update', now: stored.updatedTs });
    }
    return stored;
}

/** Timezone of the routine's sync config — needed to reconstruct the instance-id suffix. */
async function resolveRoutineTimeZone(routine: RoutineInterface, userId: string): Promise<string | undefined> {
    if (!routine.calendarSyncConfigId) {
        return undefined;
    }
    const config = await calendarSyncConfigsDAO.findByOwnerAndId(routine.calendarSyncConfigId, userId);
    return config?.timeZone;
}

/** Standalone linked items (own calendarEventId) whose local edits post-date both sync anchors. */
async function collectStandaloneMissedPushes(scope: MissedPushSweepScope): Promise<ItemInterface[]> {
    const linked = await itemsDAO.findArray({
        user: scope.userId,
        status: { $in: ['calendar', 'done'] },
        calendarEventId: { $exists: true },
        calendarIntegrationId: scope.integrationId,
        lastKnownCalendarEventId: { $exists: false },
        // Rows written during this very sync run (inbound apply / relink / heal) are not missed pushes.
        updatedTs: { $lt: scope.before },
    });
    return linked.filter((item) => isMissedPush(item));
}
