import { describe, expect, it } from 'vitest';
import {
    applyGroupMergeOutcome,
    applyMergeOutcome,
    briefTextOf,
    itemToFormSeeds,
    mergeFormGroup,
    mergeItemForms,
    reseedBriefForLength,
} from '../components/itemEditor/itemEditorLiveMerge';
import type { StoredItem, StoredItemBrief } from '../types/MyDB';

function makeItem(overrides: Partial<StoredItem> = {}): StoredItem {
    return {
        _id: 'item-1',
        userId: 'user-1',
        status: 'nextAction',
        title: 'Original title',
        createdTs: '2026-07-01T10:00:00.000Z',
        updatedTs: '2026-07-01T10:00:00.000Z',
        energy: 'low',
        workContextIds: ['ctx-1'],
        ...overrides,
    };
}

function makeBrief(overrides: Partial<StoredItemBrief> = {}): StoredItemBrief {
    return {
        _id: 'item-1',
        itemId: 'item-1',
        userId: 'user-1',
        text: 'Why this is still open',
        origin: 'user',
        sourceHash: 'abc',
        generatedTs: '2026-07-01T10:00:00.000Z',
        createdTs: '2026-07-01T10:00:00.000Z',
        updatedTs: '2026-07-01T10:00:00.000Z',
        ...overrides,
    };
}

describe('briefTextOf at a display length', () => {
    const generated = makeBrief({ origin: 'model', text: 'Standard line', variants: { short: 'Short line', detailed: 'Detailed line' } });

    it('reads the variant the page shows, so the field starts from the text on screen', () => {
        expect(briefTextOf(generated, 'short')).toBe('Short line');
        expect(briefTextOf(generated, 'detailed')).toBe('Detailed line');
        expect(briefTextOf(generated, 'standard')).toBe('Standard line');
    });

    it('seeds the brief field at the given length', () => {
        expect(itemToFormSeeds(makeItem(), generated, 'short').brief).toBe('Short line');
    });

    it('defaults to standard when no length is given', () => {
        expect(briefTextOf(generated)).toBe('Standard line');
        expect(itemToFormSeeds(makeItem(), generated).brief).toBe('Standard line');
    });
});

describe('reseedBriefForLength', () => {
    const generated = makeBrief({ origin: 'model', text: 'Standard line', variants: { short: 'Short line', detailed: 'Detailed line' } });

    it('moves an untouched field and its seed to the new length together', () => {
        expect(reseedBriefForLength({ field: 'Standard line', seed: 'Standard line', brief: generated, length: 'short' })).toEqual({
            seed: 'Short line',
            field: 'Short line',
        });
    });

    it('keeps the words of a field being edited, but still moves the seed so a later remote merge sees no false conflict', () => {
        expect(reseedBriefForLength({ field: 'Standard line, my edit', seed: 'Standard line', brief: generated, length: 'detailed' })).toEqual({
            seed: 'Detailed line',
            field: 'Standard line, my edit',
        });
    });
});

describe('briefTextOf', () => {
    it("reads '' for no row and for a skipped row, the text otherwise", () => {
        expect(briefTextOf(undefined)).toBe('');
        expect(briefTextOf(null)).toBe('');
        expect(briefTextOf(makeBrief({ text: null, origin: 'skipped' }))).toBe('');
        expect(briefTextOf(makeBrief())).toBe('Why this is still open');
    });
});

describe('itemToFormSeeds', () => {
    it('seeds the brief from the sidecar row and leaves it empty without one', () => {
        expect(itemToFormSeeds(makeItem()).brief).toBe('');
        expect(itemToFormSeeds(makeItem(), makeBrief()).brief).toBe('Why this is still open');
    });

    it('seeds every form group from the item', () => {
        const seeds = itemToFormSeeds(makeItem({ notes: 'note', time: 15, expectedBy: '2026-07-10', ignoreBefore: '2026-07-05' }));
        expect(seeds.title).toBe('Original title');
        expect(seeds.notes).toBe('note');
        expect(seeds.status).toBe('nextAction');
        expect(seeds.na.energy).toBe('low');
        expect(seeds.na.time).toBe('15');
        expect(seeds.na.workContextIds).toEqual(['ctx-1']);
        expect(seeds.sm.expectedBy).toBe('2026-07-10');
        expect(seeds.sm.ignoreBefore).toBe('2026-07-05');
        expect(seeds.wf.ignoreBefore).toBe('2026-07-05');
    });
});

describe('mergeFormGroup', () => {
    it('adopts incoming values for clean keys, including arrays compared by value', () => {
        const seed = { ids: ['a'], flag: false };
        const form = { ids: ['a'], flag: true }; // ids clean (value-equal fresh array), flag dirty
        const incoming = { ids: ['a', 'b'], flag: false };

        const { merged, conflicts } = mergeFormGroup(form, seed, incoming, { ids: 'IDs', flag: 'Flag' });
        expect(merged.ids).toEqual(['a', 'b']); // clean → adopted
        expect(merged.flag).toBe(true); // dirty → local kept
        expect(conflicts).toEqual([]); // incoming.flag === seed.flag → no conflict
    });

    it('flags a conflict when both sides changed a key to different values', () => {
        const seed = { energy: 'low' };
        const form = { energy: 'high' };
        const incoming = { energy: 'medium' };
        expect(mergeFormGroup(form, seed, incoming, { energy: 'Energy' }).conflicts).toEqual(['Energy']);
    });

    it('does not flag when both sides made the same change', () => {
        const seed = { energy: 'low' };
        const form = { energy: 'high' };
        const incoming = { energy: 'high' };
        expect(mergeFormGroup(form, seed, incoming, { energy: 'Energy' }).conflicts).toEqual([]);
    });
});

describe('mergeItemForms', () => {
    it('adopts a remote waitingFor tickler date into a clean field silently', () => {
        const seed = itemToFormSeeds(makeItem({ status: 'waitingFor', ignoreBefore: '2026-07-05' }));
        const incoming = itemToFormSeeds(makeItem({ status: 'waitingFor', ignoreBefore: '2026-07-20' }));

        const { merged, conflicts } = mergeItemForms(seed, seed, incoming);
        expect(merged.wf.ignoreBefore).toBe('2026-07-20');
        expect(conflicts).toEqual([]);
    });

    it('keeps a dirty waitingFor tickler date and reports the conflict', () => {
        const seed = itemToFormSeeds(makeItem({ status: 'waitingFor', ignoreBefore: '2026-07-05' }));
        const incoming = itemToFormSeeds(makeItem({ status: 'waitingFor', ignoreBefore: '2026-07-20' }));
        const dirty = { ...seed, wf: { ...seed.wf, ignoreBefore: '2026-07-09' } };

        const { merged, conflicts } = mergeItemForms(dirty, seed, incoming);
        expect(merged.wf.ignoreBefore).toBe('2026-07-09');
        expect(conflicts).toEqual(['Ignore before']);
    });

    it('adopts a remote title into a clean form and reports no conflict', () => {
        const item = makeItem();
        const seed = itemToFormSeeds(item);
        const incoming = itemToFormSeeds(makeItem({ title: 'Renamed remotely', updatedTs: '2026-07-01T11:00:00.000Z' }));

        const { merged, conflicts } = mergeItemForms(seed, seed, incoming);
        expect(merged.title).toBe('Renamed remotely');
        expect(conflicts).toEqual([]);
    });

    it('adopts a remote brief into a CLEAN brief field silently (no conflict)', () => {
        // A brief arriving by sync — another device, or a future server-generated one — must fill a
        // field the user has not touched without any notice.
        const item = makeItem();
        const seed = itemToFormSeeds(item);
        const incoming = itemToFormSeeds(item, makeBrief({ text: 'Arrived from another device' }));

        const { merged, conflicts } = mergeItemForms(seed, seed, incoming);
        expect(merged.brief).toBe('Arrived from another device');
        expect(conflicts).toEqual([]);
    });

    it('keeps a DIRTY brief and reports the conflict when remote wrote a different one', () => {
        const item = makeItem();
        const seed = itemToFormSeeds(item);
        const form = { ...seed, brief: 'Typed locally' };
        const incoming = itemToFormSeeds(item, makeBrief({ text: 'Written remotely' }));

        const { merged, conflicts } = mergeItemForms(form, seed, incoming);
        expect(merged.brief).toBe('Typed locally');
        expect(conflicts).toEqual(['Brief']);
    });

    it('a remote brief DELETE clears a clean field but never a dirty one', () => {
        const item = makeItem();
        const seed = itemToFormSeeds(item, makeBrief());
        const incoming = itemToFormSeeds(item); // row gone

        expect(mergeItemForms(seed, seed, incoming).merged.brief).toBe('');
        const dirty = { ...seed, brief: 'Still typing' };
        const { merged, conflicts } = mergeItemForms(dirty, seed, incoming);
        expect(merged.brief).toBe('Still typing');
        expect(conflicts).toEqual(['Brief']);
    });

    it('keeps a dirty status and reports the conflict when remote also changed it', () => {
        const item = makeItem();
        const seed = itemToFormSeeds(item);
        const form = { ...seed, status: 'waitingFor' as const }; // user picked a chip
        const incoming = itemToFormSeeds(makeItem({ status: 'somedayMaybe', updatedTs: '2026-07-01T11:00:00.000Z' }));

        const { merged, conflicts } = mergeItemForms(form, seed, incoming);
        expect(merged.status).toBe('waitingFor'); // local wins
        expect(conflicts).toContain('Status');
    });

    it('suppresses conflicts on form groups the current status does not render', () => {
        const item = makeItem({ status: 'nextAction' });
        const seed = itemToFormSeeds(item);
        // User dirtied the (hidden) calendar form; remote changed calendar fields differently.
        const form = { ...seed, cal: { ...seed.cal, date: '2026-07-20' } };
        const incoming = itemToFormSeeds(
            makeItem({
                status: 'nextAction',
                timeStart: '2026-07-25T09:00:00.000Z',
                timeEnd: '2026-07-25T10:00:00.000Z',
                updatedTs: '2026-07-01T11:00:00.000Z',
            }),
        );

        const { conflicts } = mergeItemForms(form, seed, incoming);
        expect(conflicts).toEqual([]); // calendar group is hidden for nextAction — noise, not a conflict
    });

    it('reports conflicts on the active group (nextAction energy)', () => {
        const item = makeItem({ energy: 'low' });
        const seed = itemToFormSeeds(item);
        const form = { ...seed, na: { ...seed.na, energy: 'high' as const } };
        const incoming = itemToFormSeeds(makeItem({ energy: 'medium', updatedTs: '2026-07-01T11:00:00.000Z' }));

        const { merged, conflicts } = mergeItemForms(form, seed, incoming);
        expect(merged.na.energy).toBe('high');
        expect(conflicts).toEqual(['Energy']);
    });
});

describe('applyMergeOutcome', () => {
    it('keeps the current value when the merge kept the snapshot (a status picked after the snapshot survives an echo)', () => {
        expect(applyMergeOutcome('somedayMaybe', { snapshot: 'inbox', merged: 'inbox' })).toBe('somedayMaybe');
    });

    it('writes the merged value when the merge adopted the incoming version', () => {
        expect(applyMergeOutcome('inbox', { snapshot: 'inbox', merged: 'nextAction' })).toBe('nextAction');
    });

    it('keeps text typed after the snapshot when the merge kept the local title', () => {
        expect(applyMergeOutcome('Decide laterss', { snapshot: 'Decide laters', merged: 'Decide laters' })).toBe('Decide laterss');
    });
});

describe('applyGroupMergeOutcome', () => {
    it('returns the current group itself when the merge changed no key', () => {
        const current = { energy: 'high', time: 15 };
        expect(applyGroupMergeOutcome(current, { snapshot: { energy: 'low', time: 15 }, merged: { energy: 'low', time: 15 } })).toBe(current);
    });

    it('overwrites only the keys the merge adopted', () => {
        const current = { energy: 'high', time: 15 };
        expect(applyGroupMergeOutcome(current, { snapshot: { energy: 'low', time: 15 }, merged: { energy: 'low', time: 30 } })).toEqual({
            energy: 'high',
            time: 30,
        });
    });
});
