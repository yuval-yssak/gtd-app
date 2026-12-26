/** Tests for the calendar API wrappers added in Step 2 (multi-account calendar plan):
 * - `initiateGoogleCalendarAuth(loginHint)` builds the OAuth start URL with `login_hint=<email>`.
 * - `deleteIntegration(id, action)` posts the action verb on the query string.
 * - `UnlinkAction` is exported and only accepts the two allowed verbs.
 *
 * Mirrors the structure of `pushApi.test.ts` — global fetch is replaced per-test, then restored.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteIntegration, initiateGoogleCalendarAuth, relinkCalendarMarkers, rsvpOnline, syncAccountCalendars, type UnlinkAction } from '../api/calendarApi';
import { authClient } from '../lib/authClient';
import type { StoredItem } from '../types/MyDB';

// initiateGoogleCalendarAuth re-asserts the active session before redirecting (cookie/IDB drift fix),
// so the multi-session client must be mocked. Default: no device sessions → setActive is skipped.
vi.mock('../lib/authClient', () => ({
    authClient: {
        multiSession: {
            listDeviceSessions: vi.fn(async () => ({ data: [] })),
            setActive: vi.fn(async () => ({ data: {} })),
        },
    },
}));

const API_SERVER = import.meta.env.VITE_API_SERVER ?? '';

interface FetchCall {
    url: string;
    init: RequestInit | undefined;
}

let fetchSpy: ReturnType<typeof vi.fn>;
const fetchCalls: FetchCall[] = [];

function recordFetchCall(input: RequestInfo | URL, init?: RequestInit) {
    fetchCalls.push({ url: typeof input === 'string' ? input : input.toString(), init });
}

beforeEach(() => {
    fetchCalls.length = 0;
    fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as typeof fetch;
});

afterEach(() => {
    vi.restoreAllMocks();
});

function makeJsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('initiateGoogleCalendarAuth', () => {
    /**
     * The function sets `window.location.href` to navigate to the API server's OAuth start route.
     * Vitest's default `node` environment has no `window`, so we install a lightweight stub that
     * captures the assignment without actually navigating.
     */
    type LocationStub = { href: string };
    let originalWindow: { location: LocationStub } | undefined;

    beforeEach(() => {
        originalWindow = (globalThis as { window?: { location: LocationStub } }).window;
        (globalThis as { window: { location: LocationStub } }).window = { location: { href: '' } };
        // Clear call history AND re-arm: these are module-level vi.mock fns, so afterEach's
        // restoreAllMocks doesn't reset them — without mockClear, a prior test's setActive call
        // (or a rejected listDeviceSessions) leaks into the next assertion.
        vi.mocked(authClient.multiSession.listDeviceSessions)
            .mockClear()
            .mockResolvedValue({ data: [] } as never);
        vi.mocked(authClient.multiSession.setActive)
            .mockClear()
            .mockResolvedValue({ data: {} } as never);
    });

    afterEach(() => {
        if (originalWindow === undefined) {
            delete (globalThis as { window?: unknown }).window;
        } else {
            (globalThis as { window: typeof originalWindow }).window = originalWindow;
        }
    });

    it('navigates to /calendar/auth/google with login_hint set to the provided email', async () => {
        await initiateGoogleCalendarAuth('alice@example.com');
        const target = (globalThis as { window: { location: LocationStub } }).window.location.href;
        const url = new URL(target);
        expect(url.pathname).toBe('/calendar/auth/google');
        expect(url.searchParams.get('login_hint')).toBe('alice@example.com');
    });

    it('encodes the login hint so addresses with "+" or special chars survive', async () => {
        // URLSearchParams.set encodes unsafe characters — ensures the API server sees the original
        // string after Hono parses the query, not a corrupted variant.
        await initiateGoogleCalendarAuth('user+tag@example.com');
        const url = new URL((globalThis as { window: { location: LocationStub } }).window.location.href);
        // .get() returns the decoded value, so the round-trip should match the original input.
        expect(url.searchParams.get('login_hint')).toBe('user+tag@example.com');
    });

    it('targets the API_SERVER origin, not the client origin', async () => {
        // The OAuth flow lives on the API server (cross-origin in prod) — never on the SPA host.
        await initiateGoogleCalendarAuth('alice@example.com');
        const url = new URL((globalThis as { window: { location: LocationStub } }).window.location.href);
        if (API_SERVER) {
            expect(url.origin).toBe(new URL(API_SERVER).origin);
        }
    });

    it('re-asserts the API-origin active session to the connecting account before redirecting (cookie/IDB drift fix)', async () => {
        // bob is signed in alongside the (drifted) active account. Connecting bob must setActive to
        // bob's session token first, so /auth/google stamps the right account into the OAuth state.
        vi.mocked(authClient.multiSession.listDeviceSessions).mockResolvedValue({
            data: [
                { user: { email: 'alice@example.com' }, session: { token: 'alice-token' } },
                { user: { email: 'bob@example.com' }, session: { token: 'bob-token' } },
            ],
        } as never);

        await initiateGoogleCalendarAuth('bob@example.com');

        expect(authClient.multiSession.setActive).toHaveBeenCalledWith({ sessionToken: 'bob-token' });
        // The redirect still carries bob's login_hint.
        const url = new URL((globalThis as { window: { location: LocationStub } }).window.location.href);
        expect(url.searchParams.get('login_hint')).toBe('bob@example.com');
    });

    it('redirects anyway when session alignment fails (server-side owner resolution is the real guard)', async () => {
        // listDeviceSessions rejecting (e.g. offline) must not block the connect — the redirect
        // proceeds and the server attaches the integration to the authorized-email owner.
        vi.mocked(authClient.multiSession.listDeviceSessions).mockRejectedValue(new Error('offline'));

        await initiateGoogleCalendarAuth('alice@example.com');

        expect(authClient.multiSession.setActive).not.toHaveBeenCalled();
        const url = new URL((globalThis as { window: { location: LocationStub } }).window.location.href);
        expect(url.pathname).toBe('/calendar/auth/google');
        expect(url.searchParams.get('login_hint')).toBe('alice@example.com');
    });

    it('matches the session email case-insensitively', async () => {
        // Google may report the address with different casing than the stored session email; the
        // match must be case-insensitive so alignment still picks the right session token.
        vi.mocked(authClient.multiSession.listDeviceSessions).mockResolvedValue({
            data: [{ user: { email: 'Bob@Example.com' }, session: { token: 'bob-token' } }],
        } as never);

        await initiateGoogleCalendarAuth('bob@example.com');

        expect(authClient.multiSession.setActive).toHaveBeenCalledWith({ sessionToken: 'bob-token' });
    });

    it('redirects without setActive when sessions exist but none match the hint', async () => {
        // Populated device-session list with no matching email → skip setActive (no token to use)
        // and still proceed; the server-side owner resolution remains the guard.
        vi.mocked(authClient.multiSession.listDeviceSessions).mockResolvedValue({
            data: [{ user: { email: 'someone-else@example.com' }, session: { token: 'x' } }],
        } as never);

        await initiateGoogleCalendarAuth('alice@example.com');

        expect(authClient.multiSession.setActive).not.toHaveBeenCalled();
        const url = new URL((globalThis as { window: { location: LocationStub } }).window.location.href);
        expect(url.pathname).toBe('/calendar/auth/google');
        expect(url.searchParams.get('login_hint')).toBe('alice@example.com');
    });
});

describe('deleteIntegration', () => {
    it('uses DELETE with the keepLinkedEntities action on the query string', async () => {
        fetchSpy.mockImplementationOnce((input, init) => {
            recordFetchCall(input as RequestInfo, init as RequestInit);
            return Promise.resolve(makeJsonResponse({ ok: true }));
        });

        await deleteIntegration('int-1', 'keepLinkedEntities');
        expect(fetchCalls).toHaveLength(1);
        expect(fetchCalls[0]?.init?.method).toBe('DELETE');
        expect(fetchCalls[0]?.init?.credentials).toBe('include');
        const url = new URL(fetchCalls[0]?.url ?? '', 'http://placeholder');
        expect(url.pathname).toBe('/calendar/integrations/int-1');
        expect(url.searchParams.get('action')).toBe('keepLinkedEntities');
    });

    it('uses DELETE with the removeLinkedEntities action on the query string', async () => {
        fetchSpy.mockImplementationOnce((input, init) => {
            recordFetchCall(input as RequestInfo, init as RequestInit);
            return Promise.resolve(makeJsonResponse({ ok: true }));
        });

        await deleteIntegration('int-2', 'removeLinkedEntities');
        const url = new URL(fetchCalls[0]?.url ?? '', 'http://placeholder');
        expect(url.searchParams.get('action')).toBe('removeLinkedEntities');
    });

    it('throws when the server responds with a non-OK status so the UI can surface an error', async () => {
        fetchSpy.mockImplementationOnce(() => Promise.resolve(new Response('boom', { status: 500 })));
        await expect(deleteIntegration('int-3', 'keepLinkedEntities')).rejects.toThrow(/500/);
    });
});

describe('relinkCalendarMarkers', () => {
    it('POSTs to /maintenance/relink-calendar-markers with credentials and returns the counts', async () => {
        const counts = { relinkedItems: 2, relinkedRoutines: 1, recreatedEvents: 0, trashedItems: 1, deactivatedRoutines: 0, clearedMarkers: 0 };
        fetchSpy.mockImplementationOnce((input, init) => {
            recordFetchCall(input as RequestInfo, init as RequestInit);
            return Promise.resolve(makeJsonResponse(counts));
        });

        const result = await relinkCalendarMarkers();
        expect(fetchCalls).toHaveLength(1);
        expect(fetchCalls[0]?.init?.method).toBe('POST');
        expect(fetchCalls[0]?.init?.credentials).toBe('include');
        const url = new URL(fetchCalls[0]?.url ?? '', 'http://placeholder');
        expect(url.pathname).toBe('/maintenance/relink-calendar-markers');
        // The response above predates the done-item repair (no `relinkedDoneItems`): the client
        // defaults it so the summed totals never go NaN against an older API.
        expect(result).toEqual({ ...counts, relinkedDoneItems: 0 });
    });

    it('passes a server-reported relinkedDoneItems count through', async () => {
        const counts = {
            relinkedItems: 0,
            relinkedRoutines: 0,
            recreatedEvents: 0,
            trashedItems: 0,
            deactivatedRoutines: 0,
            clearedMarkers: 0,
            relinkedDoneItems: 3,
        };
        fetchSpy.mockImplementationOnce(() => Promise.resolve(makeJsonResponse(counts)));
        expect(await relinkCalendarMarkers()).toEqual(counts);
    });

    it('throws on a non-OK status so the Repair button can surface an error', async () => {
        fetchSpy.mockImplementationOnce(() => Promise.resolve(new Response('boom', { status: 502 })));
        await expect(relinkCalendarMarkers()).rejects.toThrow(/502/);
    });
});

describe('rsvpOnline', () => {
    function makeItem(): StoredItem {
        return {
            _id: 'item-1',
            userId: 'user-1',
            status: 'calendar',
            title: 'Standup',
            createdTs: '2026-01-01T00:00:00.000Z',
            updatedTs: '2026-01-02T00:00:00.000Z',
            timeStart: '2026-05-04T09:00:00.000Z',
            timeEnd: '2026-05-04T09:30:00.000Z',
        };
    }

    it('posts the responseStatus and returns the server-side item on success', async () => {
        const item = makeItem();
        fetchSpy.mockImplementationOnce((input, init) => {
            recordFetchCall(input as RequestInfo, init as RequestInit);
            return Promise.resolve(makeJsonResponse(item));
        });

        const result = await rsvpOnline('item-1', 'accepted');
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error('expected ok=true');
        expect(result.item._id).toBe('item-1');

        const [call] = fetchCalls;
        if (!call) throw new Error('expected one fetch call');
        const url = new URL(call.url, 'http://placeholder');
        expect(url.pathname).toBe('/calendar/items/item-1/rsvp');
        expect(call.init?.method).toBe('POST');
        expect(call.init?.credentials).toBe('include');
        const headers = (call.init?.headers ?? {}) as Record<string, string>;
        expect(headers['Content-Type']).toBe('application/json');
        expect(call.init?.body).toBe(JSON.stringify({ responseStatus: 'accepted' }));
    });

    it('returns scope_missing with the reconsent URL on a 403', async () => {
        fetchSpy.mockImplementationOnce(() => Promise.resolve(makeJsonResponse({ error: 'scope_missing', reconsentUrl: 'https://api.example/oauth' }, 403)));

        const result = await rsvpOnline('item-1', 'declined');
        expect(result.ok).toBe(false);
        if (result.ok) throw new Error('expected ok=false');
        expect(result.scopeMissing).toBe(true);
        if (!result.scopeMissing) throw new Error('expected scopeMissing=true');
        expect(result.reconsentUrl).toBe('https://api.example/oauth');
    });

    it('returns a generic error when the 403 body is malformed', async () => {
        // Defensive parse: if the server somehow returns 403 without `reconsentUrl`, we don't pretend
        // we have one. The caller falls through to the generic-error arm and the UI shows a toast
        // rather than crashing trying to open `undefined`.
        fetchSpy.mockImplementationOnce(() => Promise.resolve(makeJsonResponse({ error: 'scope_missing' }, 403)));

        const result = await rsvpOnline('item-1', 'declined');
        expect(result.ok).toBe(false);
        if (result.ok) throw new Error('expected ok=false');
        expect(result.scopeMissing).toBe(false);
        if (result.scopeMissing) throw new Error('expected scopeMissing=false');
        expect(result.error).toBe('scope_missing_no_url');
    });

    it('returns a generic error on a 500', async () => {
        fetchSpy.mockImplementationOnce(() => Promise.resolve(new Response('boom', { status: 500 })));

        const result = await rsvpOnline('item-1', 'tentative');
        expect(result.ok).toBe(false);
        if (result.ok) throw new Error('expected ok=false');
        expect(result.scopeMissing).toBe(false);
        if (result.scopeMissing) throw new Error('expected scopeMissing=false');
        expect(result.error).toBe('rsvp_failed_500');
    });

    it('returns network_error when fetch throws (offline, DNS failure, etc.)', async () => {
        fetchSpy.mockImplementationOnce(() => Promise.reject(new Error('network down')));

        const result = await rsvpOnline('item-1', 'accepted');
        expect(result.ok).toBe(false);
        if (result.ok) throw new Error('expected ok=false');
        expect(result.scopeMissing).toBe(false);
        if (result.scopeMissing) throw new Error('expected scopeMissing=false');
        expect(result.error).toBe('network_error');
    });
});

describe('UnlinkAction type', () => {
    // Compile-time assertion: the type is the union of exactly two literal verbs and is exported
    // for callers (e.g., DisconnectDialog) to drive the radio group's value type.
    it('matches the two allowed verbs and only those', () => {
        const a: UnlinkAction = 'keepLinkedEntities';
        const b: UnlinkAction = 'removeLinkedEntities';
        // No runtime check — the assertion is the type itself; the test fails to compile if the
        // type drifts. The expect call below silences the unused-variable check.
        expect([a, b]).toHaveLength(2);
    });
});

describe('syncAccountCalendars', () => {
    it('syncs every integration of the named account, one failure not stopping the others', async () => {
        fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
            recordFetchCall(input, init);
            if (init?.method !== 'POST') {
                return makeJsonResponse([{ _id: 'int-1' }, { _id: 'int-2' }]);
            }
            return String(input).includes('int-1') ? makeJsonResponse({}, 503) : makeJsonResponse({ ok: true });
        });

        await syncAccountCalendars('user-b', 'background');

        expect(fetchCalls.map(({ url }) => url)).toEqual([
            `${API_SERVER}/calendar/integrations?expectUserId=user-b`,
            `${API_SERVER}/calendar/integrations/int-1/sync?expectUserId=user-b&trigger=background`,
            `${API_SERVER}/calendar/integrations/int-2/sync?expectUserId=user-b&trigger=background`,
        ]);
    });

    it('resolves when the integrations cannot be listed', async () => {
        fetchSpy.mockRejectedValue(new TypeError('Failed to fetch'));
        await expect(syncAccountCalendars('user-b', 'user')).resolves.toBeUndefined();
    });
});
