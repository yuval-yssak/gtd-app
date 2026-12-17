import { describe, expect, it } from 'vitest';
import { BriefPreferencesApiError } from '../api/briefPreferencesApi';
import {
    BRIEF_LENGTH_LOAD_ERROR,
    BRIEF_LENGTH_OPTIONS,
    BRIEF_LENGTH_SAVE_ERROR,
    choiceToSave,
    describeBriefLengthLoadError,
    describeBriefLengthSaveError,
    displayedBriefLength,
    isBriefLengthLocked,
    shouldAdoptLoad,
} from '../components/settings/briefLengthSectionLogic';
import { BRIEF_LENGTHS } from '../lib/briefLength';

describe('BRIEF_LENGTH_OPTIONS', () => {
    it('offers the three presets, shortest first, each with a line saying what it produces', () => {
        expect(BRIEF_LENGTHS).toEqual(['short', 'standard', 'detailed']);
        expect(BRIEF_LENGTH_OPTIONS.map((option) => option.value)).toEqual(BRIEF_LENGTHS);
        expect(BRIEF_LENGTH_OPTIONS.map((option) => option.label)).toEqual(['Short', 'Standard', 'Detailed']);
        expect(BRIEF_LENGTH_OPTIONS.map((option) => option.description)).toEqual([expect.any(String), expect.any(String), expect.any(String)]);
        expect(BRIEF_LENGTH_OPTIONS.map((option) => option['data-testid'])).toEqual(['briefLength-short', 'briefLength-standard', 'briefLength-detailed']);
    });
});

describe('describeBriefLengthLoadError', () => {
    it('says the server was unreachable for a network failure, and falls back otherwise', () => {
        expect(describeBriefLengthLoadError(new BriefPreferencesApiError('x', { status: 0 }))).toContain("Couldn't reach");
        expect(describeBriefLengthLoadError(new BriefPreferencesApiError('x', { status: 500 }))).toBe(BRIEF_LENGTH_LOAD_ERROR);
        expect(describeBriefLengthLoadError(new Error('boom'))).toBe(BRIEF_LENGTH_LOAD_ERROR);
    });
});

describe('describeBriefLengthSaveError', () => {
    it('tells the user the choice was not saved, and why when the server was unreachable', () => {
        expect(describeBriefLengthSaveError(new BriefPreferencesApiError('x', { status: 0 }))).toContain("Couldn't reach");
        expect(describeBriefLengthSaveError(new BriefPreferencesApiError('x', { status: 500 }))).toBe(BRIEF_LENGTH_SAVE_ERROR);
        expect(describeBriefLengthSaveError('boom')).toBe(BRIEF_LENGTH_SAVE_ERROR);
    });
});

describe('isBriefLengthLocked', () => {
    it('locks the choice while offline or while a save is in flight', () => {
        expect(isBriefLengthLocked({ isOnline: true, isPending: false })).toBe(false);
        expect(isBriefLengthLocked({ isOnline: false, isPending: false })).toBe(true);
        expect(isBriefLengthLocked({ isOnline: true, isPending: true })).toBe(true);
    });
});

describe('choiceToSave', () => {
    it('saves a preset that differs from the current one', () => {
        expect(choiceToSave('standard', 'short')).toBe('short');
    });

    it('saves nothing when the preset is already chosen, or before the first read has arrived', () => {
        expect(choiceToSave('short', 'short')).toBeNull();
        expect(choiceToSave(null, 'short')).toBeNull();
    });
});

describe('shouldAdoptLoad', () => {
    const SAME_ACCOUNT = { isMounted: true, forAccountId: 'a', currentAccountId: 'a' };

    it('adopts a read that no save has overtaken', () => {
        expect(shouldAdoptLoad({ ...SAME_ACCOUNT, savesAtStart: 2, savesNow: 2 })).toBe(true);
    });

    it('drops a read that started before a save — an older answer must not undo the choice on screen', () => {
        expect(shouldAdoptLoad({ ...SAME_ACCOUNT, savesAtStart: 0, savesNow: 1 })).toBe(false);
    });

    it('drops a read for an account that is no longer showing, or after the section unmounted', () => {
        expect(shouldAdoptLoad({ ...SAME_ACCOUNT, currentAccountId: 'b', savesAtStart: 0, savesNow: 0 })).toBe(false);
        expect(shouldAdoptLoad({ ...SAME_ACCOUNT, isMounted: false, savesAtStart: 0, savesNow: 0 })).toBe(false);
    });
});

describe('displayedBriefLength', () => {
    it('shows what the server answered', () => {
        expect(displayedBriefLength({ loaded: 'detailed', cached: 'short', isOnline: true })).toBe('detailed');
    });

    it('waits for the server while online, rather than flashing a cached value it may correct', () => {
        expect(displayedBriefLength({ loaded: null, cached: 'short', isOnline: true })).toBeNull();
    });

    it('offline, shows this device’s cached default instead of nothing', () => {
        expect(displayedBriefLength({ loaded: null, cached: 'short', isOnline: false })).toBe('short');
    });
});
