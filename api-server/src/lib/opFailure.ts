import dayjs from 'dayjs';
import operationsDAO from '../dataAccess/operationsDAO.js';
import type { OperationInterface, OpFailureReason } from '../types/entities.js';

/** Failure reasons a Retry can still fix — the SyncIssuesPanel offers Retry for these, Dismiss only for the rest. */
export const RETRYABLE_FAILURE_REASONS: ReadonlySet<OpFailureReason> = new Set<OpFailureReason>([
    'transient_exhausted',
    'scope_missing',
    'edit_conflict',
    'calendar_missing',
]);

/** The fields `markOpFailed` writes — clearing them takes the op out of the SyncIssuesPanel. */
const FAILURE_MARKERS_UNSET = { syncFailed: '', failureReason: '', failureDetail: '', failedTs: '' } as const;

/**
 * Takes a failed op out of the SyncIssuesPanel WITHOUT removing it from the log, and says whether
 * this call was the one that did (false: no such op for this user, or it is not failed any more).
 *
 * The op row is the only copy of the change for a device that has not pulled it yet, so resolving
 * an issue must never delete it. `notApplied` is not a failure marker and stays: a quarantined op
 * remains excluded from every pull after its issue is cleared.
 */
export async function clearOpFailure(opId: string, userId: string): Promise<boolean> {
    const result = await operationsDAO.updateOne({ _id: opId, user: userId, syncFailed: true }, { $unset: FAILURE_MARKERS_UNSET });
    return result.modifiedCount === 1;
}

/**
 * Puts back the markers `clearOpFailure` removed from `failedOp` (the op as read before the clear) — for a retry whose replay broke before it could
 * record an outcome of its own. Without it the claim would leave the issue cleared although
 * nothing was pushed. Skipped when the op is failed again already: the replay's own, newer
 * verdict stands.
 */
export async function restoreOpFailure(failedOp: OperationInterface): Promise<void> {
    const { syncFailed, failureReason, failureDetail, failedTs } = failedOp;
    const markers = Object.fromEntries(Object.entries({ syncFailed, failureReason, failureDetail, failedTs }).filter(([, value]) => value !== undefined));
    await operationsDAO.updateOne({ _id: failedOp._id, user: failedOp.user, syncFailed: { $ne: true } }, { $set: markers });
}

/** failureDetail is shown in the SyncIssuesPanel — cap so a giant stack trace doesn't blow up the row. */
export const FAILURE_DETAIL_MAX_LEN = 200;

/**
 * Marks a persisted op row failed in place. Shared by every replay/pushback path that surfaces
 * failures through the SyncIssuesPanel (RSVP replay, GCal create-on-reassign, retry re-fires).
 */
export async function markOpFailed(opId: string, reason: OpFailureReason, detail: string): Promise<void> {
    const now = dayjs().toISOString();
    await operationsDAO.updateOne(
        { _id: opId },
        {
            $set: {
                syncFailed: true,
                failureReason: reason,
                failureDetail: detail.slice(0, FAILURE_DETAIL_MAX_LEN),
                failedTs: now,
            },
        },
    );
}
