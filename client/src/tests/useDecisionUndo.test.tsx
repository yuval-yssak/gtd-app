// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#api/syncClient', async () => await import('../api/syncClient.mock.ts'));

import {
    buildStageQueue,
    completeCurrentItem,
    currentQueueItemId,
    decidedItemIds,
    type StageDecision,
    type StageQueue,
} from '../components/weeklyReview/reviewFlowState';
import { useDecisionUndo } from '../components/weeklyReview/useDecisionUndo';
import { AppDataContext } from '../contexts/AppDataProvider';
import { buildMockAppData } from '../test-utils/storybookAppData';
import type { MyDB, StoredItem } from '../types/MyDB';
import { openTestDB } from './openTestDB';

const USER_ID = 'user-1';
const beforeDecision: StoredItem = {
    _id: 'x',
    userId: USER_ID,
    status: 'nextAction',
    title: 'Call the bank',
    createdTs: '2026-08-01T00:00:00.000Z',
    updatedTs: '2026-08-24T09:50:00.000Z',
};
const decided: StoredItem = { ...beforeDecision, status: 'done', updatedTs: '2026-08-24T09:59:00.000Z' };
const decision: StageDecision = { itemId: 'x', undo: { snapshot: beforeDecision } };

let db: IDBPDatabase<MyDB>;

beforeEach(async () => {
    db = await openTestDB();
    // An active account: the restore's own flush then takes the same-account path instead of a session lookup.
    await db.put('accounts', { id: USER_ID, email: 'u@example.com', name: 'U', image: null, provider: 'google', addedAt: 1 });
    await db.put('activeAccount', { userId: USER_ID }, 'active');
    await db.put('items', decided);
});

afterEach(() => {
    cleanup();
    db.close();
});

/**
 * The hook under a host that owns the queue, with the shared items snapshot driven by hand:
 * `showSnapshot` is one committed refresh, so a test decides which stale snapshots commit, and when.
 */
function renderUndo(shownAtClick: StoredItem[]) {
    const decidedQueue = completeCurrentItem(buildStageQueue(['x', 'y']), decision.undo);
    const live: { queue: StageQueue; failures: string[] } = { queue: decidedQueue, failures: [] };
    const refreshItems = vi.fn().mockResolvedValue(undefined);
    const shown = { items: shownAtClick };
    const onQueueChange = (updateQueue: (queue: StageQueue) => StageQueue) => {
        live.queue = updateQueue(live.queue);
    };
    const onUndoFailed = (message: string) => {
        live.failures.push(message);
    };
    const { result, rerender } = renderHook(() => useDecisionUndo({ db, onQueueChange, onUndone: () => {}, onUndoFailed }), {
        wrapper: ({ children }) => (
            <AppDataContext.Provider value={buildMockAppData({ allItems: shown.items, refreshItems })}>{children}</AppDataContext.Provider>
        ),
    });
    const showSnapshot = async (items: StoredItem[]) => {
        shown.items = items;
        await act(async () => rerender());
    };
    const showStoredRows = async () => showSnapshot(await db.getAll('items'));
    return {
        undo: () => act(() => result.current.undoDecisionNow(decision)),
        isUndoing: () => result.current.isUndoing,
        live,
        refreshItems,
        showSnapshot,
        showStoredRows,
    };
}

const isBackAtCursor = (queue: StageQueue) => currentQueueItemId(queue) === 'x' && !decidedItemIds(queue).includes('x');

/** Long enough for the hook's read of the stored row to have settled. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

describe('useDecisionUndo — when the undone item returns to the walk', () => {
    it('returns it once the snapshot shows the restored row', async () => {
        const host = renderUndo([decided]);

        await host.undo();
        await host.showStoredRows();

        await waitFor(() => expect(isBackAtCursor(host.live.queue)).toBe(true));
        expect(host.isUndoing()).toBe(false);
        expect((await db.get('items', 'x'))?.status).toBe('nextAction');
    });

    it('Undo pressed before the decision’s own refresh committed: the late snapshot of the decided row does not requeue', async () => {
        const host = renderUndo([beforeDecision]);

        await host.undo();
        await settle();
        expect(currentQueueItemId(host.live.queue)).toBe('y');
        await host.showSnapshot([decided]);
        await settle();

        expect(currentQueueItemId(host.live.queue)).toBe('y');
        expect(host.isUndoing()).toBe(true);

        await host.showStoredRows();
        await waitFor(() => expect(isBackAtCursor(host.live.queue)).toBe(true));
    });

    it('a change pulled before the restore was written does not requeue when its snapshot commits', async () => {
        const host = renderUndo([decided]);
        const pulled: StoredItem = { ...decided, title: 'Edited elsewhere', updatedTs: '2099-01-01T00:00:00.000Z' };

        await host.undo();
        await host.showSnapshot([pulled]);
        await settle();

        expect(currentQueueItemId(host.live.queue)).toBe('y');

        await host.showStoredRows();
        await waitFor(() => expect(isBackAtCursor(host.live.queue)).toBe(true));
    });

    it('asks for a fresh snapshot when the stored row changed without one (its timestamp was lowered after a push)', async () => {
        const host = renderUndo([decided]);

        await host.undo();
        const restored = await db.get('items', 'x');
        if (!restored) {
            throw new Error('expected the restored row');
        }
        await db.put('items', { ...restored, updatedTs: '2026-08-24T09:57:00.000Z' });
        host.refreshItems.mockClear();
        await host.showSnapshot([restored]);

        await waitFor(() => expect(host.refreshItems).toHaveBeenCalled());
        expect(currentQueueItemId(host.live.queue)).toBe('y');

        await host.showStoredRows();
        await waitFor(() => expect(isBackAtCursor(host.live.queue)).toBe(true));
    });

    it('reports a failure when the row is gone from the device', async () => {
        const host = renderUndo([decided]);

        await host.undo();
        await db.delete('items', 'x');
        await host.showSnapshot([]);

        await waitFor(() => expect(host.live.failures).toEqual(['Could not undo — the item no longer exists on this device.']));
        expect(host.isUndoing()).toBe(false);
    });
});
