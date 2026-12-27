import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    BOOTSTRAP_TIMEOUT_MS,
    BootstrapRequiredError,
    fetchBootstrap,
    fetchDeviceStatus,
    fetchReplicaDigest,
    fetchReplicaRows,
    fetchReplicaVersions,
    fetchSyncOps,
    fetchVapidConfig,
    PULL_TIMEOUT_MS,
    PUSH_TIMEOUT_MS,
    pushSyncOps,
    ReplicaCheckUnsupportedError,
    registerPushEndpoint,
    reportReplicaCheck,
    SessionUserMismatchError,
    STATUS_PROBE_TIMEOUT_MS,
    SyncAuthError,
} from '../api/syncClient';
import type { SyncOperation } from '../types/MyDB';

function mockFetchResponse(status: number, body: unknown = {}): void {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) }));
}

/** A first-page pull request from `ts`, acknowledging the same cursor. */
function pullRequest(ts: string) {
    return { cursor: { ts, id: '' }, acked: { ts, id: '' }, deviceId: 'device-1', limit: 100, expectUserId: 'user-1' };
}

function stubOkFetch() {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) });
    vi.stubGlobal('fetch', fetchSpy);
    return fetchSpy;
}

function requestedUrl(fetchSpy: ReturnType<typeof vi.fn>): URL {
    const [call] = fetchSpy.mock.calls;
    if (!call) throw new Error('expected one fetch call');
    return new URL(String(call[0]));
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('pushSyncOps — the request body', () => {
    // The queue's own bookkeeping: a server whose op schema turns strict must never see it.
    it('carries each queued op without the push mark and the write ids', async () => {
        const fetchSpy = stubOkFetch();
        const queued: SyncOperation = {
            id: 7,
            userId: 'user-1',
            entityType: 'item',
            entityId: 'item-1',
            opType: 'delete',
            queuedAt: '2030-01-01T00:00:00.000Z',
            snapshot: null,
            pushAttempted: true,
            writeIds: ['write-1', 'write-2'],
        };

        await pushSyncOps('device-1', [queued]);

        const [call] = fetchSpy.mock.calls;
        if (!call) throw new Error('expected one fetch call');
        const { pushAttempted: _mark, writeIds: _ids, ...sent } = queued;
        expect(JSON.parse(call[1].body)).toEqual({ deviceId: 'device-1', ops: [sent] });
    });
});

describe('pushSyncOps — the rows the server restamped', () => {
    const restampedRow = { entityType: 'item', entityId: 'item-1', pushedUpdatedTs: '2030-01-01T00:03:00.000Z', updatedTs: '2030-01-01T00:00:00.000Z' };

    it('returns the rows the answer names', async () => {
        mockFetchResponse(200, { ok: true, restamped: [restampedRow] });

        expect(await pushSyncOps('device-1', [])).toEqual([restampedRow]);
    });

    it('returns none from a server that predates the field', async () => {
        mockFetchResponse(200, { ok: true });

        expect(await pushSyncOps('device-1', [])).toEqual([]);
    });

    it('still succeeds when the body cannot be read — the server already applied the push', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('Unexpected end of JSON input')) }),
        );
        vi.spyOn(console, 'warn').mockImplementation(() => {});

        expect(await pushSyncOps('device-1', [])).toEqual([]);
    });

    it('warns, naming no content, when a 200 answer cannot be read: a restamp may have gone unheard', async () => {
        const unreadable = () => Promise.reject(new SyntaxError('Unexpected token < in JSON: <html>secret</html>'));
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: unreadable }));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        await pushSyncOps('device-1', []);

        expect(warn).toHaveBeenCalledExactlyOnceWith('[sync-push] 200 answer was unreadable; any restamped rows in it were not adopted', { opCount: 0 });
    });

    it('does not warn for a readable answer, with or without the field', async () => {
        mockFetchResponse(200, { ok: true });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        await pushSyncOps('device-1', []);

        expect(warn).not.toHaveBeenCalled();
    });
});

describe('syncClient — 401 handling', () => {
    it('pushSyncOps throws SyncAuthError on 401', async () => {
        mockFetchResponse(401);
        await expect(pushSyncOps('device-1', [])).rejects.toBeInstanceOf(SyncAuthError);
    });

    // Not `HttpStatusError`: that one says the changes were refused, this one that the cookie was on another account.
    it('pushSyncOps throws SessionUserMismatchError when the server says the session is another account', async () => {
        mockFetchResponse(400, { error: 'Op userId mismatch', code: 'session_user_mismatch' });
        await expect(pushSyncOps('device-1', [])).rejects.toBeInstanceOf(SessionUserMismatchError);
    });

    it('pushSyncOps keeps the status of any other 400, with or without a readable body', async () => {
        mockFetchResponse(400, { error: 'bad snapshot', code: 'invalid_snapshot' });
        await expect(pushSyncOps('device-1', [])).rejects.toMatchObject({ name: 'HttpStatusError', status: 400 });

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 400, json: () => Promise.reject(new SyntaxError('not JSON')) }));
        await expect(pushSyncOps('device-1', [])).rejects.toMatchObject({ name: 'HttpStatusError', status: 400 });
    });

    it('pushSyncOps throws a plain Error on other non-ok statuses', async () => {
        mockFetchResponse(500);
        const error = await pushSyncOps('device-1', []).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(SyncAuthError);
    });

    it('fetchBootstrap throws SyncAuthError on 401', async () => {
        mockFetchResponse(401);
        await expect(fetchBootstrap({ deviceId: 'device-1', expectUserId: 'user-1' })).rejects.toBeInstanceOf(SyncAuthError);
    });

    it('fetchSyncOps throws SyncAuthError on 401', async () => {
        mockFetchResponse(401);
        await expect(fetchSyncOps(pullRequest('2025-01-01T00:00:00.000Z'))).rejects.toBeInstanceOf(SyncAuthError);
    });
});

describe('syncClient — bootstrap deviceLabel', () => {
    it('fetchBootstrap sends deviceLabel as a query param when provided', async () => {
        const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) });
        vi.stubGlobal('fetch', fetchSpy);
        await fetchBootstrap({ deviceId: 'device-1', deviceLabel: 'Chrome on macOS', expectUserId: 'user-1' });
        const [url] = fetchSpy.mock.calls[0] as [string];
        expect(url).toContain('deviceId=device-1');
        // URLSearchParams form-encodes spaces as '+'
        expect(url).toContain('deviceLabel=Chrome+on+macOS');
    });

    it('fetchBootstrap omits deviceLabel from the URL when not provided', async () => {
        const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) });
        vi.stubGlobal('fetch', fetchSpy);
        await fetchBootstrap({ deviceId: 'device-1', expectUserId: 'user-1' });
        const [url] = fetchSpy.mock.calls[0] as [string];
        expect(url).not.toContain('deviceLabel');
    });
});

describe('syncClient — app version report', () => {
    it('fetchBootstrap reports the running build’s commit hash', async () => {
        const fetchSpy = stubOkFetch();
        await fetchBootstrap({ deviceId: 'device-1', expectUserId: 'user-1' });
        expect(requestedUrl(fetchSpy).searchParams.get('appVersion')).toBe(__COMMIT_HASH__);
    });

    it('fetchSyncOps reports the running build’s commit hash alongside the timezone', async () => {
        const fetchSpy = stubOkFetch();
        await fetchSyncOps(pullRequest('2025-01-01T00:00:00.000Z'));
        const { searchParams } = requestedUrl(fetchSpy);
        expect(searchParams.get('appVersion')).toBe(__COMMIT_HASH__);
        expect(searchParams.get('timezone')).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    });
});

describe('syncClient — reaped-device signals', () => {
    it('fetchSyncOps throws BootstrapRequiredError on 409 (device row missing server-side)', async () => {
        mockFetchResponse(409, { bootstrapRequired: true });
        await expect(fetchSyncOps(pullRequest('2025-01-01T00:00:00.000Z'))).rejects.toBeInstanceOf(BootstrapRequiredError);
    });

    it('fetchDeviceStatus returns the parsed registration flag', async () => {
        mockFetchResponse(200, { registered: false });
        await expect(fetchDeviceStatus('device-1')).resolves.toEqual({ registered: false });
    });

    it('fetchDeviceStatus throws SyncAuthError on 401 and a plain Error otherwise', async () => {
        mockFetchResponse(401);
        await expect(fetchDeviceStatus('device-1')).rejects.toBeInstanceOf(SyncAuthError);
        mockFetchResponse(500);
        const error = await fetchDeviceStatus('device-1').catch((e: unknown) => e);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(SyncAuthError);
    });
});

// A push that never completes used to pin the cross-context flush lock until Cloudflare's 100s origin
// timeout, stranding every other context's queued ops meanwhile. The request now carries a deadline.
describe('syncClient — push deadline', () => {
    it('pushSyncOps sends an abort signal so a hung request cannot hold the flush lock indefinitely', async () => {
        const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) });
        vi.stubGlobal('fetch', fetchSpy);
        await pushSyncOps('device-1', []);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        const [firstCall] = fetchSpy.mock.calls;
        if (!firstCall) throw new Error('expected one fetch call');
        const [, init] = firstCall as [string, RequestInit];
        expect(init.signal).toBeInstanceOf(AbortSignal);
        expect(init.signal?.aborted).toBe(false);
    });

    it('pushSyncOps surfaces a timeout abort as a plain Error naming the deadline (not SyncAuthError)', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('signal timed out', 'TimeoutError')));
        await expect(pushSyncOps('device-1', [])).rejects.toThrow(`${PUSH_TIMEOUT_MS}ms`);
        await expect(pushSyncOps('device-1', [])).rejects.not.toBeInstanceOf(SyncAuthError);
    });

    it('pushSyncOps rethrows non-timeout network failures unchanged', async () => {
        const networkFailure = new TypeError('Failed to fetch');
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(networkFailure));
        await expect(pushSyncOps('device-1', [])).rejects.toBe(networkFailure);
    });
});

/** A network that never answers ("lie-fi"), but honours an abort the way the browser's fetch does. */
function stubHangingFetch() {
    vi.stubGlobal(
        'fetch',
        vi.fn(
            (_url: string, init?: RequestInit) =>
                new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
                }),
        ),
    );
}

// A pull that never answers held the sync orchestrator's in-flight guard and the session gate until
// the browser gave up — minutes — so even after the network recovered nothing synced and the item
// badges stayed "Not verified". Each idempotent read now gives up on its own deadline.
describe('syncClient — read deadlines', () => {
    it.each([
        ['GET /sync/pull', PULL_TIMEOUT_MS, () => fetchSyncOps(pullRequest('1970-01-01T00:00:00.000Z'))],
        ['GET /sync/bootstrap', BOOTSTRAP_TIMEOUT_MS, () => fetchBootstrap({ deviceId: 'device-1', expectUserId: 'user-1' })],
        ['GET /sync/device-status', STATUS_PROBE_TIMEOUT_MS, () => fetchDeviceStatus('device-1')],
    ])('%s rejects, naming its deadline, when the server never answers', async (route, deadlineMs, request) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        stubHangingFetch();

        const settled = request().then(
            () => 'resolved',
            (err: unknown) => err,
        );
        await vi.advanceTimersByTimeAsync(deadlineMs);

        const outcome = await settled;
        expect(outcome).toBeInstanceOf(Error);
        expect(String(outcome)).toContain(`${route} timed out after ${deadlineMs}ms`);
    });

    // The pull is unpaginated: a device back from weeks offline downloads a large body over a slow
    // link. The deadline guards the hang (no headers ever), never a long but progressing download.
    it('GET /sync/pull still succeeds when headers arrive in time but the body takes longer than the deadline', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const payload = { ops: [], serverTs: '2026-11-16T10:00:00.000Z', serverId: '' };
        vi.stubGlobal(
            'fetch',
            vi.fn(async (_url: string, init?: RequestInit) => ({
                ok: true,
                status: 200,
                // Like the browser's body stream, the read dies if the request's signal aborts mid-download.
                json: () =>
                    new Promise((resolve, reject) => {
                        setTimeout(() => resolve(payload), PULL_TIMEOUT_MS * 2);
                        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
                    }),
            })),
        );

        const pulled = fetchSyncOps(pullRequest('1970-01-01T00:00:00.000Z'));
        await vi.advanceTimersByTimeAsync(PULL_TIMEOUT_MS * 2);

        await expect(pulled).resolves.toEqual(payload);
    });
});

describe('syncClient — pull paging', () => {
    it('fetchSyncOps sends the page size as `limit`', async () => {
        const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ ops: [], serverTs: '', serverId: '' }) });
        vi.stubGlobal('fetch', fetchSpy);

        await fetchSyncOps({ ...pullRequest('2025-01-01T00:00:00.000Z'), limit: 37 });

        const [firstCall] = fetchSpy.mock.calls;
        if (!firstCall) throw new Error('expected one fetch call');
        expect(new URL(String(firstCall[0])).searchParams.get('limit')).toBe('37');
    });
});

// Push registration is a connection-supervisor step: a hang there used to stall every later repair,
// and a 5xx answer used to count as "registered", so push stayed off for the page session.
describe('syncClient — push registration requests', () => {
    const subscription = { endpoint: 'https://push.example/1', keys: { p256dh: 'k', auth: 'a' } };

    it.each([
        ['GET /sync/config', () => fetchVapidConfig()],
        ['POST /push/subscribe', () => registerPushEndpoint('device-1', subscription)],
    ])('%s gives up once its deadline passes', async (route, request) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        stubHangingFetch();

        const settled = request().then(
            () => 'resolved',
            (err: unknown) => err,
        );
        await vi.advanceTimersByTimeAsync(STATUS_PROBE_TIMEOUT_MS);

        expect(String(await settled)).toContain(`${route} timed out after ${STATUS_PROBE_TIMEOUT_MS}ms`);
    });

    it('fetchVapidConfig throws on an error answer instead of reporting "no push configured"', async () => {
        mockFetchResponse(503);
        await expect(fetchVapidConfig()).rejects.toThrow('GET /sync/config 503');
    });

    it('fetchVapidConfig still reports a server without push keys as such', async () => {
        mockFetchResponse(200, { vapidPublicKey: null });
        await expect(fetchVapidConfig()).resolves.toEqual({ vapidPublicKey: null });
    });

    it('registerPushEndpoint throws on an error answer, so the step is retried', async () => {
        mockFetchResponse(500);
        await expect(registerPushEndpoint('device-1', subscription)).rejects.toThrow('POST /push/subscribe 500');
    });
});

// Each sync request names the account it syncs; the server refuses (412) a session that resolved to
// another account — a cookie switched mid-sync on a multi-account device.
describe('syncClient — expected account', () => {
    it.each([
        ['fetchSyncOps', () => fetchSyncOps(pullRequest('1970-01-01T00:00:00.000Z'))],
        ['fetchBootstrap', () => fetchBootstrap({ deviceId: 'device-1', expectUserId: 'user-1' })],
    ])('%s names the account it syncs', async (_name, request) => {
        const fetchSpy = stubOkFetch();

        await request();

        expect(requestedUrl(fetchSpy).searchParams.get('expectUserId')).toBe('user-1');
    });

    it.each([
        ['fetchSyncOps', () => fetchSyncOps(pullRequest('1970-01-01T00:00:00.000Z'))],
        ['fetchBootstrap', () => fetchBootstrap({ deviceId: 'device-1', expectUserId: 'user-1' })],
    ])('%s throws SessionUserMismatchError when the session belongs to another account', async (_name, request) => {
        mockFetchResponse(412, { error: 'session_user_mismatch' });

        await expect(request()).rejects.toBeInstanceOf(SessionUserMismatchError);
    });
});

describe('syncClient — the replica check', () => {
    const account = { deviceId: 'device-1', expectUserId: 'user-1' };
    const requests = [
        ['fetchReplicaDigest', () => fetchReplicaDigest(account, { types: ['item'], localDigest: '0123456789abcdef' })],
        ['fetchReplicaVersions', () => fetchReplicaVersions(account, { types: ['item'], buckets: [1] })],
        ['fetchReplicaRows', () => fetchReplicaRows(account, [{ entityType: 'item', entityId: 'item-1' }])],
        ['reportReplicaCheck', () => reportReplicaCheck(account, { outcome: 'matched', rows: [], rowsOmitted: 0 })],
    ] as const;

    function sentBody(fetchSpy: ReturnType<typeof vi.fn>): unknown {
        const [call] = fetchSpy.mock.calls;
        if (!call) throw new Error('expected one fetch call');
        return JSON.parse(call[1].body);
    }

    it('asks for the fingerprint naming the account, the types this build knows and its own digest', async () => {
        const fetchSpy = stubOkFetch();

        await fetchReplicaDigest(account, { types: ['item', 'routine'], localDigest: '0123456789abcdef' });

        const url = requestedUrl(fetchSpy);
        expect(url.pathname).toBe('/sync/digest');
        expect(Object.fromEntries(url.searchParams)).toEqual({
            deviceId: 'device-1',
            expectUserId: 'user-1',
            types: 'item,routine',
            localDigest: '0123456789abcdef',
        });
    });

    it('lists the versions of the named buckets', async () => {
        const rows = [{ entityType: 'item', entityId: 'item-1', version: '2026-01-01T00:00:00.000Z' }];
        const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ rows }) });
        vi.stubGlobal('fetch', fetchSpy);

        expect(await fetchReplicaVersions(account, { types: ['item'], buckets: [3, 9] })).toEqual(rows);

        expect(requestedUrl(fetchSpy).pathname).toBe('/sync/digest/rows');
        expect(sentBody(fetchSpy)).toEqual({ expectUserId: 'user-1', types: ['item'], buckets: [3, 9] });
    });

    it('fetches rows by reference', async () => {
        const fetchSpy = stubOkFetch();

        await fetchReplicaRows(account, [{ entityType: 'item', entityId: 'item-1' }]);

        expect(requestedUrl(fetchSpy).pathname).toBe('/sync/rows');
        expect(sentBody(fetchSpy)).toEqual({ expectUserId: 'user-1', refs: [{ entityType: 'item', entityId: 'item-1' }] });
    });

    it('reports with the device, the account and this build', async () => {
        const fetchSpy = stubOkFetch();
        const row = { entityType: 'item', entityId: 'item-1', kind: 'stale', localVersion: 'a', serverVersion: 'b', result: 'repaired' } as const;

        await reportReplicaCheck(account, { outcome: 'healed', rows: [row], rowsOmitted: 0 });

        expect(requestedUrl(fetchSpy).pathname).toBe('/sync/digest/report');
        // The device is named in the BODY: the server's report schema requires it there to find the device's row.
        expect(sentBody(fetchSpy)).toEqual({
            expectUserId: 'user-1',
            deviceId: 'device-1',
            outcome: 'healed',
            rows: [row],
            rowsOmitted: 0,
            appVersion: 'abc1234',
        });
    });

    describe.each(requests)('%s', (_name, send) => {
        it('says the server has no replica check when it answers 404', async () => {
            mockFetchResponse(404);

            await expect(send()).rejects.toBeInstanceOf(ReplicaCheckUnsupportedError);
        });

        it('says the session is gone when it answers 401', async () => {
            mockFetchResponse(401);

            await expect(send()).rejects.toBeInstanceOf(SyncAuthError);
        });

        it('says the account is not signed in here when it answers 412', async () => {
            mockFetchResponse(412);

            await expect(send()).rejects.toBeInstanceOf(SessionUserMismatchError);
        });

        it('sends the device id header and the session cookie', async () => {
            const fetchSpy = stubOkFetch();

            await send().catch(() => undefined);

            const [call] = fetchSpy.mock.calls;
            if (!call) throw new Error('expected one fetch call');
            expect(call[1]).toMatchObject({ credentials: 'include', headers: { 'X-Device-Id': 'device-1' } });
        });
    });
});
