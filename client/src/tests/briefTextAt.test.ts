import { describe, expect, it } from 'vitest';
import { briefTextAt, hasLengthVariants, isOneOfBriefTexts } from '../lib/briefLength';
import type { StoredItemBrief } from '../types/MyDB';

type BriefRow = Pick<StoredItemBrief, 'origin' | 'text' | 'variants'>;

const MODEL_WITH_VARIANTS: BriefRow = {
    origin: 'model',
    text: 'Code-signing for the installers is stalled on the company name.',
    variants: {
        short: 'Code-sign the installers',
        detailed: 'Code-signing for both installers is stalled; the company name is undecided and two answers are pending.',
    },
};

describe('briefTextAt', () => {
    it('shows the stored text at standard length', () => {
        expect(briefTextAt(MODEL_WITH_VARIANTS, 'standard')).toBe(MODEL_WITH_VARIANTS.text);
    });

    it('picks the matching variant at short and detailed length', () => {
        expect(briefTextAt(MODEL_WITH_VARIANTS, 'short')).toBe('Code-sign the installers');
        expect(briefTextAt(MODEL_WITH_VARIANTS, 'detailed')).toMatch(/^Code-signing for both installers/);
    });

    it('shows a legacy model brief (no variants) at every length', () => {
        const legacy: BriefRow = { origin: 'model', text: 'One length only' };
        expect(briefTextAt(legacy, 'short')).toBe('One length only');
        expect(briefTextAt(legacy, 'detailed')).toBe('One length only');
    });

    it('shows a pinned brief in its own words at every length, even if a stray variants field rode along', () => {
        const pinned: BriefRow = { origin: 'user', text: 'My wording', variants: { short: 'x', detailed: 'y' } };
        expect(briefTextAt(pinned, 'short')).toBe('My wording');
        expect(briefTextAt(pinned, 'detailed')).toBe('My wording');
    });

    it('is null for a text-less row and for no row', () => {
        expect(briefTextAt({ origin: 'skipped', text: null }, 'short')).toBeNull();
        expect(briefTextAt(undefined, 'short')).toBeNull();
        expect(briefTextAt(null, 'standard')).toBeNull();
    });
});

describe('hasLengthVariants', () => {
    it('is true only for a model row that carries variants', () => {
        expect(hasLengthVariants(MODEL_WITH_VARIANTS)).toBe(true);
        expect(hasLengthVariants({ origin: 'model', text: 'x' })).toBe(false);
        expect(hasLengthVariants({ origin: 'agent', text: 'x', variants: { short: 'a', detailed: 'b' } })).toBe(false);
        expect(hasLengthVariants(undefined)).toBe(false);
    });
});

describe('isOneOfBriefTexts', () => {
    it('recognizes any of the row’s own texts, trimmed, as not a hand edit', () => {
        expect(isOneOfBriefTexts(' Code-sign the installers ', MODEL_WITH_VARIANTS)).toBe(true);
        expect(isOneOfBriefTexts(MODEL_WITH_VARIANTS.text ?? '', MODEL_WITH_VARIANTS)).toBe(true);
        expect(isOneOfBriefTexts('Code-sign the installers today', MODEL_WITH_VARIANTS)).toBe(false);
        expect(isOneOfBriefTexts('anything', undefined)).toBe(false);
    });
});
