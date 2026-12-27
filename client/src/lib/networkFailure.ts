import { isBrowserOffline } from './onlineStatus';

/** What `fetch` rejects with when no answer came: the wording differs per browser, the class does not. */
const FETCH_FAILURE = /fetch|network|load failed/i;
/** A request cut off by a deadline or an abort (api/deadlineSignal.ts). */
const CUT_OFF = ['TimeoutError', 'AbortError', 'NetworkError'];

/**
 * True when `err` says the server could not be reached — offline, no answer in time, a dropped
 * connection — as opposed to an answer the server gave or a bug in the caller. `fetch` reports a
 * network failure as a plain `TypeError`, the class a bug throws too, so the message decides.
 */
export function isNetworkFailure(err: unknown): boolean {
    if (err instanceof DOMException) {
        return CUT_OFF.includes(err.name);
    }
    return err instanceof TypeError && (FETCH_FAILURE.test(err.message) || isBrowserOffline());
}
