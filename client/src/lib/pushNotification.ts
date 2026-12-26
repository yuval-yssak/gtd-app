import { hasAtLeastOne } from './typeUtils';

/** What the server's web push says about the changes it announces. */
interface PushOpSummary {
    entityType: string;
    opType: string;
    name: string | null;
}

export interface PushPayload {
    /** The first few changes. */
    ops: PushOpSummary[];
    /** How many there are in all; absent from servers that listed every one. */
    opCount?: number;
}

function opTypeVerb(opType: string): string {
    return opType === 'create' ? 'Added' : opType === 'delete' ? 'Deleted' : 'Updated';
}

function formatOp({ opType, name }: PushOpSummary): string {
    return name ? `${opTypeVerb(opType)}: ${name}` : `${opTypeVerb(opType)} item`;
}

export function buildNotificationBody({ ops, opCount = ops.length }: PushPayload): string {
    if (!hasAtLeastOne(ops)) {
        return 'Your tasks have been updated from another device.';
    }
    const previews = ops.slice(0, 2).map(formatOp);
    const unlisted = opCount - previews.length;
    return previews.join(' · ') + (unlisted > 0 ? ` (+${unlisted} more)` : '');
}

/** Never throws: whatever arrived, the push handler must still show a notification. */
export function parsePushPayload(data: { json(): unknown } | null | undefined): PushPayload {
    try {
        const payload = data?.json() as Partial<PushPayload> | null | undefined;
        return Array.isArray(payload?.ops) ? { ...payload, ops: payload.ops } : { ops: [] };
    } catch {
        return { ops: [] };
    }
}
