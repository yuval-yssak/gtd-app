import { describe, expect, it } from 'vitest';
import { type RoutineException, rebaseRoutineExceptions } from '../lib/routineExceptionRebase.js';

const skipped = (date: string): RoutineException => ({ date, type: 'skipped' });
const moved = (date: string, newTimeStart: string): RoutineException => ({ date, type: 'modified', newTimeStart });

describe('rebaseRoutineExceptions', () => {
    it('returns the reconciled list as is when nothing else changed the stored list', () => {
        const read = [skipped('2025-06-02')];
        const reconciled = [skipped('2025-06-09'), skipped('2025-06-02')];

        expect(rebaseRoutineExceptions({ read, reconciled, stored: [skipped('2025-06-02')] })).toEqual(reconciled);
    });

    it('keeps an exception another writer added since the read, beside the ones the sync added', () => {
        const rebased = rebaseRoutineExceptions({ read: [], reconciled: [skipped('2025-06-02')], stored: [skipped('2025-06-16')] });

        expect(rebased).toEqual([skipped('2025-06-16'), skipped('2025-06-02')]);
    });

    it('keeps another writer’s change to an exception the sync left alone', () => {
        const read = [moved('2025-06-02', '2025-06-02T10:00:00'), skipped('2025-06-09')];
        const reconciled = [moved('2025-06-02', '2025-06-02T10:00:00')];
        const stored = [moved('2025-06-02', '2025-06-02T15:00:00'), skipped('2025-06-09')];

        expect(rebaseRoutineExceptions({ read, reconciled, stored })).toEqual([moved('2025-06-02', '2025-06-02T15:00:00')]);
    });

    it('applies the sync’s change to an exception in place, keeping the stored order', () => {
        const read = [skipped('2025-06-02'), skipped('2025-06-09')];
        const reconciled = [moved('2025-06-02', '2025-06-02T10:00:00'), skipped('2025-06-09')];
        const stored = [skipped('2025-06-02'), skipped('2025-06-09'), skipped('2025-06-16')];

        expect(rebaseRoutineExceptions({ read, reconciled, stored })).toEqual([
            moved('2025-06-02', '2025-06-02T10:00:00'),
            skipped('2025-06-09'),
            skipped('2025-06-16'),
        ]);
    });

    it('does not bring back an exception the sync removed', () => {
        const read = [skipped('2025-06-02'), skipped('2025-06-09')];
        const stored = [skipped('2025-06-02'), skipped('2025-06-09'), skipped('2025-06-16')];

        expect(rebaseRoutineExceptions({ read, reconciled: [skipped('2025-06-09')], stored })).toEqual([skipped('2025-06-09'), skipped('2025-06-16')]);
    });

    it('does not re-add an exception the sync left alone and another writer removed', () => {
        const read = [skipped('2025-06-02')];

        expect(rebaseRoutineExceptions({ read, reconciled: [skipped('2025-06-02'), skipped('2025-06-09')], stored: [] })).toEqual([skipped('2025-06-09')]);
    });

    it('keeps a date the sync removed when the user changed that date after the read', () => {
        const read = [skipped('2025-06-02'), skipped('2025-06-09')];
        const reconciled = [skipped('2025-06-09')];
        const stored = [moved('2025-06-02', '2025-06-02T15:00:00'), skipped('2025-06-09')];

        expect(rebaseRoutineExceptions({ read, reconciled, stored })).toEqual(stored);
    });

    it('keeps the user’s value for a date the sync and the user both changed after the read', () => {
        const read = [skipped('2025-06-02')];
        const reconciled = [moved('2025-06-02', '2025-06-02T10:00:00')];
        const stored = [moved('2025-06-02', '2025-06-02T15:00:00'), skipped('2025-06-16')];

        expect(rebaseRoutineExceptions({ read, reconciled, stored })).toEqual(stored);
    });

    it('does not re-add a date the sync changed when the user removed it after the read', () => {
        const read = [skipped('2025-06-02'), skipped('2025-06-09')];
        const reconciled = [moved('2025-06-02', '2025-06-02T10:00:00'), skipped('2025-06-09')];
        const stored = [skipped('2025-06-09')];

        expect(rebaseRoutineExceptions({ read, reconciled, stored })).toEqual(stored);
    });

    it('still applies the sync’s removal to a date the user did not touch', () => {
        const read = [skipped('2025-06-02'), skipped('2025-06-09')];
        const reconciled = [skipped('2025-06-09')];
        const stored = [skipped('2025-06-02'), skipped('2025-06-09'), skipped('2025-06-16')];

        expect(rebaseRoutineExceptions({ read, reconciled, stored })).toEqual([skipped('2025-06-09'), skipped('2025-06-16')]);
    });
});
