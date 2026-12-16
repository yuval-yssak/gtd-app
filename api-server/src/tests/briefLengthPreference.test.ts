/** The per-user brief length preset (lib/brief/briefLengthPreference.ts) against Mongo, and the
 * regeneration it sets off: a change re-queues the user's open items, and the next sweep rewrites
 * every model brief at the new length while leaving authored and text-less rows alone. */
import dayjs from 'dayjs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import itemBriefsDAO from '../dataAccess/itemBriefsDAO.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import { submitBriefBatch } from '../lib/brief/briefBatch.js';
import { loadBriefLength, saveBriefLength } from '../lib/brief/briefLengthPreference.js';
import { briefSourceHash } from '../lib/briefSource.js';
import { writeAuthoredBrief } from '../lib/itemBriefs.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import type { ItemInterface, ItemStatus, UserPreferencesInterface } from '../types/entities.js';

beforeAll(async () => {
    await loadDataAccess('gtd_test_brief_length_preference');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    await Promise.all(['items', 'itemBriefs', 'operations', 'userPreferences'].map((name) => db.collection(name).deleteMany({})));
    // The fake generator runs model plans inline, so one `submitBriefBatch` is a whole sweep.
    vi.stubEnv('BRIEF_FAKE_MODEL', '1');
});

afterEach(() => {
    vi.unstubAllEnvs();
});

const USER = 'user-a';
const OTHER_USER = 'user-b';
const LONG_NOTES =
    'Expires in March; need photos and the old passport. The consulate only takes appointments on weekday mornings, ' +
    'and the earliest slot is usually three weeks out, so the photos have to be done before booking.';
const STANDARD_TEXT = '[fake] Expires in March; need photos and the old passport';
const SHORT_TEXT = '[fake short] Expires in March; need photos and the old passport';

type SeededItem = ItemInterface & { _id: string };

async function seedItem(id: string, overrides: Partial<ItemInterface> = {}): Promise<SeededItem> {
    const now = dayjs().toISOString();
    const item: SeededItem = {
        _id: id,
        user: USER,
        status: 'nextAction',
        title: `Item ${id}`,
        notes: LONG_NOTES,
        createdTs: now,
        updatedTs: now,
        ...overrides,
    };
    await itemsDAO.insertOne(item);
    return item;
}

async function markerOf(itemId: string): Promise<boolean | undefined> {
    const row = await db.collection<ItemInterface>('items').findOne({ _id: itemId } as never);
    return row?.briefStale;
}

async function briefTextOf(itemId: string, userId = USER): Promise<string | null | undefined> {
    return (await itemBriefsDAO.findByOwnerAndId(itemId, userId))?.text;
}

/** One full sweep under the fake model: every target is settled before it returns. */
function sweep() {
    return submitBriefBatch({ limit: 100 });
}

describe('loadBriefLength', () => {
    it('is standard for a user who never chose', async () => {
        expect(await loadBriefLength(USER)).toBe('standard');
    });

    it('returns what the user saved, per user', async () => {
        await saveBriefLength(USER, 'short');
        await saveBriefLength(OTHER_USER, 'detailed');
        expect(await loadBriefLength(USER)).toBe('short');
        expect(await loadBriefLength(OTHER_USER)).toBe('detailed');
    });
});

describe('saveBriefLength', () => {
    it('keeps one row per user across changes', async () => {
        await saveBriefLength(USER, 'short');
        await saveBriefLength(USER, 'detailed');
        const rows = await db.collection<UserPreferencesInterface>('userPreferences').find({ user: USER }).toArray();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ _id: USER, user: USER, briefLength: 'detailed' });
    });

    it('re-queues every open item of that user for the sweep', async () => {
        const statuses: ItemStatus[] = ['inbox', 'nextAction', 'calendar', 'waitingFor', 'somedayMaybe'];
        await Promise.all(statuses.map((status) => seedItem(status, { status })));
        await sweep();
        expect(await Promise.all(statuses.map(markerOf))).toEqual(statuses.map(() => false));

        await saveBriefLength(USER, 'short');

        expect(await Promise.all(statuses.map(markerOf))).toEqual(statuses.map(() => true));
    });

    it('never re-queues closed items or another user’s items', async () => {
        await seedItem('done', { status: 'done' });
        await seedItem('trash', { status: 'trash' });
        await seedItem('theirs', { user: OTHER_USER });
        await db.collection('items').updateMany({}, { $set: { briefStale: false } });

        await saveBriefLength(USER, 'short');

        expect(await Promise.all(['done', 'trash', 'theirs'].map(markerOf))).toEqual([false, false, false]);
    });

    it('does nothing when the preset is the one already stored — or the default, never stored', async () => {
        await seedItem('settled');
        await sweep();

        await saveBriefLength(USER, 'standard');
        expect(await db.collection('userPreferences').countDocuments({})).toBe(0);
        expect(await markerOf('settled')).toBe(false);

        await saveBriefLength(USER, 'short');
        await sweep();
        await saveBriefLength(USER, 'short');
        expect(await markerOf('settled')).toBe(false);
    });
});

describe('changing the preset rewrites the open briefs on the next sweep', () => {
    it('regenerates every model brief at the new length and settles the items again', async () => {
        await seedItem('a');
        await seedItem('b', { status: 'waitingFor' });
        await sweep();
        expect([await briefTextOf('a'), await briefTextOf('b')]).toEqual([STANDARD_TEXT, STANDARD_TEXT]);

        await saveBriefLength(USER, 'short');
        // Until the sweep runs, the old briefs stay in place — nothing is hidden or deleted.
        expect(await briefTextOf('a')).toBe(STANDARD_TEXT);
        const summary = await sweep();

        expect(summary).toMatchObject({ submitted: 2, skipped: 0 });
        expect([await briefTextOf('a'), await briefTextOf('b')]).toEqual([SHORT_TEXT, SHORT_TEXT]);
        expect(await itemBriefsDAO.findByOwnerAndId('a', USER)).toMatchObject({ origin: 'model', length: 'short' });
        expect([await markerOf('a'), await markerOf('b')]).toEqual([false, false]);
    });

    it('is a one-time cost: the sweep after the rewrite finds nothing left to do', async () => {
        await seedItem('a');
        await sweep();
        await saveBriefLength(USER, 'short');
        await sweep();
        expect(await sweep()).toMatchObject({ submitted: 0, skipped: 0 });
    });

    it('goes back to unstamped standard briefs when the user returns to the default', async () => {
        await seedItem('a');
        await saveBriefLength(USER, 'short');
        await sweep();
        await saveBriefLength(USER, 'standard');
        await sweep();
        expect(await briefTextOf('a')).toBe(STANDARD_TEXT);
        expect(await itemBriefsDAO.findByOwnerAndId('a', USER)).not.toHaveProperty('length');
    });

    it('does not ask the model again about an item it declined to brief', async () => {
        const now = dayjs().toISOString();
        const declined = await seedItem('declined');
        await itemBriefsDAO.insertOne({
            _id: declined._id,
            user: USER,
            itemId: declined._id,
            text: null,
            origin: 'model',
            sourceHash: briefSourceHash(declined.title, declined.notes),
            generatedTs: now,
            createdTs: now,
            updatedTs: now,
        });

        await saveBriefLength(USER, 'short');

        expect(await sweep()).toMatchObject({ submitted: 0, skipped: 0 });
        expect(await markerOf('declined')).toBe(false);
    });

    it('leaves authored briefs, short-notes skips, closed items and other users untouched', async () => {
        const pinned = await seedItem('pinned');
        await writeAuthoredBrief({ userId: USER, itemId: pinned._id, item: pinned, text: 'My own wording.', origin: 'user', deviceId: 'test' });
        await seedItem('short-notes', { notes: 'too short' });
        await seedItem('closed');
        await seedItem('theirs', { user: OTHER_USER });
        await sweep();
        await itemsDAO.updateOne({ _id: 'closed' }, { $set: { status: 'done' } });

        await saveBriefLength(USER, 'short');
        const summary = await sweep();

        expect(summary).toMatchObject({ submitted: 0, skipped: 0 });
        expect(await briefTextOf('pinned')).toBe('My own wording.');
        expect(await itemBriefsDAO.findByOwnerAndId('short-notes', USER)).toMatchObject({ origin: 'skipped', text: null });
        expect(await briefTextOf('closed')).toBe(STANDARD_TEXT);
        expect(await briefTextOf('theirs', OTHER_USER)).toBe(STANDARD_TEXT);
    });
});
