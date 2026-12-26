import https from 'node:https';
import { Writable } from 'node:stream';
import { vi } from 'vitest';

/** A request the network never answers: it accepts the body, then only an abort ends it. */
function hungRequest() {
    return Object.assign(new Writable({ write: (_chunk, _encoding, done) => done() }), { abort: vi.fn() });
}

/**
 * Makes every outbound HTTPS request hang, as on a stalled socket, and shortens the client's request
 * timeout to `timeoutMs` so a test does not wait out the real one. `requestedTimeouts` holds the
 * timeouts the code under test asked for.
 */
export function hangGoogleRequests(timeoutMs: number) {
    const requests: ReturnType<typeof hungRequest>[] = [];
    const requestedTimeouts: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((requestedMs) => {
        requestedTimeouts.push(requestedMs);
        return realTimeout(timeoutMs);
    });
    vi.spyOn(https, 'request').mockImplementation(() => {
        const request = hungRequest();
        requests.push(request);
        return request as unknown as ReturnType<typeof https.request>;
    });
    return { requests, requestedTimeouts };
}
