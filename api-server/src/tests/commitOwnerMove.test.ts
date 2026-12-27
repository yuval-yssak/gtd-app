/** Owner moves through the commit door: one transaction over two accounts. */

import { setTimeout as sleepFor } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountDeletedError, commitEntityChanges, commitOwnerMove } from '../lib/commitEntityChanges.js';
import type { OwnerMove } from '../lib/commitPlan.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import { entityTombstoneId, type ItemInterface } from '../types/entities.js';
import {
    ascending,
    commandsSentBy,
    createItem,
    deleteItem,
    failingAfterOpInsert,
    headOf,
    itemOf,
    liveStore,
    markDeleted,
    newCommitter,
    newUserId,
    opsOf,
    retitleItem,
    SERVER,
    storedItem,
    storedItems,
    tombstonesOf,
} from './commitTestKit.js';

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    await closeDataAccess();
});

const idOf = (item: ItemInterface) => item._id ?? '';

/** Moves the item as it is; the door puts it under the new owner. */
const moveItem = (entityId: string, change: (current: ItemInterface) => ItemInterface | 'unchanged' = (current) => current): OwnerMove => ({
    entityType: 'item',
    entityId,
    change,
});

/** An account that has committed `count` items through the door, so its head is `count`. */
async function accountWithItems(count: number) {
    const userId = newUserId();
    const rows = Array.from({ length: count }, () => itemOf(userId));
    await commitEntityChanges(userId, SERVER, rows.map(createItem));
    return { userId, rows };
}

const first = <T>(rows: readonly T[]): T => {
    const [row] = rows;
    if (!row) throw new Error('expected at least one row');
    return row;
};

describe('commitOwnerMove', () => {
    it('gives every one of its operations the time the run has left', async () => {
        const [from, to] = [await accountWithItems(1), await accountWithItems(1)];
        const sent = await commandsSentBy({ attemptBudgetMs: 1500 }, (committer) =>
            committer.commitOwnerMove(from.userId, to.userId, SERVER, [moveItem(idOf(first(from.rows)))]),
        );

        const inTheRun = sent.filter(({ name }) => name !== 'commitTransaction');
        // Rows, the deletion check, both counters read and set, the row, the tombstone the target may hold and the one the source gets, the two ops.
        expect(inTheRun.map(({ name }) => name)).toEqual(['find', 'aggregate', 'find', 'update', 'update', 'delete', 'update', 'insert']);
        const limits = inTheRun.map(({ maxTimeMS }) => maxTimeMS ?? Number.POSITIVE_INFINITY);
        expect(Math.max(...limits)).toBeLessThanOrEqual(1500);
        expect(Math.min(...limits)).toBeGreaterThan(0);
    });

    it('hands the row over at a revision past both heads, and leaves both accounts on that number', async () => {
        const [from, to] = [await accountWithItems(2), await accountWithItems(5)];
        const moving = first(from.rows);
        const result = await commitOwnerMove(from.userId, to.userId, { deviceId: 'device-1' }, [moveItem(idOf(moving))]);

        const moved = await storedItem(idOf(moving));
        expect(moved).toMatchObject({ user: to.userId, title: moving.title, rev: 6 });
        expect((moved?.updatedTs ?? '') > moving.updatedTs).toBe(true);
        expect([await headOf(from.userId), await headOf(to.userId)]).toEqual([6, 6]);
        expect(result).toMatchObject({ head: 6, moves: [{ outcome: 'moved', rev: 6, row: moved }] });
    });

    it('takes the numbers after the source’s head when that one is the higher', async () => {
        const [from, to] = [await accountWithItems(7), await accountWithItems(1)];
        const result = await commitOwnerMove(
            from.userId,
            to.userId,
            SERVER,
            from.rows.slice(0, 3).map((row) => moveItem(idOf(row))),
        );
        expect(result.moves.map((move) => ('rev' in move ? move.rev : null))).toEqual([8, 9, 10]);
        expect([await headOf(from.userId), await headOf(to.userId)]).toEqual([10, 10]);
    });

    it('leaves the source a tombstone at the row’s new revision, and a delete op carrying the row it held', async () => {
        const [from, to] = [await accountWithItems(1), await accountWithItems(1)];
        const moving = first(from.rows);
        const result = await commitOwnerMove(from.userId, to.userId, { deviceId: 'device-1' }, [moveItem(idOf(moving))]);

        expect(await tombstonesOf(from.userId)).toMatchObject([{ _id: entityTombstoneId(from.userId, 'item', idOf(moving)), entityId: moving._id, rev: 2 }]);
        expect(await tombstonesOf(to.userId)).toEqual([]);
        const [deleteOp] = (await opsOf(from.userId)).slice(-1);
        const [createOp] = (await opsOf(to.userId)).slice(-1);
        expect(deleteOp).toMatchObject({ deviceId: 'device-1', opType: 'delete', entityId: moving._id, snapshot: { user: from.userId, rev: 1 } });
        expect(createOp).toMatchObject({ deviceId: 'device-1', opType: 'create', entityId: moving._id, snapshot: { user: to.userId, rev: 2 } });
        // Ids, not timestamps: both legs can share a millisecond, and the id is what orders them then.
        expect((deleteOp?._id ?? '') < (createOp?._id ?? '')).toBe(true);
        expect(result.ops).toEqual([deleteOp, createOp]);
    });

    it('stores what the change makes of the row, without the notes anchor of its old account', async () => {
        const [from, to] = [await accountWithItems(1), await accountWithItems(0)];
        const moving = first(from.rows);
        await db
            .collection<ItemInterface>('items')
            .updateOne({ _id: idOf(moving) }, { $set: { notesEditedTs: '2026-01-01T00:00:00.000Z', peopleIds: ['p1'] } });

        await commitOwnerMove(from.userId, to.userId, SERVER, [moveItem(idOf(moving), ({ peopleIds: _notTheTargets, ...rest }) => rest)]);
        const moved = await storedItem(idOf(moving));
        expect(Object.keys(moved ?? {})).not.toEqual(expect.arrayContaining(['peopleIds', 'notesEditedTs']));
        expect(moved).toMatchObject({ user: to.userId });
    });

    it('reports a row the source does not hold, without calling its change, and commits nothing for it', async () => {
        const [from, to] = [await accountWithItems(1), await accountWithItems(1)];
        const calls = { count: 0 };
        const counting = moveItem(idOf(first(to.rows)), (current) => {
            calls.count += 1;
            return current;
        });
        const result = await commitOwnerMove(from.userId, to.userId, SERVER, [counting, moveItem(idOf(first(from.rows)), () => 'unchanged')]);

        expect(result).toMatchObject({ head: null, ops: [], moves: [{ outcome: 'not-owned' }, { outcome: 'unchanged' }] });
        expect(calls.count).toBe(0);
        expect([await headOf(from.userId), await headOf(to.userId)]).toEqual([1, 1]);
        expect(await tombstonesOf(from.userId)).toEqual([]);
    });

    it('numbers the next commit of each account past the move', async () => {
        const [from, to] = [await accountWithItems(1), await accountWithItems(4)];
        const moving = first(from.rows);
        await commitOwnerMove(from.userId, to.userId, SERVER, [moveItem(idOf(moving))]);

        const inSource = await commitEntityChanges(from.userId, SERVER, [createItem(itemOf(from.userId))]);
        const inTarget = await commitEntityChanges(to.userId, SERVER, [retitleItem(idOf(moving), 'Renamed by its new owner')]);
        expect([inSource.head, inTarget.head]).toEqual([6, 6]);
        expect(await storedItem(idOf(moving))).toMatchObject({ user: to.userId, title: 'Renamed by its new owner', rev: 6 });
    });

    it('takes the target’s tombstone away when the row comes back to an account that gave it up', async () => {
        const [alice, bob] = [await accountWithItems(1), await accountWithItems(0)];
        const moving = first(alice.rows);
        await commitOwnerMove(alice.userId, bob.userId, SERVER, [moveItem(idOf(moving))]);
        await commitOwnerMove(bob.userId, alice.userId, SERVER, [moveItem(idOf(moving))]);

        expect(await storedItem(idOf(moving))).toMatchObject({ user: alice.userId, rev: 3 });
        expect(await tombstonesOf(alice.userId)).toEqual([]);
        expect(await tombstonesOf(bob.userId)).toMatchObject([{ entityId: moving._id, rev: 3 }]);
        expect([await headOf(alice.userId), await headOf(bob.userId)]).toEqual([3, 3]);
    });

    it('keeps nothing in either account when it fails after its last write', async () => {
        const [from, to] = [await accountWithItems(1), await accountWithItems(1)];
        const moving = first(from.rows);
        const committer = newCommitter({}, failingAfterOpInsert(liveStore(), new Error('crashed before the commit')));

        await expect(committer.commitOwnerMove(from.userId, to.userId, SERVER, [moveItem(idOf(moving))])).rejects.toThrow('crashed before the commit');
        expect(await storedItem(idOf(moving))).toMatchObject({ user: from.userId, rev: 1 });
        expect([await headOf(from.userId), await headOf(to.userId)]).toEqual([1, 1]);
        expect([await tombstonesOf(from.userId), await opsOf(to.userId)]).toMatchObject([[], [{ opType: 'create' }]]);
    });

    it('refuses a move from an account to itself', async () => {
        const { userId, rows } = await accountWithItems(1);
        await expect(commitOwnerMove(userId, userId, SERVER, [moveItem(idOf(first(rows)))])).rejects.toThrow(/two different accounts/);
    });

    it('lets one server instance move rows both ways between two accounts at once: neither move waits for the other for good', async () => {
        const [alice, bob] = [await accountWithItems(3), await accountWithItems(3)];
        const committer = newCommitter();
        const bothWays = Promise.all([
            ...alice.rows.map((row) => committer.commitOwnerMove(alice.userId, bob.userId, SERVER, [moveItem(idOf(row))])),
            ...bob.rows.map((row) => committer.commitOwnerMove(bob.userId, alice.userId, SERVER, [moveItem(idOf(row))])),
        ]);
        const outcome = await Promise.race([bothWays.then(() => 'moved'), sleepFor(3000, 'still waiting')]);
        expect(outcome).toBe('moved');
        expect((await storedItems(alice.userId)).map(({ _id }) => _id).sort()).toEqual(bob.rows.map(idOf).sort());
        expect((await storedItems(bob.userId)).map(({ _id }) => _id).sort()).toEqual(alice.rows.map(idOf).sort());
    });

    it('stamps the moved row past the stamp it had when that one is ahead of the clock', async () => {
        const [from, to] = [await accountWithItems(0), await accountWithItems(0)];
        const ahead = itemOf(from.userId, { updatedTs: '2099-01-01T00:00:00.000Z' });
        await db.collection<ItemInterface>('items').insertOne(ahead);
        await commitOwnerMove(from.userId, to.userId, SERVER, [moveItem(idOf(ahead))]);
        expect(await storedItem(idOf(ahead))).toMatchObject({ user: to.userId, updatedTs: '2099-01-01T00:00:00.001Z' });
        expect(await tombstonesOf(from.userId)).toMatchObject([{ lastUpdatedTs: '2099-01-01T00:00:00.000Z' }]);
    });

    it('hands no row to an account whose deletion is recorded', async () => {
        const [from, to] = [await accountWithItems(1), await accountWithItems(0)];
        await markDeleted(to.userId);
        await expect(commitOwnerMove(from.userId, to.userId, SERVER, [moveItem(idOf(first(from.rows)))])).rejects.toBeInstanceOf(AccountDeletedError);
        expect(await storedItem(idOf(first(from.rows)))).toMatchObject({ user: from.userId });
        expect(await storedItems(to.userId)).toEqual([]);
    });

    it('moves a row exactly once when two server instances move it at once, to different accounts', async () => {
        const [from, bob, carol] = [await accountWithItems(1), await accountWithItems(0), await accountWithItems(0)];
        const moving = first(from.rows);
        const results = await Promise.all(
            [bob, carol].map((target) => newCommitter({ maxAttempts: 40 }).commitOwnerMove(from.userId, target.userId, SERVER, [moveItem(idOf(moving))])),
        );

        expect(results.map(({ moves }) => moves[0]?.outcome).sort()).toEqual(['moved', 'not-owned']);
        expect(await storedItems(from.userId)).toEqual([]);
        expect([...(await storedItems(bob.userId)), ...(await storedItems(carol.userId))]).toHaveLength(1);
        expect(await tombstonesOf(from.userId)).toHaveLength(1);
    });

    it('keeps every revision of both accounts distinct while they commit and move at once', async () => {
        const [alice, bob] = [await accountWithItems(6), await accountWithItems(6)];
        const instances = [newCommitter({ maxAttempts: 60 }), newCommitter({ maxAttempts: 60 })];
        const [one, two] = instances;
        if (!one || !two) throw new Error('expected two committers');
        const work = [
            ...alice.rows.slice(0, 3).map((row) => one.commitOwnerMove(alice.userId, bob.userId, SERVER, [moveItem(idOf(row))])),
            ...bob.rows.slice(0, 3).map((row) => two.commitOwnerMove(bob.userId, alice.userId, SERVER, [moveItem(idOf(row))])),
            ...alice.rows.slice(3).map((row) => two.commitEntityChanges(alice.userId, SERVER, [retitleItem(idOf(row), 'Edited meanwhile')])),
            ...bob.rows.slice(3).map((row) => one.commitEntityChanges(bob.userId, SERVER, [deleteItem(idOf(row))])),
        ];
        await Promise.all(work);

        const revsOf = async (userId: string) => [...(await storedItems(userId)), ...(await tombstonesOf(userId))].map(({ rev }) => rev ?? 0);
        const [aliceRevs, bobRevs] = [await revsOf(alice.userId), await revsOf(bob.userId)];
        expect(new Set(aliceRevs).size).toBe(aliceRevs.length);
        expect(new Set(bobRevs).size).toBe(bobRevs.length);
        expect(ascending(aliceRevs).at(-1)).toBeLessThanOrEqual((await headOf(alice.userId)) ?? 0);
        expect(ascending(bobRevs).at(-1)).toBeLessThanOrEqual((await headOf(bob.userId)) ?? 0);
        expect((await storedItems(alice.userId)).map(({ user }) => user)).toEqual(Array.from({ length: 6 }, () => alice.userId));
        expect(await storedItems(bob.userId)).toHaveLength(3);
        expect(await tombstonesOf(bob.userId)).toHaveLength(6);
    });
});
