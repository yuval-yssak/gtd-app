/** The per-user default brief length (lib/brief/briefLengthPreference.ts) against Mongo. It is a
 * display choice only: saving it re-queues nothing, because every model brief already carries all
 * three lengths. */
import dayjs from 'dayjs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import itemBriefsDAO from '../dataAccess/itemBriefsDAO.js';
import itemsDAO from '../dataAccess/itemsDAO.js';
import { submitBriefBatch } from '../lib/brief/briefBatch.js';
import { loadBriefLength, saveBriefLength } from '../lib/brief/briefLengthPreference.js';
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
const SHORT_TEXT = '[fake short] Expires in March; need photos and';
const DETAILED_TEXT = '[fake detailed] Expires in March; need photos and the old passport';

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

    it('stores the default as a display choice: no item is re-queued and no brief is rewritten', async () => {
        const statuses: ItemStatus[] = ['inbox', 'nextAction', 'calendar', 'waitingFor', 'somedayMaybe'];
        await Promise.all(statuses.map((status) => seedItem(status, { status })));
        await sweep();
        const before = await db.collection('itemBriefs').find({}).sort({ _id: 1 }).toArray();

        await saveBriefLength(USER, 'short');

        expect(await Promise.all(statuses.map(markerOf))).toEqual(statuses.map(() => false));
        expect(await sweep()).toMatchObject({ submitted: 0, skipped: 0 });
        expect(await db.collection('itemBriefs').find({}).sort({ _id: 1 }).toArray()).toEqual(before);
    });

    it('stores nothing for the default when nothing was chosen before', async () => {
        await saveBriefLength(USER, 'standard');
        expect(await db.collection('userPreferences').countDocuments({})).toBe(0);
    });
});

describe('one sweep writes every length', () => {
    it('stores the standard text with its short and detailed renderings, whatever the default', async () => {
        await saveBriefLength(USER, 'short');
        await seedItem('a');
        await sweep();
        expect(await itemBriefsDAO.findByOwnerAndId('a', USER)).toMatchObject({
            origin: 'model',
            text: STANDARD_TEXT,
            variants: { short: SHORT_TEXT, detailed: DETAILED_TEXT },
        });
        expect(await itemBriefsDAO.findByOwnerAndId('a', USER)).not.toHaveProperty('length');
    });
});
