import { describe, expect, it } from 'vitest';
import { localNotesAnchor, withNotesAnchor } from '../lib/notesAnchor.js';
import type { ItemInterface, RoutineInterface } from '../types/entities.js';

const CREATED = '2026-12-01T00:00:00.000Z';
const STORED_AT = '2026-12-20T08:00:00.000Z';
const NOTES_EDITED_AT = '2026-12-10T08:00:00.000Z';
const PUSHED_AT = '2026-12-24T09:00:00.000Z';

function makeItem(overrides: Partial<ItemInterface> = {}): ItemInterface {
    return { _id: 'item-1', user: 'user-1', status: 'calendar', title: 'Meeting', createdTs: CREATED, updatedTs: STORED_AT, ...overrides };
}

function makeRoutine(overrides: Partial<RoutineInterface> = {}): RoutineInterface {
    return {
        _id: 'routine-1',
        user: 'user-1',
        title: 'Standup',
        routineType: 'calendar',
        rrule: 'FREQ=DAILY',
        template: {},
        active: true,
        createdTs: CREATED,
        updatedTs: STORED_AT,
        ...overrides,
    };
}

describe('localNotesAnchor', () => {
    it('is the notes anchor when the row has one', () => {
        expect(localNotesAnchor(makeItem({ notesEditedTs: NOTES_EDITED_AT }))).toBe(NOTES_EDITED_AT);
    });

    it('falls back to updatedTs on a row written before the anchor existed, which is what the comparison used then', () => {
        expect(localNotesAnchor(makeItem())).toBe(STORED_AT);
    });
});

describe('withNotesAnchor (item)', () => {
    it('stamps the anchor with the edit when the notes changed', () => {
        const stored = makeItem({ notes: 'old', notesEditedTs: NOTES_EDITED_AT });
        const pushed = makeItem({ notes: 'new', updatedTs: PUSHED_AT });

        expect(withNotesAnchor('item', stored, pushed).notesEditedTs).toBe(PUSHED_AT);
    });

    it('keeps the stored anchor when the edit left the notes alone', () => {
        const stored = makeItem({ notes: 'same', notesEditedTs: NOTES_EDITED_AT });
        const pushed = makeItem({ notes: 'same', title: 'Renamed', updatedTs: PUSHED_AT });

        expect(withNotesAnchor('item', stored, pushed).notesEditedTs).toBe(NOTES_EDITED_AT);
    });

    it('records the stored timestamp as the anchor when a row without one is edited elsewhere', () => {
        const stored = makeItem({ notes: 'same' });
        const pushed = makeItem({ notes: 'same', title: 'Renamed', updatedTs: PUSHED_AT });

        expect(withNotesAnchor('item', stored, pushed).notesEditedTs).toBe(STORED_AT);
    });

    it('never takes the anchor a client sent', () => {
        const stored = makeItem({ notes: 'same', notesEditedTs: NOTES_EDITED_AT });
        const pushed = makeItem({ notes: 'same', updatedTs: PUSHED_AT, notesEditedTs: '2020-01-01T00:00:00.000Z' });

        expect(withNotesAnchor('item', stored, pushed).notesEditedTs).toBe(NOTES_EDITED_AT);
    });

    it('drops a client-sent anchor from a new row: without one the row is compared by updatedTs', () => {
        const pushed = makeItem({ notes: 'n', notesEditedTs: '2020-01-01T00:00:00.000Z' });

        expect(withNotesAnchor('item', null, pushed)).not.toHaveProperty('notesEditedTs');
    });

    it('reads missing and empty notes as the same value', () => {
        const stored = makeItem({ notesEditedTs: NOTES_EDITED_AT });
        const pushed = makeItem({ notes: '', updatedTs: PUSHED_AT });

        expect(withNotesAnchor('item', stored, pushed).notesEditedTs).toBe(NOTES_EDITED_AT);
    });

    it('counts clearing the notes as an edit', () => {
        const stored = makeItem({ notes: 'old', notesEditedTs: NOTES_EDITED_AT });
        const pushed = makeItem({ updatedTs: PUSHED_AT });

        expect(withNotesAnchor('item', stored, pushed).notesEditedTs).toBe(PUSHED_AT);
    });
});

describe('withNotesAnchor (routine)', () => {
    it('follows template.notes, the field Google description maps to', () => {
        const stored = makeRoutine({ template: { notes: 'old' }, notesEditedTs: NOTES_EDITED_AT });
        const pushed = makeRoutine({ template: { notes: 'new' }, updatedTs: PUSHED_AT });

        expect(withNotesAnchor('routine', stored, pushed).notesEditedTs).toBe(PUSHED_AT);
    });

    it('keeps the anchor when another template field changed', () => {
        const stored = makeRoutine({ template: { notes: 'same' }, notesEditedTs: NOTES_EDITED_AT });
        const pushed = makeRoutine({ template: { notes: 'same', urgent: true }, updatedTs: PUSHED_AT });

        expect(withNotesAnchor('routine', stored, pushed).notesEditedTs).toBe(NOTES_EDITED_AT);
    });
});
