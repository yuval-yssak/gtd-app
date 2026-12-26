import { describe, expect, it } from 'vitest';
import { parseRestampedRows } from '../api/restampedRows';

const row = { entityType: 'item', entityId: 'item-1', pushedUpdatedTs: '2030-01-01T00:03:00.000Z', updatedTs: '2030-01-01T00:00:00.000Z' };

describe('parseRestampedRows', () => {
    it('reads the rows a push answer names', () => {
        expect(parseRestampedRows({ ok: true, restamped: [row] })).toEqual([row]);
    });

    it.each([
        ['a server that predates the field', { ok: true }],
        ['an empty body', null],
        ['a body that is not an object', 'ok'],
        ['a field that is not a list', { ok: true, restamped: 'none' }],
    ])('reads no rows from %s', (_case, body) => {
        expect(parseRestampedRows(body)).toEqual([]);
    });

    it.each([
        ['an entity type this build does not know', { ...row, entityType: 'futureEntity' }],
        ['a missing id', { ...row, entityId: undefined }],
        ['a timestamp that is not a string', { ...row, updatedTs: 5 }],
        ['a missing pushed timestamp', { ...row, pushedUpdatedTs: undefined }],
        ['an entry that is not an object', null],
    ])('drops an entry with %s and keeps the rest', (_case, malformed) => {
        expect(parseRestampedRows({ restamped: [malformed, row] })).toEqual([row]);
    });

    it('keeps only the fields it knows', () => {
        expect(parseRestampedRows({ restamped: [{ ...row, extra: 'ignored' }] })).toEqual([row]);
    });
});
