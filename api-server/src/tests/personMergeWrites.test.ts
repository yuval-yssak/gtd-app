// mergePerson against real Mongo: the writes that repoint a routine's template at the kept person.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import operationsDAO from '../dataAccess/operationsDAO.js';
import peopleDAO from '../dataAccess/peopleDAO.js';
import routinesDAO from '../dataAccess/routinesDAO.js';
import { mergePerson } from '../lib/personMerge.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import type { PersonInterface, RoutineInterface } from '../types/entities.js';

const USER = 'user-merge-writes';
const TS = '2026-01-01T00:00:00.000Z';
const CTX = { userId: USER, deviceId: 'api:tok-1' };
const MERGE = { fromId: 'p-dup', intoId: 'p-kept' };

beforeAll(async () => {
    await loadDataAccess('gtd_test');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(['people', 'routines', 'items', 'operations'].map((name) => db.collection(name).deleteMany({})));
    await peopleDAO.insertOne(person('p-dup', 'Jane D.'));
    await peopleDAO.insertOne(person('p-kept', 'Jane Doe'));
});

function person(id: string, name: string): PersonInterface {
    return { _id: id, user: USER, name, createdTs: TS, updatedTs: TS };
}

function routineNaming(peopleIds: string[], overrides: Partial<RoutineInterface> = {}): RoutineInterface {
    return {
        _id: 'r-1',
        user: USER,
        title: 'Weekly check-in',
        routineType: 'nextAction',
        rrule: 'FREQ=WEEKLY',
        template: { peopleIds, energy: 'low' },
        active: true,
        createdTs: TS,
        updatedTs: TS,
        ...overrides,
    };
}

const storedRoutine = () => routinesDAO.findByOwnerAndId('r-1', USER);

describe('mergePerson — routine templates', () => {
    it('repoints the template’s people, keeps the rest of the template, and records the stored row as the op', async () => {
        await routinesDAO.insertOne(routineNaming(['p-dup', 'p-other']));

        const result = await mergePerson(CTX, MERGE);

        expect(result.ok).toBe(true);
        const stored = await storedRoutine();
        expect(stored?.template).toEqual({ peopleIds: ['p-kept', 'p-other'], energy: 'low' });
        expect(stored && stored.updatedTs > TS).toBe(true);
        const [op] = await operationsDAO.findArray({ user: USER, entityType: 'routine' });
        expect(op?.snapshot).toEqual(stored);
    });

    it('stamps past a newer edit instead of moving the routine backwards', async () => {
        const editedTs = '2099-01-01T00:00:00.000Z';
        await routinesDAO.insertOne(routineNaming(['p-dup'], { updatedTs: editedTs }));

        await mergePerson(CTX, MERGE);

        expect((await storedRoutine())?.updatedTs).toBe('2099-01-01T00:00:00.001Z');
    });

    // The people list and the stamp used to be two writes: a failure between them left a template
    // that had changed under an unchanged `updatedTs`, with no op for any device.
    it('a write that fails leaves the routine exactly as it was, never changed without its stamp', async () => {
        const before = routineNaming(['p-dup']);
        await routinesDAO.insertOne(before);
        vi.spyOn(routinesDAO, 'findOneAndUpdate').mockRejectedValueOnce(new Error('mongo went away'));

        await expect(mergePerson(CTX, MERGE)).rejects.toThrow('mongo went away');

        expect(await storedRoutine()).toEqual(before);
        expect(await operationsDAO.findArray({ user: USER, entityType: 'routine' })).toEqual([]);
    });
});
