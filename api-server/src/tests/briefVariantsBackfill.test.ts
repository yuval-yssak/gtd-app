/**
 * lib/brief/briefVariantsBackfill.ts — the boot-time pass that hands open items whose model brief
 * was written at one length only back to the sweep, which rewrites them at every length.
 */
import dayjs from 'dayjs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { requeueSingleLengthBriefs } from '../lib/brief/briefVariantsBackfill.js';
import { closeDataAccess, db, loadDataAccess } from '../loaders/mainLoader.js';
import type { BriefOrigin, ItemBriefInterface, ItemInterface, ItemStatus } from '../types/entities.js';

beforeAll(async () => {
    await loadDataAccess('gtd_test_brief_variants_backfill');
});

afterAll(async () => {
    await closeDataAccess();
});

beforeEach(async () => {
    await Promise.all(['items', 'itemBriefs'].map((name) => db.collection(name).deleteMany({})));
});

const USER = 'user-a';

interface Seed {
    id: string;
    status?: ItemStatus;
    origin: BriefOrigin;
    text?: string | null;
    hasVariants?: boolean;
}

/** Raw inserts: the DAO would stamp `briefStale: true`, and these fixtures start settled. */
async function seed(rows: Seed[]): Promise<void> {
    const now = dayjs().toISOString();
    const items: ItemInterface[] = rows.map((row) => ({
        _id: row.id,
        user: USER,
        status: row.status ?? 'nextAction',
        title: `Item ${row.id}`,
        createdTs: now,
        updatedTs: now,
        briefStale: false,
    }));
    const briefs: ItemBriefInterface[] = rows.map((row) => ({
        _id: row.id,
        user: USER,
        itemId: row.id,
        text: row.text === undefined ? 'A brief.' : row.text,
        ...(row.hasVariants ? { variants: { short: 'Brief', detailed: 'A longer brief.' } } : {}),
        origin: row.origin,
        sourceHash: 'h',
        generatedTs: now,
        createdTs: now,
        updatedTs: now,
    }));
    await db.collection<ItemInterface>('items').insertMany(items);
    await db.collection<ItemBriefInterface>('itemBriefs').insertMany(briefs);
}

async function markedIds(): Promise<string[]> {
    const rows = await db.collection<ItemInterface>('items').find({ briefStale: true }).project<{ _id: string }>({ _id: 1 }).toArray();
    return rows.map((row) => String(row._id)).sort();
}

describe('requeueSingleLengthBriefs', () => {
    it('marks only open items whose model brief has text but no other lengths', async () => {
        await seed([
            { id: 'legacy', origin: 'model' },
            { id: 'legacy-waiting', origin: 'model', status: 'waitingFor' },
            { id: 'current', origin: 'model', hasVariants: true },
            { id: 'declined', origin: 'model', text: null },
            { id: 'skipped', origin: 'skipped', text: null },
            { id: 'pinned', origin: 'user' },
            { id: 'agent', origin: 'agent' },
            { id: 'legacy-done', origin: 'model', status: 'done' },
            { id: 'legacy-trash', origin: 'model', status: 'trash' },
        ]);

        expect(await requeueSingleLengthBriefs()).toBe(2);

        expect(await markedIds()).toEqual(['legacy', 'legacy-waiting']);
    });

    it('converges: a second run marks nothing while the first run’s items wait for the sweep', async () => {
        await seed([{ id: 'legacy', origin: 'model' }]);
        expect(await requeueSingleLengthBriefs()).toBe(1);
        expect(await requeueSingleLengthBriefs()).toBe(0);
    });

    it('does nothing on a corpus with no single-length briefs', async () => {
        await seed([{ id: 'current', origin: 'model', hasVariants: true }]);
        expect(await requeueSingleLengthBriefs()).toBe(0);
        expect(await markedIds()).toEqual([]);
    });
});
