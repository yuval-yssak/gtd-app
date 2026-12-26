import type { IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getPeopleAcrossUsers, getPeopleByUser } from '../db/personHelpers';
import type { MyDB, StoredPerson } from '../types/MyDB';
import { openTestDB } from './openTestDB';

const USER_ID = 'user-1';

function makePerson(id: string, overrides: Partial<StoredPerson> = {}): StoredPerson {
    return {
        _id: id,
        userId: USER_ID,
        name: `Person ${id}`,
        createdTs: '2025-01-01T00:00:00.000Z',
        updatedTs: '2025-01-01T00:00:00.000Z',
        ...overrides,
    };
}

let db: IDBPDatabase<MyDB>;

beforeEach(async () => {
    db = await openTestDB();
});

afterEach(() => {
    db.close();
});

describe('getPeopleByUser', () => {
    it('returns only people for the given userId', async () => {
        await db.put('people', makePerson('p1'));
        await db.put('people', makePerson('p2', { userId: 'other-user' }));
        await db.put('people', makePerson('p3'));

        const result = await getPeopleByUser(db, USER_ID);
        expect(result).toHaveLength(2);
        expect(result.map((p) => p._id).sort()).toEqual(['p1', 'p3']);
    });

    it('returns empty array when no people exist', async () => {
        expect(await getPeopleByUser(db, USER_ID)).toEqual([]);
    });
});

describe('getPeopleAcrossUsers', () => {
    it('returns people owned by any of the supplied user ids, flattened', async () => {
        await db.put('people', makePerson('p1', { userId: 'user-a' }));
        await db.put('people', makePerson('p2', { userId: 'user-b' }));
        await db.put('people', makePerson('p3', { userId: 'user-c' }));

        const merged = await getPeopleAcrossUsers(db, ['user-a', 'user-b']);
        expect(merged.map((p) => p._id).sort()).toEqual(['p1', 'p2']);
    });

    it('returns an empty array when no user ids are provided', async () => {
        await db.put('people', makePerson('p1'));
        expect(await getPeopleAcrossUsers(db, [])).toEqual([]);
    });
});
