import dayjs from 'dayjs';
import { GoogleCalendarProvider } from '../../calendarProviders/GoogleCalendarProvider.js';
import calendarIntegrationsDAO from '../../dataAccess/calendarIntegrationsDAO.js';
import { maybePushToGCal } from '../../lib/calendarPushback.js';
import type { ItemInterface, RoutineInterface } from '../../types/entities.js';

/**
 * Runs the real GCal pushback for a snapshot already written to Mongo — what /sync/push does
 * fire-and-forget after applying an op. Awaited here so the scenario can read Google right after.
 */
export async function pushSnapshot(
    userId: string,
    change: { entityType: 'item'; snapshot: ItemInterface } | { entityType: 'routine'; snapshot: RoutineInterface },
    opType: 'create' | 'update' = 'update',
): Promise<void> {
    await maybePushToGCal(
        {
            _id: `audit-op-${dayjs().valueOf()}`,
            user: userId,
            deviceId: 'sync-audit-device',
            ts: dayjs().toISOString(),
            entityType: change.entityType,
            entityId: change.snapshot._id ?? '',
            opType,
            snapshot: change.snapshot,
        },
        (integration, ownerId) =>
            new GoogleCalendarProvider(integration, (at, rt, exp) =>
                calendarIntegrationsDAO.updateTokens({ id: integration._id, userId: ownerId, accessToken: at, refreshToken: rt, tokenExpiry: exp }),
            ),
    );
}
