import { describe, expect, it } from 'vitest';
import { buildNotificationBody, parsePushPayload } from '../lib/pushNotification';

const rename = { entityType: 'item', opType: 'update', name: 'Call the bank' };
const capture = { entityType: 'item', opType: 'create', name: 'Buy milk' };

describe('buildNotificationBody', () => {
    it('names a single change', () => {
        expect(buildNotificationBody({ ops: [rename], opCount: 1 })).toBe('Updated: Call the bank');
    });

    it('counts the changes the payload only totals', () => {
        expect(buildNotificationBody({ ops: [rename, capture], opCount: 81 })).toBe('Updated: Call the bank · Added: Buy milk (+79 more)');
    });

    it('counts the listed changes when an older server sends no total', () => {
        expect(buildNotificationBody({ ops: [rename, capture, capture] })).toBe('Updated: Call the bank · Added: Buy milk (+1 more)');
    });

    it('falls back to a general line without details', () => {
        expect(buildNotificationBody({ ops: [] })).toBe('Your tasks have been updated from another device.');
    });
});

describe('parsePushPayload', () => {
    // iOS withdraws push permission from an app whose push handler shows nothing, so a bad payload must not throw.
    it.each([
        ['no data', undefined],
        ['data that is not JSON', { json: () => JSON.parse('<html>') as unknown }],
        ['JSON without a change list', { json: () => ({ type: 'update' }) }],
    ])('reads %s as a push without details', (_case, data) => {
        expect(parsePushPayload(data)).toMatchObject({ ops: [] });
    });
});
