import { Hono } from 'hono';
import { authenticateRequest } from '../auth/middleware.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import operationsDAO from '../dataAccess/operationsDAO.js';
import { buildCalendarProvider } from '../lib/buildCalendarProvider.js';
import { maybePushToGCal, retryRoutineOp } from '../lib/calendarPushback.js';
import { entityDisplayName } from '../lib/entityDisplayName.js';
import { notifyChanges } from '../lib/notifyChange.js';
import { clearOpFailure, RETRYABLE_FAILURE_REASONS, restoreOpFailure } from '../lib/opFailure.js';
import { replayRsvpOp } from '../lib/rsvpReplay.js';
import { hasAtLeastOne } from '../lib/typeUtils.js';
import type { AuthVariables } from '../types/authTypes.js';
import type { OperationInterface, OpFailureReason } from '../types/entities.js';

/**
 * Failure reasons that the SyncIssuesPanel can retry. Terminal failures (event deleted, uninvited)
 * cannot be made succeed by retrying — the panel only offers Dismiss for those entries.
 *
 * Source-of-truth note: this set mirrors the panel's UX contract. Adding a new `OpFailureReason`
 * enum value requires updating BOTH this set AND the client's failure-label map.
 */

interface IssueRow {
    _id: string;
    ts: string;
    opType: string;
    entityType: string;
    entityId: string;
    /** Human-readable name of the affected entity, so the panel can say WHICH item failed.
     *  Sourced from the op's snapshot; absent for snapshot-less ops (delete/rsvp) whose entity
     *  could not be resolved live either. */
    entityTitle?: string;
    /** When the op was marked failed. Drives both the panel's sort and its displayed timestamp —
     *  `ts` is unsuitable for display because retry bumps it. Absent on legacy rows. */
    failedTs?: string;
    /**
     * `updatedTs` of the snapshot the op carries. Two failed ops of one entity that agree on it are
     * one push the server received twice (the first answer never reached the device), and the panel
     * shows them as one row. Absent for an op without a snapshot.
     */
    snapshotUpdatedTs?: string;
    failureReason: OpFailureReason;
    failureDetail: string | undefined;
    retryable: boolean;
}

/** Null snapshot → no title; otherwise the entity's display label (title / name / brief text). */
function snapshotTitle(snapshot: OperationInterface['snapshot']): string | undefined {
    if (!snapshot) {
        return undefined;
    }
    return entityDisplayName(snapshot);
}

/**
 * Pure projection of a persisted op into the panel-facing row. Kept tiny so the route handler
 * reads top-to-bottom; the only branching is on the failureReason → retryable lookup.
 */
function toIssueRow(op: OperationInterface): IssueRow {
    // findArray's filter (`syncFailed: true`) guarantees the row was marked failed, but
    // `failureReason` is technically optional on the schema — fall back to `terminal` so a
    // malformed row still surfaces with a Dismiss-only affordance instead of crashing the panel.
    const reason: OpFailureReason = op.failureReason ?? 'terminal';
    const entityTitle = snapshotTitle(op.snapshot);
    return {
        _id: op._id,
        ts: op.ts,
        opType: op.opType,
        entityType: op.entityType,
        entityId: op.entityId,
        // Conditional spreads keep absent values out of the JSON entirely (no "entityTitle": null),
        // matching the optional fields on the client's SyncIssue mirror.
        ...(entityTitle !== undefined ? { entityTitle } : {}),
        ...(op.failedTs !== undefined ? { failedTs: op.failedTs } : {}),
        ...(op.snapshot ? { snapshotUpdatedTs: op.snapshot.updatedTs } : {}),
        failureReason: reason,
        failureDetail: op.failureDetail,
        retryable: RETRYABLE_FAILURE_REASONS.has(reason),
    };
}

/**
 * rsvp ops (and delete ops whose hydration missed) carry no snapshot, so their rows come out of
 * `toIssueRow` untitled. An rsvp always targets a live item, so a single owner-scoped batch fetch
 * fills those titles in. Rows whose item is genuinely gone stay untitled — nothing to show.
 * Titles are cosmetic: a failed lookup degrades to untitled rows, never a panel-wide 500.
 */
async function withLiveItemTitles(userId: string, rows: IssueRow[]): Promise<IssueRow[]> {
    const untitledIds = rows.filter((row) => row.entityTitle === undefined && row.entityType === 'item').map((row) => row.entityId);
    if (!hasAtLeastOne(untitledIds)) {
        return rows;
    }
    const items = await itemsDAO.findArray({ user: userId, _id: { $in: untitledIds } }, { projection: { _id: 1, title: 1 } }).catch((err: unknown) => {
        console.warn('[sync-issues] live title lookup failed, rows stay untitled', err);
        return [];
    });
    const titleById = new Map(items.map((item) => [item._id, item.title]));
    return rows.map((row) => {
        const title = titleById.get(row.entityId);
        return row.entityTitle === undefined && title !== undefined ? { ...row, entityTitle: title } : row;
    });
}

/** Re-runs the Google side-effect of an op whose retry was just claimed. Awaited so the response can report the outcome to the panel. */
async function replayClaimedOp(userId: string, op: OperationInterface): Promise<void> {
    if (op.opType === 'rsvp') {
        await replayRsvpOp(userId, op, buildCalendarProvider);
        return;
    }
    // A retried create stamps the Google link server-side; fan that op out so every device learns it.
    const recordedOps = op.entityType === 'routine' ? await retryRoutineOp(op, buildCalendarProvider) : await maybePushToGCal(op, buildCalendarProvider);
    await notifyChanges(recordedOps, { suppressGCalPushback: true });
}

export const syncIssuesRoutes = new Hono<{ Variables: AuthVariables }>()
    // ---------------------------------------------------------------------------
    // GET /sync/issues — list failed ops surfaced in the SyncIssuesPanel
    // ---------------------------------------------------------------------------
    // Scoped to the session user via `{ user, syncFailed: true }`. A tenant-isolation regression
    // here would let a logged-in attacker enumerate another user's failed ops; the test suite
    // pins this explicitly. Sort by `failedTs` desc when present, falling back to `ts` so legacy
    // rows without `failedTs` still get a deterministic ordering.
    .get('/', authenticateRequest, async (c) => {
        const { user } = c.get('session');
        const ops = await operationsDAO.findArray({ user: user.id, syncFailed: true }, { sort: { failedTs: -1, ts: -1 } });
        const issues = await withLiveItemTitles(user.id, ops.map(toIssueRow));
        return c.json({ issues });
    })

    // ---------------------------------------------------------------------------
    // POST /sync/issues/:opId/dismiss — clear an entry from the panel
    // ---------------------------------------------------------------------------
    // For terminal failures, the responseStatus has already been reverted server-side (rsvpReplay).
    // For retryable failures, dismissing means "I don't care about this anymore" — the op leaves
    // /sync/issues and the user accepts the GCal-side state drift.
    //
    // Only the failure markers go. The op stays in the log: it is how every device that has not
    // pulled it yet learns of the change, and deleting it here left those devices behind for good.
    .post('/:opId/dismiss', authenticateRequest, async (c) => {
        const { user } = c.get('session');
        // Owner-scoped: a forged opId for another user's op matches nothing — a 404, never a
        // cross-tenant write. So does an op that is not (or no longer) an issue.
        const wasDismissed = await clearOpFailure(c.req.param('opId'), user.id);
        if (!wasDismissed) {
            return c.json({ error: 'Issue not found' }, 404);
        }
        return c.json({ ok: true });
    })

    // ---------------------------------------------------------------------------
    // POST /sync/issues/:opId/retry — re-run a retryable op's GCal-side effect
    // ---------------------------------------------------------------------------
    // Loads the persisted op, validates it's still retryable, clears its failure markers, and
    // re-runs the appropriate replay path. On success the markers stay cleared (panel entry clears);
    // on failure the same replay path re-marks `syncFailed` and the row re-appears on next fetch.
    //
    // The op itself is never deleted, moved or copied. Devices are sent an op once, by its
    // `(ts, _id)` position: one whose cursor is past it already has it, one still behind will get
    // it. Retry used to republish the op under a fresh identity and delete the original — and, on
    // success, the republished row as well — so a device still behind never received the change.
    .post('/:opId/retry', authenticateRequest, async (c) => {
        const { user } = c.get('session');
        const opId = c.req.param('opId');
        const op = await operationsDAO.findOne({ _id: opId, user: user.id });
        if (!op) {
            return c.json({ error: 'Issue not found' }, 404);
        }
        if (!op.syncFailed) {
            return c.json({ error: 'Op is not in failed state' }, 400);
        }
        const reason = op.failureReason ?? 'terminal';
        if (!RETRYABLE_FAILURE_REASONS.has(reason)) {
            return c.json({ error: 'Op is not retryable' }, 400);
        }

        // Clearing the markers is also the claim on this retry: of two requests racing for one
        // issue only one clears them, so Google is pushed once. The replay path's `markOpFailed`
        // then lands on a clean slate.
        const isClaimed = await clearOpFailure(opId, user.id);
        if (!isClaimed) {
            return c.json({ error: 'Op is not in failed state' }, 400);
        }
        const { syncFailed: _sf, failureReason: _fr, failureDetail: _fd, failedTs: _ft, ...retried } = op;

        // A Google failure is recorded on the op by the replay itself. Anything thrown here is the
        // replay breaking before it reached a verdict (a database error, a bug): put the issue
        // back, or the claim above would leave it cleared with nothing pushed.
        await replayClaimedOp(user.id, retried).catch(async (err) => {
            await restoreOpFailure(op);
            throw err;
        });

        // Re-read the post-replay op. If `syncFailed` is back, the retry failed again and the
        // panel re-surfaces the same op.
        const postReplay = await operationsDAO.findOne({ _id: retried._id, user: user.id });
        if (postReplay?.syncFailed) {
            return c.json({ ok: false, failureReason: postReplay.failureReason }, 200);
        }
        return c.json({ ok: true });
    });
