import https from 'node:https';
import { Writable } from 'node:stream';
import { onTestFinished, vi } from 'vitest';

/** A request the network never answers: it accepts the body, then only an abort ends it. */
function hungRequest() {
    return Object.assign(new Writable({ write: (_chunk, _encoding, done) => done() }), { abort: vi.fn() });
}

interface HungGoogle {
    /** The request timeout the code under test is expected to ask for; only this one is shortened. */
    requestTimeoutMs: number;
    /** How long such a request really waits before it is cut off, so a test does not sit out the real timeout. */
    cutOffAfterMs: number;
}

/**
 * Makes every outbound HTTPS request hang, as on a stalled socket, until the calling test ends.
 * A timeout of exactly `requestTimeoutMs` fires after `cutOffAfterMs` instead; every other timeout
 * (the driver's, a retry's) keeps its own length. `requestedTimeouts` holds every timeout asked for.
 */
export function hangGoogleRequests({ requestTimeoutMs, cutOffAfterMs }: HungGoogle) {
    const requests: ReturnType<typeof hungRequest>[] = [];
    const requestedTimeouts: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((requestedMs) => {
        requestedTimeouts.push(requestedMs);
        return realTimeout(requestedMs === requestTimeoutMs ? cutOffAfterMs : requestedMs);
    });
    const requestSpy = vi.spyOn(https, 'request').mockImplementation(() => {
        const request = hungRequest();
        requests.push(request);
        return request as unknown as ReturnType<typeof https.request>;
    });
    // Restored here, not left to the caller's `restoreAllMocks`: a file that forgets it would
    // carry a hung network and shortened timeouts into its next test.
    onTestFinished(() => {
        timeoutSpy.mockRestore();
        requestSpy.mockRestore();
    });
    return { requests, requestedTimeouts };
}
