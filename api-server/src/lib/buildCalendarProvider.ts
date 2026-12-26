import { GoogleCalendarProvider, type GoogleProviderOptions } from '../calendarProviders/GoogleCalendarProvider.js';
import calendarIntegrationsDAO from '../dataAccess/calendarIntegrationsDAO.js';
import type { CalendarIntegrationInterface } from '../types/entities.js';

/** Creates a GoogleCalendarProvider that persists refreshed tokens back to MongoDB. */
export function buildCalendarProvider(integration: CalendarIntegrationInterface, userId: string, options: GoogleProviderOptions = {}): GoogleCalendarProvider {
    return new GoogleCalendarProvider(
        integration,
        (accessToken, refreshToken, expiry) =>
            calendarIntegrationsDAO.updateTokens({ id: integration._id, userId, accessToken, refreshToken, tokenExpiry: expiry }),
        options,
    );
}

/**
 * How long one HTTP request of a queued Google push may take. A row's pushes go out one at a time
 * (`gcalPushesPerRow` in notifyChange), so without a limit one stalled request would hold back every
 * later push of that row until the instance restarts.
 */
export const GCAL_PUSH_REQUEST_TIMEOUT_MS = 20_000;
