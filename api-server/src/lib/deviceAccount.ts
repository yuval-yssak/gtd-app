import { auth } from '../loaders/mainLoader.js';

/**
 * The account a request acts for, or null when it names one that is not signed in on this device.
 * On a multi-account device the session cookie points at whichever account was active last, so a
 * request names its own account; the device's multi-session cookies prove it may.
 */
export async function resolveDeviceAccount(headers: Headers, activeUserId: string, requestedUserId: string | undefined): Promise<string | null> {
    if (!requestedUserId || requestedUserId === activeUserId) {
        return activeUserId;
    }
    const sessions = await auth.api.listDeviceSessions({ headers });
    return sessions.some((session) => session.user.id === requestedUserId) ? requestedUserId : null;
}
