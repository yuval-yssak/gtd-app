import { API_SERVER } from '../constants/globals';
import { BRIEF_LENGTHS, type BriefLength } from '../lib/briefLength';
import { asLooseObject } from '../lib/wireBody';

/**
 * HTTP wrapper for the session-authed brief preferences (`/account/brief-preferences`): Settings
 * reads and changes the account's default brief display length. First-party `credentials: 'include'`
 * fetches — the caller pins the session with `withActiveAccountSession`, so the preset lands on
 * the account the page is showing.
 */

/** Kept below `withSessionGate`'s 10 s escape hatch (`db/syncHelpers.ts`), like the other pinned calls. */
const BRIEF_PREFERENCES_TIMEOUT_MS = 8_000;

/** `status` is the HTTP status; 0 means the request never got an answer (offline, timeout). */
export class BriefPreferencesApiError extends Error {
    readonly status: number;
    constructor(message: string, failure: { status: number }) {
        super(message);
        this.name = 'BriefPreferencesApiError';
        this.status = failure.status;
    }
}

async function toApiError(response: Response): Promise<BriefPreferencesApiError> {
    const body = asLooseObject<'error'>(await response.json().catch(() => undefined));
    const message = typeof body?.error === 'string' ? body.error : `brief preferences API error ${response.status}`;
    return new BriefPreferencesApiError(message, { status: response.status });
}

/** One credentialed request; a network failure or timeout becomes a status-0 error. */
async function request(method: 'GET' | 'PUT', body?: unknown): Promise<unknown> {
    const response = await fetch(`${API_SERVER}/account/brief-preferences`, {
        method,
        credentials: 'include',
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(BRIEF_PREFERENCES_TIMEOUT_MS),
    }).catch((err: unknown) => {
        throw new BriefPreferencesApiError(err instanceof Error ? err.message : 'network error', { status: 0 });
    });
    if (!response.ok) {
        throw await toApiError(response);
    }
    return response.json();
}

function parseBriefLength(body: unknown): BriefLength {
    const stored = asLooseObject<'briefLength'>(body)?.briefLength;
    const briefLength = BRIEF_LENGTHS.find((length) => length === stored);
    if (briefLength === undefined) {
        throw new BriefPreferencesApiError('unexpected brief preferences response', { status: 200 });
    }
    return briefLength;
}

export async function fetchBriefLength(): Promise<BriefLength> {
    return parseBriefLength(await request('GET'));
}

/** Stores the account's default brief display length; briefs are already written at every length, so nothing is regenerated. */
export async function saveBriefLength(briefLength: BriefLength): Promise<BriefLength> {
    return parseBriefLength(await request('PUT', { briefLength }));
}
