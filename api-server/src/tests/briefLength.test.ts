/** Pure helpers in lib/brief/briefLength.ts: the display presets and the legacy-row rule. */
import { describe, expect, it } from 'vitest';
import { DEFAULT_BRIEF_LENGTH, lacksBriefVariants, parseBriefLength } from '../lib/brief/briefLength.js';
import { BRIEF_LENGTHS } from '../types/entities.js';

const VARIANTS = { short: 'Passport renewal', detailed: 'Passport renewal, blocked on photos and a weekday-morning slot.' };

describe('brief length presets', () => {
    it('offers short, standard and detailed, with standard as the default', () => {
        expect(BRIEF_LENGTHS).toEqual(['short', 'standard', 'detailed']);
        expect(DEFAULT_BRIEF_LENGTH).toBe('standard');
    });
});

describe('parseBriefLength', () => {
    it('accepts exactly the three presets', () => {
        expect(parseBriefLength('short')).toBe('short');
        expect(parseBriefLength('standard')).toBe('standard');
        expect(parseBriefLength('detailed')).toBe('detailed');
    });

    it('rejects anything else rather than coercing it', () => {
        expect(parseBriefLength('SHORT')).toBeNull();
        expect(parseBriefLength(undefined)).toBeNull();
        expect(parseBriefLength(3)).toBeNull();
    });
});

describe('lacksBriefVariants', () => {
    it('is true for a model brief written before every length was generated', () => {
        expect(lacksBriefVariants({ origin: 'model', text: 'Passport renewal still blocked on photos.' })).toBe(true);
    });

    it('is false once the row carries its short and detailed renderings', () => {
        expect(lacksBriefVariants({ origin: 'model', text: 'Passport renewal still blocked on photos.', variants: VARIANTS })).toBe(false);
    });

    it('never applies to authored briefs — one text, shown at every length', () => {
        expect(lacksBriefVariants({ origin: 'user', text: 'My wording' })).toBe(false);
        expect(lacksBriefVariants({ origin: 'agent', text: 'Agent wording' })).toBe(false);
    });

    it('never applies to a row with no text — a decline or a skip has no lengths', () => {
        expect(lacksBriefVariants({ origin: 'model', text: null })).toBe(false);
        expect(lacksBriefVariants({ origin: 'skipped', text: null })).toBe(false);
    });
});
