/** The decisions of the commit door, without a database: what a change does to a row as read, which
 * stamp it gets, which revisions, row writes, tombstones and ops follow. The transaction around
 * them is `commitEntityChanges.test.ts`. */
import { ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import {
    type EntityChange,
    numberEntityCommit,
    numberOwnerMove,
    type OwnerMove,
    planEntityCommit,
    planOwnerMove,
    rowKey,
    type SyncedRow,
    stampCommittedRow,
} from '../lib/commitPlan.js';
import { type EntityTombstoneInterface, entityTombstoneId, type ItemInterface, type PersonInterface, type RoutineInterface } from '../types/entities.js';

const USER = 'plan-user';
const OTHER = 'plan-other';
const EARLIER = '2026-03-01T10:00:00.000Z';
const CLOCK = '2026-03-01T12:00:00.000Z';
const LATER = '2026-03-01T14:00:00.000Z';

const item = (overrides: Partial<ItemInterface> = {}): ItemInterface => ({
    _id: 'i1',
    user: USER,
    status: 'inbox',
    title: 'Call the bank',
    createdTs: EARLIER,
    updatedTs: EARLIER,
    ...overrides,
});

const person = (overrides: Partial<PersonInterface> = {}): PersonInterface => ({
    _id: 'p1',
    user: USER,
    name: 'Ada',
    createdTs: EARLIER,
    updatedTs: EARLIER,
    ...overrides,
});

const storedRows = (...rows: Array<[EntityChange['entityType'], SyncedRow]>) =>
    new Map(rows.map(([entityType, row]) => [rowKey(entityType, row._id ?? ''), row]));

const retitle =
    (title: string) =>
    (current: ItemInterface | null): ItemInterface => ({ ...(current ?? item()), title });

const itemChange = (entityId: string, change: (current: ItemInterface | null) => ItemInterface | 'delete' | 'unchanged'): EntityChange => ({
    entityType: 'item',
    entityId,
    change,
});

const plan = (stored: ReadonlyMap<string, SyncedRow>, changes: EntityChange[], clock = CLOCK) => planEntityCommit({ userId: USER, clock, stored, changes });

type TombstoneMap = ReadonlyMap<string, EntityTombstoneInterface>;

/** The tombstone the account holds for an item it deleted when the row was last stamped `lastUpdatedTs`. */
const tombstone = (entityId: string, lastUpdatedTs: string): EntityTombstoneInterface => ({
    _id: entityTombstoneId(USER, 'item', entityId),
    user: USER,
    entityType: 'item',
    entityId,
    rev: 3,
    deletedTs: EARLIER,
    lastUpdatedTs,
});

const tombstonesOf = (...tombstones: EntityTombstoneInterface[]): TombstoneMap =>
    new Map(tombstones.map((entry) => [rowKey(entry.entityType, entry.entityId), entry]));

/** Op identities as the allocator would hand them out, in order. */
const identities = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `op-${index}`, ts: `2026-03-01T12:00:00.00${index}Z` }));

const stamp = <T extends SyncedRow>(entityType: EntityChange['entityType'], current: T | null, next: T, clock: string) =>
    stampCommittedRow({ entityType, current, next }, clock);

describe('stampCommittedRow', () => {
    it('stamps a new row with the clock', () => {
        expect(stamp('item', null, item({ updatedTs: LATER }), CLOCK).updatedTs).toBe(CLOCK);
    });

    it.each([
        ['older than the clock', EARLIER, CLOCK],
        ['level with the clock', CLOCK, '2026-03-01T12:00:00.001Z'],
        ['ahead of the clock', LATER, '2026-03-01T14:00:00.001Z'],
    ])('never leaves a row %s at or below its stored stamp', (_name, storedTs, expected) => {
        const current = item({ updatedTs: storedTs });
        expect(stamp('item', current, { ...current, title: 'New' }, CLOCK).updatedTs).toBe(expected);
    });

    it('ignores the stamp the change returned', () => {
        const current = item();
        expect(stamp('item', current, { ...current, title: 'New', updatedTs: '2030-01-01T00:00:00.000Z' }, CLOCK).updatedTs).toBe(CLOCK);
    });

    it('moves a sync anchor that was level with the stamp it nudges', () => {
        const current = item({ updatedTs: LATER, lastSyncedFromGCalTs: LATER, lastPushedToGCalTs: EARLIER });
        const stamped = stamp('item', current, { ...current, title: 'New' }, CLOCK) as ItemInterface;
        expect(stamped).toMatchObject({ updatedTs: '2026-03-01T14:00:00.001Z', lastSyncedFromGCalTs: '2026-03-01T14:00:00.001Z', lastPushedToGCalTs: EARLIER });
    });

    it('leaves a level anchor alone when the clock is later than the stored stamp: that write is news Google has not seen', () => {
        const current = item({ updatedTs: EARLIER, lastSyncedFromGCalTs: EARLIER });
        expect(stamp('item', current, { ...current, title: 'New' }, CLOCK)).toMatchObject({ updatedTs: CLOCK, lastSyncedFromGCalTs: EARLIER });
    });

    it('leaves an anchor the change decided itself', () => {
        const current = item({ updatedTs: LATER, lastSyncedFromGCalTs: LATER });
        expect(stamp('item', current, { ...current, lastSyncedFromGCalTs: EARLIER }, CLOCK)).toMatchObject({ lastSyncedFromGCalTs: EARLIER });
    });

    it('pins the notes anchor of a row that has none at the stamp it held before', () => {
        const current = item({ notes: 'n' });
        expect(stamp('item', current, { ...current, title: 'New' }, CLOCK)).toMatchObject({ notesEditedTs: EARLIER, updatedTs: CLOCK });
    });

    it('keeps a stored notes anchor, and one the change decided', () => {
        const anchored = item({ notesEditedTs: '2026-01-01T00:00:00.000Z' });
        expect(stamp('item', anchored, { ...anchored, title: 'New' }, CLOCK)).toMatchObject({ notesEditedTs: '2026-01-01T00:00:00.000Z' });
        expect(stamp('item', anchored, { ...anchored, notes: 'edited', notesEditedTs: CLOCK }, CLOCK)).toMatchObject({ notesEditedTs: CLOCK });
    });

    it('pins it on a routine too, and gives none to a row whose notes Google cannot write', () => {
        const routine = { _id: 'r1', user: USER, updatedTs: EARLIER } as RoutineInterface;
        expect(stamp('routine', routine, { ...routine, title: 'New' }, CLOCK)).toMatchObject({ notesEditedTs: EARLIER });
        expect(stamp('person', person(), person({ name: 'Grace' }), CLOCK)).not.toHaveProperty('notesEditedTs');
        expect(stamp('item', null, item(), CLOCK)).not.toHaveProperty('notesEditedTs');
    });
});

describe('planEntityCommit', () => {
    it('writes a changed row under its id and owner, with the next stamp and no revision yet', () => {
        const stored = storedRows(['item', item({ rev: 3 })]);
        const { steps, revCount } = plan(stored, [itemChange('i1', (current) => ({ ...(current ?? item()), _id: 'x', user: OTHER, title: 'New', rev: 99 }))]);
        expect(revCount).toBe(1);
        expect(steps).toEqual([
            {
                entityType: 'item',
                entityId: 'i1',
                kind: 'put',
                before: item({ rev: 3 }),
                revOffset: 0,
                row: item({ title: 'New', updatedTs: CLOCK, notesEditedTs: EARLIER }),
            },
        ]);
    });

    it('hands a missing row to the change as null and plans the create', () => {
        const [step] = plan(new Map(), [itemChange('i9', (current) => (current ? 'unchanged' : item({ _id: 'i9', title: 'Fresh' })))]).steps;
        expect(step).toMatchObject({ kind: 'put', before: null, row: { _id: 'i9', user: USER, title: 'Fresh', updatedTs: CLOCK } });
    });

    it.each([
        ['the change says so', () => 'unchanged' as const],
        ['the change returns the row it was given', (current: ItemInterface | null) => current ?? 'unchanged'],
        ['the row differs only in key order, stamp, revision and undefined fields', (current: ItemInterface | null) => reordered(current)],
    ])('commits nothing when %s', (_name, change) => {
        expect(plan(storedRows(['item', item({ rev: 3 })]), [itemChange('i1', change)])).toEqual({
            steps: [{ entityType: 'item', entityId: 'i1', kind: 'unchanged' }],
            revCount: 0,
        });
    });

    it('commits nothing for a delete of a row that is not there', () => {
        expect(plan(new Map(), [itemChange('i1', () => 'delete')])).toMatchObject({ steps: [{ kind: 'unchanged' }], revCount: 0 });
    });

    it('plans a delete with the row it removes', () => {
        expect(plan(storedRows(['item', item()]), [itemChange('i1', () => 'delete')]).steps).toEqual([
            { entityType: 'item', entityId: 'i1', kind: 'delete', before: item(), revOffset: 0 },
        ]);
    });

    it('numbers only the changes that commit, in the order given', () => {
        const stored = storedRows(['item', item()], ['item', item({ _id: 'i2' })], ['item', item({ _id: 'i3' })]);
        const { steps, revCount } = plan(stored, [itemChange('i1', retitle('A')), itemChange('i2', () => 'unchanged'), itemChange('i3', () => 'delete')]);
        expect(steps.map((step) => (step.kind === 'unchanged' ? null : step.revOffset))).toEqual([0, null, 1]);
        expect(revCount).toBe(2);
    });

    it('drops undefined fields: Mongo would store them as null', () => {
        const [step] = plan(storedRows(['item', item({ notes: 'n' })]), [
            itemChange('i1', (current) => withUndefinedNotes({ ...(current ?? item()), title: 'New' })),
        ]).steps;
        expect(step).toMatchObject({ kind: 'put' });
        expect(step && 'row' in step ? Object.keys(step.row) : []).not.toContain('notes');
    });

    it('gives the change a row it cannot modify in place', () => {
        const mutate = (current: ItemInterface | null) => Object.assign(current ?? item(), { title: 'Mutated' });
        expect(() => plan(storedRows(['item', item()]), [itemChange('i1', mutate)])).toThrow(TypeError);
    });

    it('chains changes to one row: each sees the row its predecessor left, with a later stamp', () => {
        const stored = storedRows(['item', item()]);
        const { steps, revCount } = plan(stored, [
            itemChange('i1', retitle('First')),
            itemChange('i1', (current) => ({ ...(current ?? item()), notes: current?.title ?? '' })),
        ]);
        expect(revCount).toBe(2);
        expect(steps[1]).toMatchObject({
            kind: 'put',
            revOffset: 1,
            before: { title: 'First', updatedTs: CLOCK },
            row: { title: 'First', notes: 'First', updatedTs: '2026-03-01T12:00:00.001Z' },
        });
    });

    it('chains a delete and a re-create of one row', () => {
        const { steps } = plan(storedRows(['item', item()]), [
            itemChange('i1', () => 'delete'),
            itemChange('i1', (current) => (current ? 'unchanged' : item({ title: 'Again' }))),
        ]);
        expect(steps.map((step) => step.kind)).toEqual(['delete', 'put']);
        expect(steps[1]).toMatchObject({ before: null, row: { title: 'Again' } });
    });

    it('keeps rows of different collections apart when they share an id', () => {
        const stored = storedRows(['item', item({ _id: 'same' })], ['person', person({ _id: 'same' })]);
        const personChange: EntityChange = { entityType: 'person', entityId: 'same', change: (current) => ({ ...(current ?? person()), name: 'Grace' }) };
        const { steps } = plan(stored, [itemChange('same', retitle('New')), personChange]);
        expect(steps).toMatchObject([{ row: { title: 'New' } }, { row: { name: 'Grace' } }]);
    });
});

/** The same row with its keys in another order, a new stamp and revision, and an explicit undefined. */
function reordered(current: ItemInterface | null): ItemInterface {
    const { title, ...rest } = current ?? item();
    return withUndefinedNotes({ ...rest, title, updatedTs: LATER, rev: 42 });
}

/** What untyped code can hand over: an optional field present and undefined. */
// Cast: `exactOptionalPropertyTypes` rejects the literal; the door must cope with it all the same.
function withUndefinedNotes(row: ItemInterface): ItemInterface {
    return { ...row, notes: undefined } as unknown as ItemInterface;
}

describe('values that are not plain data', () => {
    /** What a driver hands back for a BSON date or id: an object with a prototype of its own and no enumerable fields worth copying. */
    type WithBsonValues = ItemInterface & { seenAt: Date; ref: ObjectId };
    const seenAt = new Date('2026-03-01T09:00:00.000Z');
    const ref = new ObjectId('65f000000000000000000001');
    const bsonItem = (overrides: Partial<WithBsonValues> = {}): WithBsonValues => ({ ...item(), seenAt, ref, ...overrides });
    const rowOf = (steps: ReturnType<typeof plan>['steps']) => (steps[0]?.kind === 'put' ? (steps[0].row as WithBsonValues) : undefined);

    it('are stored as they are, not as empty objects', () => {
        const row = rowOf(plan(storedRows(['item', bsonItem()]), [itemChange('i1', (current) => ({ ...(current ?? item()), title: 'New' }))]).steps);
        expect(row?.seenAt).toBeInstanceOf(Date);
        expect(row?.seenAt.toISOString()).toBe('2026-03-01T09:00:00.000Z');
        expect(row?.ref).toBeInstanceOf(ObjectId);
        expect(row?.ref.toHexString()).toBe('65f000000000000000000001');
    });

    it('reach the change as they are', () => {
        const seen: unknown[] = [];
        plan(storedRows(['item', bsonItem()]), [
            itemChange('i1', (current) => {
                seen.push((current as WithBsonValues).seenAt, (current as WithBsonValues).ref);
                return 'unchanged';
            }),
        ]);
        expect(seen).toEqual([seenAt, ref]);
        expect(seen[1]).toBeInstanceOf(ObjectId);
    });

    it('are compared by value: the same date is no change, another date is one', () => {
        const stored = storedRows(['item', bsonItem()]);
        const withDate = (date: Date) => itemChange('i1', (current) => ({ ...(current ?? item()), seenAt: date }) as WithBsonValues);
        expect(plan(stored, [withDate(new Date(seenAt.getTime()))]).steps).toMatchObject([{ kind: 'unchanged' }]);
        expect(plan(stored, [withDate(new Date('2026-03-02T09:00:00.000Z'))]).steps).toMatchObject([{ kind: 'put' }]);
        const withRef = itemChange('i1', (current) => ({ ...(current ?? item()), ref: new ObjectId('65f000000000000000000002') }) as WithBsonValues);
        expect(plan(stored, [withRef]).steps).toMatchObject([{ kind: 'put' }]);
    });
});

describe('numberEntityCommit', () => {
    const numbered = (stored: ReadonlyMap<string, SyncedRow>, changes: EntityChange[], firstRev = 11, tombstones: TombstoneMap = new Map()) => {
        const planned = planEntityCommit({ userId: USER, clock: CLOCK, stored, tombstones, changes });
        return numberEntityCommit(planned, {
            userId: USER,
            deviceId: 'server',
            firstRev,
            stored,
            tombstones,
            identities: identities(planned.revCount),
            deletedTs: CLOCK,
        });
    };

    it('gives each committed change the next revision and reports the new head', () => {
        const stored = storedRows(['item', item()], ['item', item({ _id: 'i2' })]);
        const commit = numbered(stored, [itemChange('i1', retitle('A')), itemChange('i2', () => 'unchanged'), itemChange('i3', retitle('C'))]);
        expect(commit.head).toBe(12);
        expect(commit.changes).toMatchObject([
            { entityType: 'item', entityId: 'i1', outcome: 'updated', rev: 11, row: { title: 'A', rev: 11 } },
            { entityType: 'item', entityId: 'i2', outcome: 'unchanged' },
            { entityType: 'item', entityId: 'i3', outcome: 'created', rev: 12, row: { title: 'C', rev: 12 } },
        ]);
    });

    it('writes one insert, replace or delete per row', () => {
        const stored = storedRows(['item', item()], ['item', item({ _id: 'i2' })]);
        const commit = numbered(stored, [itemChange('i1', retitle('A')), itemChange('i2', () => 'delete'), itemChange('i3', retitle('C'))]);
        expect(commit.rowWrites).toMatchObject([
            { entityType: 'item', kind: 'replace', row: { _id: 'i1', rev: 11 } },
            { entityType: 'item', kind: 'delete', entityId: 'i2' },
            { entityType: 'item', kind: 'insert', row: { _id: 'i3', rev: 13 } },
        ]);
    });

    it('leaves a tombstone for a deleted row, with the stamp the row last had, and takes away the one a created row has', () => {
        const changes = [itemChange('i1', () => 'delete'), itemChange('i3', retitle('C')), itemChange('i4', retitle('D'))];
        const commit = numbered(storedRows(['item', item()]), changes, 11, tombstonesOf(tombstone('i3', EARLIER)));
        expect(commit.tombstoneWrites).toEqual([
            {
                kind: 'put',
                tombstone: { ...tombstone('i1', EARLIER), rev: 11, deletedTs: CLOCK },
            },
            // i4 never had a tombstone, so there is none to take away.
            { kind: 'remove', _id: entityTombstoneId(USER, 'item', 'i3') },
        ]);
    });

    it('stamps a row that comes back after a delete past the stamp it had when it went', () => {
        const recreated = numbered(new Map(), [itemChange('i1', retitle('Back'))], 11, tombstonesOf(tombstone('i1', LATER)));
        expect(recreated.changes).toMatchObject([{ outcome: 'created', row: { updatedTs: '2026-03-01T14:00:00.001Z' } }]);
        const neverDeleted = numbered(new Map(), [itemChange('i1', retitle('New'))]);
        expect(neverDeleted.changes).toMatchObject([{ outcome: 'created', row: { updatedTs: CLOCK } }]);
    });

    it('stamps a row deleted and re-created in one commit past the stamp it had, and its tombstone remembers the last stamp', () => {
        const ahead = storedRows(['item', item({ updatedTs: LATER })]);
        const recreate = itemChange('i1', (current) => current ?? item({ title: 'Again' }));
        const commit = numbered(ahead, [itemChange('i1', () => 'delete'), recreate, itemChange('i1', () => 'delete')]);
        expect(commit.changes).toMatchObject([
            { outcome: 'deleted' },
            { outcome: 'created', row: { updatedTs: '2026-03-01T14:00:00.001Z' } },
            { outcome: 'deleted' },
        ]);
        expect(commit.tombstoneWrites).toMatchObject([{ kind: 'put', tombstone: { lastUpdatedTs: '2026-03-01T14:00:00.001Z', rev: 13 } }]);
    });

    it('records one op per committed change, in order: the stored row, or the row a delete removed', () => {
        const commit = numbered(storedRows(['item', item({ rev: 3 })]), [
            itemChange('i1', retitle('A')),
            itemChange('i1', () => 'delete'),
            itemChange('i3', retitle('C')),
        ]);
        expect(commit.ops).toMatchObject([
            {
                _id: 'op-0',
                ts: '2026-03-01T12:00:00.000Z',
                user: USER,
                deviceId: 'server',
                entityType: 'item',
                entityId: 'i1',
                opType: 'update',
                snapshot: { title: 'A', rev: 11 },
            },
            { _id: 'op-1', entityId: 'i1', opType: 'delete', snapshot: { title: 'A' } },
            { _id: 'op-2', entityId: 'i3', opType: 'create', snapshot: { title: 'C', rev: 13 } },
        ]);
        expect(commit.changes.map((change) => ('op' in change ? change.op._id : null))).toEqual(['op-0', 'op-1', 'op-2']);
    });

    it('writes a row changed twice once, as its last change left it', () => {
        const commit = numbered(storedRows(['item', item()]), [itemChange('i1', retitle('First')), itemChange('i1', retitle('Second'))]);
        expect(commit.rowWrites).toMatchObject([{ kind: 'replace', row: { title: 'Second', rev: 12 } }]);
        expect(commit.tombstoneWrites).toEqual([]);
    });

    it('replaces a row deleted and re-created in one commit, and leaves no tombstone', () => {
        const commit = numbered(storedRows(['item', item()]), [
            itemChange('i1', () => 'delete'),
            itemChange('i1', (current) => (current ? 'unchanged' : item({ title: 'Again' }))),
        ]);
        expect(commit.rowWrites).toMatchObject([{ kind: 'replace', row: { title: 'Again', rev: 12 } }]);
        expect(commit.tombstoneWrites).toEqual([]);
    });

    it('writes no row for one created and deleted in one commit, only its tombstone', () => {
        const commit = numbered(new Map(), [itemChange('i3', retitle('C')), itemChange('i3', () => 'delete')]);
        expect(commit.rowWrites).toEqual([]);
        expect(commit.tombstoneWrites).toMatchObject([{ kind: 'put', tombstone: { entityId: 'i3', rev: 12 } }]);
    });

    it('reports no head when nothing committed', () => {
        expect(numbered(storedRows(['item', item()]), [itemChange('i1', () => 'unchanged')])).toMatchObject({
            head: null,
            ops: [],
            rowWrites: [],
            tombstoneWrites: [],
        });
    });
});

describe('planOwnerMove and numberOwnerMove', () => {
    const toOther = (current: ItemInterface): ItemInterface => ({ ...current, title: `${current.title} (moved)` });
    const itemMove = (entityId: string, change: OwnerMove['change'] = toOther as OwnerMove['change']): OwnerMove =>
        ({ entityType: 'item', entityId, change }) as OwnerMove;
    const planned = (stored: ReadonlyMap<string, SyncedRow>, moves: OwnerMove[]) =>
        planOwnerMove({ fromUserId: USER, toUserId: OTHER, clock: CLOCK, stored, moves });

    it('hands the row to its new owner with the next stamp and without a notes anchor', () => {
        const { steps, revCount } = planned(storedRows(['item', item({ notesEditedTs: EARLIER, rev: 4 })]), [itemMove('i1')]);
        expect(revCount).toBe(1);
        expect(steps).toEqual([
            {
                entityType: 'item',
                entityId: 'i1',
                kind: 'moved',
                revOffset: 0,
                before: item({ notesEditedTs: EARLIER, rev: 4 }),
                row: { ...item({ title: 'Call the bank (moved)', updatedTs: CLOCK }), user: OTHER },
            },
        ]);
    });

    it('does not call the change for a row the source account does not hold', () => {
        const never = () => {
            throw new Error('must not be called');
        };
        expect(planned(new Map(), [itemMove('i1', never as OwnerMove['change'])])).toEqual({
            steps: [{ entityType: 'item', entityId: 'i1', kind: 'not-owned' }],
            revCount: 0,
        });
    });

    it('leaves a row where it is when the change says so', () => {
        expect(planned(storedRows(['item', item()]), [itemMove('i1', (() => 'unchanged') as OwnerMove['change'])])).toMatchObject({
            steps: [{ kind: 'unchanged' }],
            revCount: 0,
        });
    });

    it('stamps a moved row past the stamp it had, also when that one is at or past the clock', () => {
        const stampAfterMove = (updatedTs: string) => planned(storedRows(['item', item({ updatedTs })]), [itemMove('i1')]).steps;
        expect(stampAfterMove(CLOCK)).toMatchObject([{ kind: 'moved', row: { updatedTs: '2026-03-01T12:00:00.001Z' } }]);
        expect(stampAfterMove(LATER)).toMatchObject([{ kind: 'moved', row: { updatedTs: '2026-03-01T14:00:00.001Z' } }]);
    });

    it('refuses to move one row twice in one commit', () => {
        expect(() => planned(storedRows(['item', item()]), [itemMove('i1'), itemMove('i1')])).toThrow(/twice/);
    });

    it('numbers the row and the tombstone alike, and logs the delete before the create', () => {
        const stored = storedRows(['item', item()]);
        const plannedMove = planned(stored, [itemMove('i1')]);
        const commit = numberOwnerMove(plannedMove, {
            fromUserId: USER,
            toUserId: OTHER,
            deviceId: 'dev-1',
            firstRev: 21,
            identities: identities(2),
            deletedTs: CLOCK,
        });
        expect(commit.head).toBe(21);
        expect(commit.rowWrites).toMatchObject([{ entityType: 'item', kind: 'transfer', fromUserId: USER, row: { _id: 'i1', user: OTHER, rev: 21 } }]);
        expect(commit.tombstoneWrites).toEqual([
            {
                kind: 'put',
                tombstone: { ...tombstone('i1', EARLIER), rev: 21, deletedTs: CLOCK },
            },
            { kind: 'remove', _id: entityTombstoneId(OTHER, 'item', 'i1') },
        ]);
        expect(commit.ops).toMatchObject([
            { _id: 'op-0', user: USER, deviceId: 'dev-1', opType: 'delete', entityId: 'i1', snapshot: { user: USER, title: 'Call the bank' } },
            { _id: 'op-1', user: OTHER, deviceId: 'dev-1', opType: 'create', entityId: 'i1', snapshot: { user: OTHER, rev: 21 } },
        ]);
        expect(commit.moves).toMatchObject([{ outcome: 'moved', rev: 21, row: { user: OTHER }, deleteOp: { _id: 'op-0' }, createOp: { _id: 'op-1' } }]);
    });
});
