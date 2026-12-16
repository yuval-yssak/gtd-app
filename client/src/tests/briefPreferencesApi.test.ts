/** Tests for the brief preferences wrapper (`src/api/briefPreferencesApi.ts`). Global fetch is replaced per-test. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BriefPreferencesApiError, fetchBriefLength, saveBriefLength } from '../api/briefPreferencesApi';

const fetchSpy = vi.fn<typeof fetch>();
const realFetch = globalThis.fetch;

beforeEach(() => {
    fetchSpy.mockReset();
    globalThis.fetch = fetchSpy;
});

afterEach(() => {
    globalThis.fetch = realFetch;
});

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function captureError(run: () => Promise<unknown>): Promise<BriefPreferencesApiError> {
    const err = await run().then(
        () => undefined,
        (thrown: unknown) => thrown,
    );
    if (!(err instanceof BriefPreferencesApiError)) {
        throw new Error('expected a BriefPreferencesApiError');
    }
    return err;
}

function lastCall() {
    const call = fetchSpy.mock.calls.at(-1);
    if (!call) {
        throw new Error('expected a fetch call');
    }
    const [input, init] = call;
    return { url: String(input), init };
}

describe('fetchBriefLength', () => {
    it('reads the preset from /account/brief-preferences with the session cookie', async () => {
        fetchSpy.mockResolvedValueOnce(json({ briefLength: 'detailed' }));
        expect(await fetchBriefLength()).toBe('detailed');
        expect(lastCall().url).toMatch(/\/account\/brief-preferences$/);
        expect(lastCall().init?.method).toBe('GET');
        expect(lastCall().init?.credentials).toBe('include');
    });

    it('rejects a body that names no known preset rather than guessing one', async () => {
        for (const body of [{ briefLength: 'enormous' }, {}, null, 'short']) {
            fetchSpy.mockResolvedValueOnce(json(body));
            expect(await captureError(fetchBriefLength)).toMatchObject({ status: 200 });
        }
    });
});

describe('saveBriefLength', () => {
    it('PUTs the preset and returns what the server stored', async () => {
        fetchSpy.mockResolvedValueOnce(json({ briefLength: 'short' }));
        expect(await saveBriefLength('short')).toBe('short');
        expect(lastCall().init?.method).toBe('PUT');
        expect(lastCall().init?.credentials).toBe('include');
        expect(JSON.parse(String(lastCall().init?.body))).toEqual({ briefLength: 'short' });
    });

    it('carries the HTTP status of a rejection', async () => {
        fetchSpy.mockResolvedValueOnce(json({ error: 'nope', code: 'invalid_brief_length' }, 400));
        expect(await captureError(() => saveBriefLength('short'))).toMatchObject({ status: 400, message: 'nope' });
        fetchSpy.mockResolvedValueOnce(new Response('gateway html', { status: 503 }));
        expect(await captureError(() => saveBriefLength('short'))).toMatchObject({ status: 503 });
    });

    it('turns a network failure or a timeout into status 0', async () => {
        fetchSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        expect(await captureError(() => saveBriefLength('short'))).toMatchObject({ status: 0 });
        fetchSpy.mockRejectedValueOnce(new DOMException('signal timed out', 'TimeoutError'));
        expect(await captureError(() => saveBriefLength('short'))).toMatchObject({ status: 0 });
    });
});
