import { describe, expect, it } from 'vitest';
import { isGoogleInvisibleRoutineChange } from '../lib/routineGoogleInvisibleChange.js';
import type { RoutineInterface } from '../types/entities.js';

const base: RoutineInterface = {
    _id: 'r1',
    user: 'u1',
    title: 'Standup',
    routineType: 'calendar',
    rrule: 'FREQ=WEEKLY;BYDAY=MO',
    template: { notes: 'agenda' },
    active: true,
    rank: 'a0',
    lastGeneratedDate: '2027-01-11',
    createdTs: '2026-01-01T00:00:00.000Z',
    updatedTs: '2026-01-01T00:00:00.000Z',
};

const LATER = '2026-02-01T00:00:00.000Z';

describe('isGoogleInvisibleRoutineChange', () => {
    it('is true when only rank and updatedTs moved (a /routines reorder)', () => {
        expect(isGoogleInvisibleRoutineChange(base, { ...base, rank: 'a1', updatedTs: LATER })).toBe(true);
    });

    it('is true when a rank appears on a previously unranked routine', () => {
        const { rank: _rank, ...unranked } = base;
        expect(isGoogleInvisibleRoutineChange(unranked, base)).toBe(true);
    });

    it('is true when only lastGeneratedDate moved (the generator extending its horizon)', () => {
        expect(isGoogleInvisibleRoutineChange(base, { ...base, lastGeneratedDate: '2027-02-08', updatedTs: LATER })).toBe(true);
    });

    it('is true when lastGeneratedDate appears for the first time', () => {
        const { lastGeneratedDate: _date, ...neverGenerated } = base;
        expect(isGoogleInvisibleRoutineChange(neverGenerated, base)).toBe(true);
    });

    it('is true when rank and lastGeneratedDate moved together', () => {
        expect(isGoogleInvisibleRoutineChange(base, { ...base, rank: 'a1', lastGeneratedDate: '2027-02-08' })).toBe(true);
    });

    it('ignores key order — snapshots are built by different writers', () => {
        const reordered: RoutineInterface = {
            updatedTs: base.updatedTs,
            createdTs: base.createdTs,
            lastGeneratedDate: '2027-01-11',
            rank: 'a1',
            active: true,
            template: { notes: 'agenda' },
            rrule: base.rrule,
            routineType: 'calendar',
            title: base.title,
            user: base.user,
            _id: base._id,
        };
        expect(isGoogleInvisibleRoutineChange(base, reordered)).toBe(true);
    });

    it('is false when anything else changed, nested fields included', () => {
        expect(isGoogleInvisibleRoutineChange(base, { ...base, rank: 'a1', title: 'Daily standup' })).toBe(false);
        expect(isGoogleInvisibleRoutineChange(base, { ...base, lastGeneratedDate: '2027-02-08', template: { notes: 'new agenda' } })).toBe(false);
    });

    it('is false for a resume, even when the generator date moved with it', () => {
        expect(isGoogleInvisibleRoutineChange({ ...base, active: false }, { ...base, lastGeneratedDate: '2027-02-08' })).toBe(false);
    });

    it('is false when neither field changed — a plain re-save still pushes', () => {
        expect(isGoogleInvisibleRoutineChange(base, { ...base, updatedTs: LATER })).toBe(false);
    });
});
