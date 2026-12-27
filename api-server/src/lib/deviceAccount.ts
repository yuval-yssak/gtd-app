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

/** Error code a guarded sync request answers when the session belongs to another account. */
export const SESSION_USER_MISMATCH = 'session_user_mismatch';

/** Body of the 400 a pull or bootstrap answers when it names no account. */
export const EXPECT_USER_ID_REQUIRED = { error: 'expectUserId is required' };

/**
 * A pull, a bootstrap and every replica-check request must name the account they sync (`expectUserId`). On a multi-account device
 * another pass can switch the session cookie mid-sync, and a request that names no account would be
 * answered as that other account — its rows written into this account's replica. Every client since
 * 9a3767c names one (confirmed against 30 days of production logs, 2026-11-26 to 2026-12-26).
 * A missing or empty value is malformed (400) — answering it 412 would loop the caller forever.
 */
export function namedAccount(expectUserId: string | undefined): string | null {
    return expectUserId ? expectUserId : null;
}
