import { describe, expect, it } from 'vitest';
import type { RawOperation } from '../lib/applyOperation.js';
import { restampedRows } from '../lib/restampedRows.js';
import type { ItemInterface, OperationInterface } from '../types/entities.js';

const PUSHED_TS = '2030-01-01T00:05:00.000Z';
const STORED_TS = '2030-01-01T00:00:00.000Z';

const item = (itemId: string, updatedTs: string): ItemInterface => ({
    _id: itemId,
    user: 'user-1',
    status: 'inbox',
    title: 'Fast clock',
    createdTs: '2024-01-01T00:00:00.000Z',
    updatedTs,
});

const pushedUpdate = (itemId: string, updatedTs: string): RawOperation => ({
    entityType: 'item',
    entityId: itemId,
    opType: 'update',
    snapshot: item(itemId, updatedTs),
});

const serverOp = (raw: RawOperation, storedUpdatedTs?: string): OperationInterface => ({
    _id: `op-${raw.entityId}-${raw.opType}`,
    user: 'user-1',
    deviceId: 'dev-1',
    ts: STORED_TS,
    entityType: raw.entityType,
    entityId: raw.entityId,
    opType: raw.opType,
    snapshot: raw.snapshot && storedUpdatedTs ? { ...raw.snapshot, updatedTs: storedUpdatedTs } : null,
});

describe('restampedRows', () => {
    it('names a row whose pushed updatedTs the server clamped, with the value it stored', () => {
        const pushed = [pushedUpdate('item-1', PUSHED_TS)];

        const restamped = restampedRows(pushed, { ops: [serverOp(pushedUpdate('item-1', PUSHED_TS), STORED_TS)], outcomes: ['applied'] });

        expect(restamped).toEqual([{ entityType: 'item', entityId: 'item-1', pushedUpdatedTs: PUSHED_TS, updatedTs: STORED_TS }]);
    });

    it('names nothing when the pushed updatedTs was stored unchanged', () => {
        const pushed = [pushedUpdate('item-1', STORED_TS)];

        expect(restampedRows(pushed, { ops: [serverOp(pushed[0] as RawOperation, STORED_TS)], outcomes: ['applied'] })).toEqual([]);
    });

    it.each(['skipped_stale', 'skipped_missing', 'skipped_duplicate_key'] as const)('names nothing for a clamped op that was not stored (%s)', (outcome) => {
        const pushed = [pushedUpdate('item-1', PUSHED_TS)];

        expect(restampedRows(pushed, { ops: [serverOp(pushedUpdate('item-1', PUSHED_TS), STORED_TS)], outcomes: [outcome] })).toEqual([]);
    });

    it('names a row once when several ops of one batch pushed the same timestamp for it', () => {
        const pushed = [pushedUpdate('item-1', PUSHED_TS), pushedUpdate('item-1', PUSHED_TS)];
        const ops = pushed.map((raw) => serverOp(raw, STORED_TS));

        expect(restampedRows(pushed, { ops, outcomes: ['applied', 'applied'] })).toEqual([
            { entityType: 'item', entityId: 'item-1', pushedUpdatedTs: PUSHED_TS, updatedTs: STORED_TS },
        ]);
    });

    it('names each pushed timestamp when several ops of one batch were clamped for one row', () => {
        const laterPushedTs = '2030-01-01T00:07:00.000Z';
        const pushed = [pushedUpdate('item-1', PUSHED_TS), pushedUpdate('item-1', laterPushedTs)];
        const ops = pushed.map((raw) => serverOp(raw, STORED_TS));

        expect(restampedRows(pushed, { ops, outcomes: ['applied', 'applied'] })).toEqual([
            { entityType: 'item', entityId: 'item-1', pushedUpdatedTs: PUSHED_TS, updatedTs: STORED_TS },
            { entityType: 'item', entityId: 'item-1', pushedUpdatedTs: laterPushedTs, updatedTs: STORED_TS },
        ]);
    });

    it('names nothing for a row the same batch also deleted — no value is stored for it', () => {
        const deleted: RawOperation = { entityType: 'item', entityId: 'item-1', opType: 'delete', snapshot: null };
        const pushed = [pushedUpdate('item-1', PUSHED_TS), deleted];
        const ops = [serverOp(pushedUpdate('item-1', PUSHED_TS), STORED_TS), serverOp(deleted)];

        expect(restampedRows(pushed, { ops, outcomes: ['applied', 'applied'] })).toEqual([]);
    });

    it('keeps a row of another entity type that shares the deleted row’s id', () => {
        const deleted: RawOperation = { entityType: 'itemBrief', entityId: 'item-1', opType: 'delete', snapshot: null };
        const pushed = [pushedUpdate('item-1', PUSHED_TS), deleted];
        const ops = [serverOp(pushedUpdate('item-1', PUSHED_TS), STORED_TS), serverOp(deleted)];

        expect(restampedRows(pushed, { ops, outcomes: ['applied', 'applied'] })).toHaveLength(1);
    });
});
