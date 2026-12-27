import { describe, expect, it } from 'vitest';
import { HttpStatusError } from '../api/httpStatusError';
import { isNetworkFailure } from '../lib/networkFailure';

describe('isNetworkFailure', () => {
    it.each([
        ['Chrome', new TypeError('Failed to fetch')],
        ['Firefox', new TypeError('NetworkError when attempting to fetch resource.')],
        ['Safari', new TypeError('Load failed')],
        ['Node', new TypeError('fetch failed')],
        ['a deadline', new DOMException('No answer within 30000ms', 'TimeoutError')],
        ['an abort', new DOMException('The operation was aborted.', 'AbortError')],
    ])('%s: the server could not be reached', (_name, err) => {
        expect(isNetworkFailure(err)).toBe(true);
    });

    it.each([
        ['an answer from the server', new HttpStatusError('GET /sync/digest', 500)],
        ['a bug that is a TypeError', new TypeError("Cannot read properties of undefined (reading 'row')")],
        ['any other error', new RangeError('Invalid array length')],
        ['a storage error', new DOMException('The quota has been exceeded.', 'QuotaExceededError')],
        ['a non-error', 'fetch failed'],
    ])('%s is not a network failure', (_name, err) => {
        expect(isNetworkFailure(err)).toBe(false);
    });
});
