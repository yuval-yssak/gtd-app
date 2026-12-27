// A Google request that never answers is cut off by the HTTP client itself, and the push fails the
// ordinary way: a retryable Sync issue. The abort ends our side only — a request Google had already
// accepted can still be applied there, which is why a cut-off create is relinked by its id.
import dayjs from 'dayjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleCalendarProvider } from '../calendarProviders/GoogleCalendarProvider.js';
import { categorizeGCalError } from '../lib/gcalErrorCategorization.js';
import { RETRYABLE_FAILURE_REASONS } from '../lib/opFailure.js';
import { makeIntegration } from './calendarTestKit.js';
import { hangGoogleRequests } from './hungGoogleRequests.js';

afterEach(() => {
    vi.restoreAllMocks();
});

// A token that is still valid: the provider goes straight to the Calendar call, no refresh first.
const integration = () => makeIntegration('user-timeout', { tokenExpiry: dayjs().add(1, 'hour').toISOString() });

const rejectionOf = (promise: Promise<unknown>) =>
    promise.then(
        () => {
            throw new Error('expected the request to fail');
        },
        (err: unknown) => err,
    );

describe('a Google request that never answers', () => {
    it('is aborted after the request timeout the provider was built with', async () => {
        const google = hangGoogleRequests({ requestTimeoutMs: 20_000, cutOffAfterMs: 30 });
        const provider = new GoogleCalendarProvider(integration(), undefined, { requestTimeoutMs: 20_000 });

        const err = await rejectionOf(provider.updateEvent('primary', 'evt-1', { title: 'Edited' }, 'UTC'));

        expect(String(err)).toMatch(/timeout|timed out/i);
        expect(google.requestedTimeouts).toEqual([20_000]);
        const [request] = google.requests;
        if (!request) throw new Error('expected one request');
        expect(request.abort).toHaveBeenCalled();
    });

    it('fails as a retryable sync issue', async () => {
        hangGoogleRequests({ requestTimeoutMs: 20_000, cutOffAfterMs: 30 });
        const provider = new GoogleCalendarProvider(integration(), undefined, { requestTimeoutMs: 20_000 });

        const err = await rejectionOf(provider.updateEvent('primary', 'evt-1', { title: 'Edited' }, 'UTC'));

        expect(RETRYABLE_FAILURE_REASONS.has(categorizeGCalError(err))).toBe(true);
    });

    it('is aborted while still refreshing an expired token', async () => {
        const google = hangGoogleRequests({ requestTimeoutMs: 20_000, cutOffAfterMs: 30 });
        const expired = makeIntegration('user-timeout', { tokenExpiry: dayjs().subtract(1, 'hour').toISOString() });
        const provider = new GoogleCalendarProvider(expired, undefined, { requestTimeoutMs: 20_000 });

        const err = await rejectionOf(provider.updateEvent('primary', 'evt-1', { title: 'Edited' }, 'UTC'));

        expect(String(err)).toMatch(/timeout|timed out/i);
        expect(google.requestedTimeouts[0]).toBe(20_000);
        expect(google.requests.every((request) => request.abort.mock.calls.length === 1)).toBe(true);
    });
});
