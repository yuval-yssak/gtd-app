import type { CalendarIntegrationInterface, OperationInterface } from '../types/entities.js';
import { buildCalendarProvider, GCAL_PUSH_REQUEST_TIMEOUT_MS } from './buildCalendarProvider.js';
import { maybePushToGCal } from './calendarPushback.js';
import { KeyedMutex } from './keyedMutex.js';
import { notifyUserViaSse } from './sseConnections.js';
import { enqueueWebhookDeliveries } from './webhookDeliveryWorker.js';
import { notifyViaWebPush } from './webPush.js';

export interface NotifyChangeOptions {
    /**
     * Device id whose own SSE channel should be skipped. Used by `/sync/push` so the originating
     * tab doesn't double-apply its own write. Public-API callers leave this absent — every device
     * is a candidate for the push.
     */
    excludeDeviceId?: string | null;
    /**
     * Skip the GCal pushback leg. Set by callers whose ops must not create/patch GCal events —
     * today the routine item-seeding paths (`seedTargetRoutineItems` after a reassign, and the
     * routine edit-propagation regen), where the freshly generated items are represented by the
     * routine's master series and a per-item push would mint duplicates. SSE / web push / webhook
     * fan-out still fire so subscribers see the change.
     */
    suppressGCalPushback?: boolean;
    /**
     * Per-op variant for the batch path: ids of ops whose GCal leg is skipped while the rest of
     * the batch still pushes. Set by `applyAndPublishOperations` for ops that lost last-write-wins
     * (`skipped_stale`) — their snapshot is older than the row and must not overwrite the event.
     */
    suppressGCalPushbackFor?: ReadonlySet<string>;
    /**
     * Skip the webhook fan-out. Set for an op that republishes a row to devices without being the
     * event a subscriber listens for — today the snapshot op of an RSVP, which on a `done` row
     * would read as a second `item.completed`. SSE and web push still fire.
     */
    suppressWebhooks?: boolean;
}

/**
 * Single fan-out for any persisted operation. Replaces the inline fan-out in `routes/sync.ts`
 * and the per-route `notifyChange` in `routes/v1/items.ts`. Fires:
 *
 *   1. SSE to the user's live tabs (with sourceDeviceId echo-suppression)
 *   2. Google Calendar pushback (best-effort, fire-and-forget; one push at a time per row)
 *   3. Web push to the user's other devices (skips the originating device when provided)
 *   4. Webhook deliveries — now also for `/sync/push`-driven ops (intentional contract change)
 *
 * Intentionally async-but-fire-and-forget for legs 2+4: a Mongo blip in webhook enqueue or a GCal
 * outage must not fail the originating request, since the operation is already persisted.
 */
export async function notifyChange(op: OperationInterface, opts: NotifyChangeOptions = {}): Promise<void> {
    const excludeDeviceId = opts.excludeDeviceId ?? null;

    // SSE — synchronous in-process broadcast. Source device is echoed back so the originating
    // tab's listener can ignore the change it just pushed.
    notifyUserViaSse(op.user, { type: 'update', ts: op.ts, sourceDeviceId: excludeDeviceId ?? undefined });

    // GCal pushback — fire-and-forget. A flaky calendar provider must not block the request.
    // Suppressed when the caller has already managed the GCal side-effect inline (today: the
    // cross-account calendar-item reassign in `lib/reassignEntity.ts`).
    // Before the awaited web push: the push takes its place in the row's queue here, and a later
    // request for the same row must not overtake this one while it waits on push services.
    if (!opts.suppressGCalPushback) {
        pushToGCalAndFanOutRecordedOps(op);
    }

    // Web push — awaited so the request doesn't return before subscriptions have at least been
    // contacted. Each delivery is itself best-effort under the hood. A transient throw from the
    // subscription lookup must not abort the caller mid-pipeline (e.g. cross-account reassign,
    // where step A's web-push throw used to leave step B unrun → torn state). Log + continue.
    try {
        await notifyViaWebPush(op.user, excludeDeviceId, [op], op.ts);
    } catch (err) {
        console.error('[notify-change] notifyViaWebPush failed; continuing', { opId: op._id, opType: op.opType, err });
    }

    if (!opts.suppressWebhooks) {
        enqueueWebhooksInBackground(op);
    }
}

/**
 * Webhook fan-out — fire-and-forget. A Mongo blip enqueueing deliveries should not fail the
 * originating request; the worker will pick up rows on its next tick anyway.
 */
function enqueueWebhooksInBackground(op: OperationInterface): void {
    void enqueueWebhookDeliveries(op).catch((err) => {
        console.error('[notify-change] webhook enqueue failed', { opId: op._id, opType: op.opType, err });
    });
}

/**
 * One Google push at a time per row, in the order the pushes were asked for. A push is
 * fire-and-forget and takes a few hundred milliseconds, so two ops of one row (one batch, or two
 * quick requests) otherwise race each other to Google: the older edit can land last, and Google's
 * next change to that event writes it back into Done. In turn, each push also reads the row as
 * the previous one left it — the link a create stamped, an event a detach removed. In-process,
 * which is the whole story on one Cloud Run instance (see KeyedMutex).
 */
const gcalPushesPerRow = new KeyedMutex();

/**
 * The provider of a queued push. Its HTTP client cuts each request off after the timeout and tears
 * it down, so a stalled request ends as an ordinary push failure (a retryable Sync issue). A timer
 * around the push instead would free the row's queue with the request still on its way to Google.
 */
function buildQueuedPushProvider(integration: CalendarIntegrationInterface, userId: string) {
    return buildCalendarProvider(integration, userId, { requestTimeoutMs: GCAL_PUSH_REQUEST_TIMEOUT_MS });
}

/**
 * The GCal leg, fire-and-forget. Ops the push recorded server-side (the link stamp after a Google
 * create) get their own fan-out — to EVERY device, the originating one included: it is a different
 * op than the one that device pushed, so the own-echo rule does not apply, and without it the
 * device learns the link only on its next scheduled pull and may edit the item in between. The
 * stamp is bookkeeping with nothing to push, so its GCal leg is suppressed (no recursion).
 */
function pushToGCalAndFanOutRecordedOps(op: OperationInterface): void {
    // The place in the row's queue is taken synchronously, here: callers reach this in apply order.
    // A push that throws does not hold up the next one (the mutex runs it regardless).
    void gcalPushesPerRow
        .withLock(`${op.user}:${op.entityType}:${op.entityId}`, () => maybePushToGCal(op, buildQueuedPushProvider))
        .then((recordedOps) => notifyChanges(recordedOps, { suppressGCalPushback: true }))
        .catch((err) => {
            console.error('[notify-change] gcal pushback failed', { opId: op._id, opType: op.opType, err });
        });
}

/**
 * Batch variant — used by `/sync/push` which receives many ops in a single request and fans out
 * once per op. Loop instead of Promise.all because notifyViaWebPush is itself batch-aware (it
 * dedupes per-device subscription lookup) — chunking the SSE per op preserves ordering.
 */
export async function notifyChanges(ops: OperationInterface[], opts: NotifyChangeOptions = {}): Promise<void> {
    if (!ops.length) {
        return;
    }
    const excludeDeviceId = opts.excludeDeviceId ?? null;

    // SSE: one notification carrying the latest ts is enough — the tab will pull all new ops.
    const userId = ops[0]?.user;
    const latestTs = ops.reduce((max, op) => (op.ts > max ? op.ts : max), ops[0]?.ts ?? '');
    if (userId) {
        notifyUserViaSse(userId, { type: 'update', ts: latestTs, sourceDeviceId: excludeDeviceId ?? undefined });
    }

    // GCal pushback per op, in batch order — which is the order each row's ops were applied in
    // (see `gcalPushesPerRow`). Before the awaited web push, as in `notifyChange`.
    for (const op of ops) {
        if (!opts.suppressGCalPushback && !opts.suppressGCalPushbackFor?.has(op._id)) {
            pushToGCalAndFanOutRecordedOps(op);
        }
    }

    // Web push: a single batch call keeps the per-device subscription lookup cheap. A transient
    // throw must not abort the caller mid-pipeline — log + continue (mirrors `notifyChange`).
    if (userId) {
        try {
            await notifyViaWebPush(userId, excludeDeviceId, ops, latestTs);
        } catch (err) {
            const opIds = ops.map((op) => op._id);
            console.error('[notify-change] notifyViaWebPush failed; continuing', { opIds, err });
        }
    }

    if (!opts.suppressWebhooks) {
        ops.forEach(enqueueWebhooksInBackground);
    }
}
