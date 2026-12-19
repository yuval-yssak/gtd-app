import { describe, expect, it } from 'vitest';
import { mergedPersonDetails, repointedPersonFields } from '../lib/personMerge.js';
import type { PersonInterface } from '../types/entities.js';

const ts = '2026-01-01T00:00:00.000Z';

function person(fields: Partial<PersonInterface> & Pick<PersonInterface, '_id' | 'name'>): PersonInterface {
    return { user: 'u', createdTs: ts, updatedTs: ts, ...fields };
}

describe('repointedPersonFields', () => {
    it('swaps the merged id for the kept one in place', () => {
        expect(repointedPersonFields({ peopleIds: ['a', 'dup', 'b'] }, 'dup', 'keep')).toEqual({ peopleIds: ['a', 'keep', 'b'] });
    });

    it('drops the merged id when the kept one is already listed', () => {
        expect(repointedPersonFields({ peopleIds: ['keep', 'dup'] }, 'dup', 'keep')).toEqual({ peopleIds: ['keep'] });
    });

    it('repoints the person the item waits on', () => {
        expect(repointedPersonFields({ waitingForPersonId: 'dup' }, 'dup', 'keep')).toEqual({ waitingForPersonId: 'keep' });
    });

    it('returns no fields for an item that does not name the merged person', () => {
        expect(repointedPersonFields({ peopleIds: ['a'], waitingForPersonId: 'b' }, 'dup', 'keep')).toEqual({});
    });
});

describe('mergedPersonDetails', () => {
    it('keeps the kept person’s values and fills only what it lacks', () => {
        const keep = person({ _id: 'keep', name: 'Gilad', email: 'g@example.com' });
        const dup = person({ _id: 'dup', name: 'Gilad K', email: 'other@example.com', phone: '050', externalCalendarId: 'cal' });

        expect(mergedPersonDetails(keep, dup)).toEqual({ phone: '050', externalCalendarId: 'cal' });
    });

    it('appends the merged person’s notes under its name when both have notes', () => {
        const keep = person({ _id: 'keep', name: 'Gilad', notes: 'CISO' });
        const dup = person({ _id: 'dup', name: 'Gilad K', notes: 'Prefers WhatsApp' });

        expect(mergedPersonDetails(keep, dup)).toEqual({ notes: 'CISO\n\nFrom Gilad K: Prefers WhatsApp' });
    });

    it('adds no notes the kept person already holds, so a retried merge never repeats them', () => {
        const keep = person({ _id: 'keep', name: 'Gilad', notes: 'CISO\n\nFrom Gilad K: Prefers WhatsApp' });

        expect(mergedPersonDetails(keep, person({ _id: 'dup', name: 'Gilad K', notes: 'Prefers WhatsApp' }))).toEqual({});
        expect(mergedPersonDetails(person({ _id: 'keep', name: 'A', notes: 'same' }), person({ _id: 'dup', name: 'B', notes: 'same' }))).toEqual({});
    });

    it('takes the merged person’s notes when the kept one has none', () => {
        expect(mergedPersonDetails(person({ _id: 'keep', name: 'A' }), person({ _id: 'dup', name: 'B', notes: 'n' }))).toEqual({ notes: 'n' });
    });

    it('returns nothing when the merged person adds nothing', () => {
        expect(mergedPersonDetails(person({ _id: 'keep', name: 'A', phone: '1' }), person({ _id: 'dup', name: 'B', phone: '2' }))).toEqual({});
    });
});
