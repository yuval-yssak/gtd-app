import { describe, expect, it } from 'vitest';
import { applyRoutineTemplatePatch } from '../lib/routineTemplatePatch.js';

const fullTemplate = { notes: 'Call Comsec', energy: 'medium' as const, time: 30, workContextIds: ['phone'], peopleIds: ['gilad-old'] };

describe('applyRoutineTemplatePatch', () => {
    it('changes only the fields the patch names', () => {
        expect(applyRoutineTemplatePatch(fullTemplate, { peopleIds: ['gilad'] })).toEqual({ ...fullTemplate, peopleIds: ['gilad'] });
    });

    it('clears a field patched to null and keeps the rest', () => {
        expect(applyRoutineTemplatePatch(fullTemplate, { time: null, notes: null })).toEqual({
            energy: 'medium',
            workContextIds: ['phone'],
            peopleIds: ['gilad-old'],
        });
    });

    it('leaves the template untouched for an empty patch', () => {
        expect(applyRoutineTemplatePatch(fullTemplate, {})).toEqual(fullTemplate);
    });

    it('adds a field the template lacked', () => {
        expect(applyRoutineTemplatePatch({}, { urgent: true })).toEqual({ urgent: true });
    });
});
