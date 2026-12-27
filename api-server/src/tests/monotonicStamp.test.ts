import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import itemsDAO from '../dataAccess/itemsDAO.js';
import peopleDAO from '../dataAccess/peopleDAO.js';
import { isMissedPush } from '../lib/calendarPushback.js';
import { nextUpdatedTs, rowChangeBetween, writeManyStamped, writeStamped } from '../lib/monotonicStamp.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import type { ItemInterface } from '../types/entities.js';

const USER = 'user-1';
const RUN_START = '2026-12-23T17:46:26.408Z';
const EDITED_MID_RUN = '2026-12-23T17:46:31.600Z';
const JUST_AFTER_EDIT = '2026-12-23T17:46:31.601Z';
const JUST_AFTER_RUN_START = '2026-12-23T17:46:26.409Z';
/** `makeItem`'s `updatedTs`: a stamped write pins the notes anchor of a row without one there. */
const LAST_WRITTEN = '2026-12-20T08:00:00.000Z';

// `briefStale` is stamped by ItemsDAO on every insert and pipeline update; naming it keeps whole-row equality exact.
function makeItem(overrides: Partial<ItemInterface> = {}): ItemInterface {
    return {
        _id: 'item-1',
        user: USER,
        status: 'calendar',
        title: 'Meeting',
        briefStale: true,
        createdTs: '2026-12-01T00:00:00.000Z',
        updatedTs: '2026-12-20T08:00:00.000Z',
        ...overrides,
    };
}

async function storedItem(itemId = 'item-1'): Promise<ItemInterface> {
    const stored = await itemsDAO.findByOwnerAndId(itemId, USER);
    if (!stored) throw new Error(`expected item ${itemId} to exist`);
    return stored;
}

/**
 * One table for both implementations of the rule: `nextUpdatedTs` (the readable statement of it)
 * and the Mongo expression `writeStamped` runs (the one production uses). A case added here is
 * checked against both, so the two cannot drift apart.
 */
const STAMP_CASES: ReadonlyArray<{ name: string; stored: string | undefined; expected: string }> = [
    { name: 'a row last written before the run gets the run clock', stored: '2026-12-20T08:00:00.000Z', expected: RUN_START },
    { name: 'a row written after the run started gets one millisecond past its own stamp', stored: EDITED_MID_RUN, expected: JUST_AFTER_EDIT },
    // Strict: a second write of the same run changes the row, so its version must change too —
    // an `(id, updatedTs)` fingerprint cannot see a change that leaves the stamp alone.
    { name: 'a row this run already stamped moves one millisecond past the run clock', stored: RUN_START, expected: JUST_AFTER_RUN_START },
    { name: 'a row with no timestamp gets the run clock', stored: undefined, expected: RUN_START },
    { name: 'the millisecond carries over a second, a day and a year', stored: '2026-12-31T23:59:59.999Z', expected: '2027-01-01T00:00:00.000Z' },
    { name: 'a later stamp without milliseconds is read as .000', stored: '2026-12-24T00:00:00Z', expected: '2026-12-24T00:00:00.001Z' },
    { name: 'a far-future stamp still moves forward', stored: '2099-01-01T00:00:00.000Z', expected: '2099-01-01T00:00:00.001Z' },
    // Not a date at all, but it sorts above the clock as a string — and string order is what
    // last-write-wins compares. Falling back to the clock would move the row backwards.
    { name: 'an unparsable stamp that sorts above the clock is kept, never moved backwards', stored: 'not-a-date', expected: 'not-a-date' },
    { name: 'an unparsable stamp that sorts below the clock gets the clock', stored: '0-garbage', expected: RUN_START },
    { name: 'an empty stamp gets the clock', stored: '', expected: RUN_START },
];

describe('nextUpdatedTs', () => {
    it.each(STAMP_CASES)('$name', ({ stored, expected }) => {
        expect(nextUpdatedTs(stored, RUN_START)).toBe(expected);
    });
});

describe('the Mongo stamp expression agrees with nextUpdatedTs (real Mongo)', () => {
    beforeAll(async () => {
        await loadDataAccess('gtd_test_monotonic_stamp');
    });

    afterAll(async () => {
        await closeDataAccess();
    });

    beforeEach(async () => {
        await db.collection('items').deleteMany({});
    });

    it.each(STAMP_CASES)('$name', async ({ stored, expected }) => {
        const { updatedTs: _replaced, ...withoutStamp } = makeItem();
        // Raw insert: a row without `updatedTs`, or with garbage in it, is exactly what the typed DAO forbids.
        await db.collection('items').insertOne({ ...withoutStamp, ...(stored === undefined ? {} : { updatedTs: stored }) } as never);

        const written = await writeStamped(itemsDAO, { filter: { _id: 'item-1', user: USER }, set: { title: 'Stamped' }, clock: RUN_START });

        expect(written?.updatedTs).toBe(expected);
        expect(written?.updatedTs).toBe(nextUpdatedTs(stored, RUN_START));
    });
});

describe('rowChangeBetween', () => {
    it('sets the fields whose value differs and unsets the ones the new row dropped', () => {
        const basis = makeItem({ notes: 'old', cancelledByGCal: true, peopleIds: ['a'] });
        const { cancelledByGCal: _dropped, ...kept } = basis;
        const next: ItemInterface = { ...kept, notes: 'new', status: 'trash' };

        expect(rowChangeBetween(basis, next)).toEqual({ set: { notes: 'new', status: 'trash' }, unset: ['cancelledByGCal'] });
    });

    it('never carries the row identity or the timestamp the write stamps itself', () => {
        const basis = makeItem();

        expect(rowChangeBetween(basis, { ...basis, updatedTs: RUN_START })).toEqual({ set: {}, unset: [] });
    });

    it('compares nested values by content, not identity', () => {
        const basis = makeItem({ attendees: [{ email: 'a@example.com', responseStatus: 'accepted' }] });

        expect(rowChangeBetween(basis, { ...basis, attendees: [{ email: 'a@example.com', responseStatus: 'accepted' }] })).toEqual({ set: {}, unset: [] });
    });

    it('treats a field set to undefined as dropped', () => {
        const basis = makeItem({ notes: 'old' });
        // Cast: `exactOptionalPropertyTypes` forbids writing this row, but a spread of a loosely typed
        // patch can still produce it at runtime — and Mongo would store the undefined as null.
        const next = { ...basis, notes: undefined } as unknown as ItemInterface;

        expect(rowChangeBetween(basis, next)).toEqual({ set: {}, unset: ['notes'] });
    });
});

describe('writeStamped (real Mongo)', () => {
    beforeAll(async () => {
        await loadDataAccess('gtd_test_monotonic_stamp');
    });

    afterAll(async () => {
        await closeDataAccess();
    });

    beforeEach(async () => {
        await db.collection('items').deleteMany({});
    });

    it('stamps the run clock and returns the stored row', async () => {
        await itemsDAO.insertOne(makeItem());

        const written = await writeStamped(itemsDAO, { filter: { _id: 'item-1', user: USER }, set: { status: 'trash' }, clock: RUN_START });

        expect(written).toEqual({ ...makeItem(), status: 'trash', updatedTs: RUN_START, notesEditedTs: LAST_WRITTEN });
        expect(await storedItem()).toEqual(written);
    });

    it('never moves the timestamp backwards when an edit landed after the caller read the row', async () => {
        await itemsDAO.insertOne(makeItem());
        // The caller read the row above; an API edit then lands before the run's write.
        await itemsDAO.updateOne({ _id: 'item-1', user: USER }, { $set: { title: 'Renamed mid-run', updatedTs: EDITED_MID_RUN } });

        const written = await writeStamped(itemsDAO, { filter: { _id: 'item-1', user: USER }, set: { status: 'trash' }, clock: RUN_START });

        expect(written?.updatedTs).toBe(JUST_AFTER_EDIT);
        expect(written?.title).toBe('Renamed mid-run');
        expect(written?.status).toBe('trash');
    });

    it('gives a sync anchor stamped beside the timestamp the same value', async () => {
        await itemsDAO.insertOne(makeItem({ updatedTs: EDITED_MID_RUN }));

        const written = await writeStamped(itemsDAO, {
            filter: { _id: 'item-1', user: USER },
            set: { title: 'From Google' },
            stampedWithUpdatedTs: ['lastSyncedFromGCalTs'],
            clock: RUN_START,
        });

        expect(written?.updatedTs).toBe(JUST_AFTER_EDIT);
        expect(written?.lastSyncedFromGCalTs).toBe(JUST_AFTER_EDIT);
    });

    it('moves a sync anchor level with the timestamp along with it on a second write of the same run', async () => {
        // The run's first write stamped both to its clock; a second write must not leave the row
        // looking like an unsent local edit (`isMissedPush`: updatedTs past every anchor).
        await itemsDAO.insertOne(makeItem({ updatedTs: RUN_START, lastSyncedFromGCalTs: RUN_START, lastPushedToGCalTs: '2026-12-20T08:00:00.000Z' }));

        const written = await writeStamped(itemsDAO, { filter: { _id: 'item-1', user: USER }, set: { title: 'Second write' }, clock: RUN_START });

        expect(written?.updatedTs).toBe(JUST_AFTER_RUN_START);
        expect(written?.lastSyncedFromGCalTs).toBe(JUST_AFTER_RUN_START);
        expect(written?.lastPushedToGCalTs).toBe('2026-12-20T08:00:00.000Z');
        expect(written && isMissedPush(written)).toBe(false);
    });

    it('moves a level push anchor too, and a level anchor on a row already past the clock', async () => {
        await itemsDAO.insertOne(makeItem({ updatedTs: EDITED_MID_RUN, lastPushedToGCalTs: EDITED_MID_RUN }));

        const written = await writeStamped(itemsDAO, { filter: { _id: 'item-1', user: USER }, set: { title: 'x' }, clock: RUN_START });

        expect(written?.updatedTs).toBe(JUST_AFTER_EDIT);
        expect(written?.lastPushedToGCalTs).toBe(JUST_AFTER_EDIT);
    });

    it('leaves a level anchor behind when the write is at a later clock: that write is an edit Google has not seen', async () => {
        const levelBefore = '2026-12-20T08:00:00.000Z';
        await itemsDAO.insertOne(makeItem({ updatedTs: levelBefore, lastSyncedFromGCalTs: levelBefore }));

        const written = await writeStamped(itemsDAO, { filter: { _id: 'item-1', user: USER }, set: { title: 'Edited later' }, clock: RUN_START });

        expect(written?.updatedTs).toBe(RUN_START);
        expect(written?.lastSyncedFromGCalTs).toBe(levelBefore);
        expect(written && isMissedPush(written)).toBe(true);
    });

    it('creates no sync anchor on a row that has none', async () => {
        await itemsDAO.insertOne(makeItem({ updatedTs: RUN_START }));

        const written = await writeStamped(itemsDAO, { filter: { _id: 'item-1', user: USER }, set: { title: 'x' }, clock: RUN_START });

        expect(written).toEqual({ ...makeItem(), title: 'x', updatedTs: JUST_AFTER_RUN_START, notesEditedTs: RUN_START });
    });

    it('keeps an anchor the same write sets or removes explicitly', async () => {
        await itemsDAO.insertOne(makeItem({ updatedTs: RUN_START, lastSyncedFromGCalTs: RUN_START, lastPushedToGCalTs: RUN_START }));

        const written = await writeStamped(itemsDAO, {
            filter: { _id: 'item-1', user: USER },
            set: { lastSyncedFromGCalTs: '2026-12-23T17:00:00.000Z' },
            unset: ['lastPushedToGCalTs'],
            clock: RUN_START,
        });

        expect(written?.lastSyncedFromGCalTs).toBe('2026-12-23T17:00:00.000Z');
        expect(written).not.toHaveProperty('lastPushedToGCalTs');
    });

    it('pins the notes anchor at the timestamp the row held, so the write does not make its notes look newer than Google', async () => {
        await itemsDAO.insertOne(makeItem());

        const written = await writeStamped(itemsDAO, { filter: { _id: 'item-1', user: USER }, set: { title: 'x' }, clock: RUN_START });

        expect(written?.updatedTs).toBe(RUN_START);
        expect(written?.notesEditedTs).toBe(LAST_WRITTEN);
    });

    it('keeps a notes anchor the row already has', async () => {
        await itemsDAO.insertOne(makeItem({ notesEditedTs: '2026-12-02T00:00:00.000Z' }));

        const written = await writeStamped(itemsDAO, { filter: { _id: 'item-1', user: USER }, set: { title: 'x' }, clock: RUN_START });

        expect(written?.notesEditedTs).toBe('2026-12-02T00:00:00.000Z');
    });

    it('moves the notes anchor with the stamp for a writer that edits the notes itself', async () => {
        await itemsDAO.insertOne(makeItem({ notesEditedTs: '2026-12-02T00:00:00.000Z' }));

        const written = await writeStamped(itemsDAO, {
            filter: { _id: 'item-1', user: USER },
            set: { notes: 'edited in the app' },
            stampedWithUpdatedTs: ['notesEditedTs'],
            clock: RUN_START,
        });

        expect(written?.notesEditedTs).toBe(RUN_START);
    });

    it('gives a collection without Google-written notes no anchor', async () => {
        await peopleDAO.insertOne({ _id: 'person-1', user: USER, name: 'Jane', createdTs: '2026-12-01T00:00:00.000Z', updatedTs: '2026-12-20T08:00:00.000Z' });

        const written = await writeStamped(peopleDAO, { filter: { _id: 'person-1', user: USER }, set: { name: 'Jane D' }, clock: RUN_START });

        expect(written).toEqual({ _id: 'person-1', user: USER, name: 'Jane D', createdTs: '2026-12-01T00:00:00.000Z', updatedTs: RUN_START });
    });

    it('stores values that look like Mongo expressions literally', async () => {
        await itemsDAO.insertOne(makeItem());

        const written = await writeStamped(itemsDAO, {
            filter: { _id: 'item-1', user: USER },
            set: { title: '$updatedTs', notes: '$$ROOT', attendees: [{ email: '$title', responseStatus: 'accepted' }] },
            clock: RUN_START,
        });

        expect(written?.title).toBe('$updatedTs');
        expect(written?.notes).toBe('$$ROOT');
        expect(written?.attendees).toEqual([{ email: '$title', responseStatus: 'accepted' }]);
    });

    it('replaces an embedded value instead of merging into it', async () => {
        await itemsDAO.insertOne(makeItem({ organizer: { email: 'old@example.com', displayName: 'Old' } }));

        const written = await writeStamped(itemsDAO, {
            filter: { _id: 'item-1', user: USER },
            set: { organizer: { email: 'new@example.com' } },
            clock: RUN_START,
        });

        expect(written?.organizer).toEqual({ email: 'new@example.com' });
    });

    it('removes the unset fields and ignores an undefined value', async () => {
        await itemsDAO.insertOne(makeItem({ notes: 'n', calendarInstanceEventId: 'evt_1' }));

        const written = await writeStamped(itemsDAO, {
            filter: { _id: 'item-1', user: USER },
            // Cast: see 'treats a field set to undefined as dropped' — the type forbids it, the runtime may not.
            set: { notes: undefined } as unknown as Partial<ItemInterface>,
            unset: ['calendarInstanceEventId'],
            clock: RUN_START,
        });

        expect(written).toEqual({ ...makeItem({ notes: 'n' }), updatedTs: RUN_START, notesEditedTs: LAST_WRITTEN });
    });

    it('moves a renamed field and leaves the target alone on a row without the source', async () => {
        await itemsDAO.insertOne(makeItem({ calendarEventId: 'evt-1', lastKnownCalendarIntegrationId: 'kept' }));

        const written = await writeStamped(itemsDAO, {
            filter: { _id: 'item-1', user: USER },
            rename: { calendarEventId: 'lastKnownCalendarEventId', calendarIntegrationId: 'lastKnownCalendarIntegrationId' },
            clock: RUN_START,
        });

        expect(written).toEqual({
            ...makeItem({ lastKnownCalendarEventId: 'evt-1', lastKnownCalendarIntegrationId: 'kept' }),
            updatedTs: RUN_START,
            notesEditedTs: LAST_WRITTEN,
        });
    });

    it('returns null and writes nothing when the filter no longer matches', async () => {
        await itemsDAO.insertOne(makeItem({ status: 'nextAction' }));

        const written = await writeStamped(itemsDAO, { filter: { _id: 'item-1', user: USER, status: 'calendar' }, set: { title: 'x' }, clock: RUN_START });

        expect(written).toBeNull();
        expect(await storedItem()).toEqual(makeItem({ status: 'nextAction' }));
    });

    it('does not resurrect a row deleted since it was read', async () => {
        const written = await writeStamped(itemsDAO, { filter: { _id: 'item-1', user: USER }, set: { title: 'x' }, clock: RUN_START });

        expect(written).toBeNull();
        expect(await itemsDAO.findByOwnerAndId('item-1', USER)).toBeNull();
    });

    it('stamps a row with a timestamp in another ISO form without failing', async () => {
        await itemsDAO.insertOne(makeItem({ updatedTs: '2026-12-23T19:46:31+02:00' }));

        const written = await writeStamped(itemsDAO, { filter: { _id: 'item-1', user: USER }, set: { title: 'x' }, clock: RUN_START });

        expect(written?.updatedTs).toBe('2026-12-23T17:46:31.001Z');
    });

    it('removes one value from a list in the same write, and stamps it', async () => {
        await itemsDAO.insertOne(makeItem({ peopleIds: ['p-jane', 'p-bob'], updatedTs: EDITED_MID_RUN }));

        const written = await writeStamped(itemsDAO, {
            filter: { _id: 'item-1', user: USER },
            set: { title: 'Renamed' },
            pull: { peopleIds: 'p-jane' },
            clock: RUN_START,
        });

        expect(written).toMatchObject({ title: 'Renamed', peopleIds: ['p-bob'], updatedTs: JUST_AFTER_EDIT });
    });

    it('drops a list whose last value was removed, and leaves a missing list missing', async () => {
        await itemsDAO.insertOne(makeItem({ peopleIds: ['p-jane'] }));

        const written = await writeStamped(itemsDAO, {
            filter: { _id: 'item-1', user: USER },
            pull: { peopleIds: 'p-jane', workContextIds: 'ctx-1' },
            clock: RUN_START,
        });

        expect(written).not.toHaveProperty('peopleIds');
        expect(written).not.toHaveProperty('workContextIds');
    });

    it('removes a value that looks like a Mongo expression literally', async () => {
        await itemsDAO.insertOne(makeItem({ peopleIds: ['$title', 'p-bob'] }));

        const written = await writeStamped(itemsDAO, { filter: { _id: 'item-1', user: USER }, pull: { peopleIds: '$title' }, clock: RUN_START });

        expect(written?.peopleIds).toEqual(['p-bob']);
    });
});

describe('writeManyStamped (real Mongo)', () => {
    beforeAll(async () => {
        await loadDataAccess('gtd_test_monotonic_stamp');
    });

    afterAll(async () => {
        await closeDataAccess();
    });

    beforeEach(async () => {
        await db.collection('items').deleteMany({});
    });

    it('stamps each row from its own stored timestamp', async () => {
        await itemsDAO.insertOne(makeItem({ _id: 'old' }));
        await itemsDAO.insertOne(makeItem({ _id: 'edited', updatedTs: EDITED_MID_RUN }));

        const matched = await writeManyStamped(itemsDAO, { filter: { user: USER }, set: { status: 'trash' }, clock: RUN_START });

        expect(matched).toBe(2);
        expect((await storedItem('old')).updatedTs).toBe(RUN_START);
        expect((await storedItem('edited')).updatedTs).toBe(JUST_AFTER_EDIT);
    });

    it('moves each row past its own stamp when the run writes it again', async () => {
        await itemsDAO.insertOne(makeItem({ _id: 'again', updatedTs: RUN_START, lastSyncedFromGCalTs: RUN_START }));

        await writeManyStamped(itemsDAO, { filter: { user: USER }, set: { status: 'trash' }, clock: RUN_START });

        expect(await storedItem('again')).toMatchObject({ updatedTs: JUST_AFTER_RUN_START, lastSyncedFromGCalTs: JUST_AFTER_RUN_START });
    });

    it('counts every row the write reached, including one that already held these values and this stamp', async () => {
        await itemsDAO.insertOne(makeItem({ _id: 'already', status: 'trash', updatedTs: RUN_START }));
        await itemsDAO.insertOne(makeItem({ _id: 'old' }));
        await itemsDAO.insertOne(makeItem({ _id: 'other-user', user: 'someone-else' }));

        const matched = await writeManyStamped(itemsDAO, { filter: { user: USER }, set: { status: 'trash' }, clock: RUN_START });

        expect(matched).toBe(2);
    });
});
