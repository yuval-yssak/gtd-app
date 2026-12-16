/** Brief length presets (lib/brief/briefLength.ts): the pure rules every generation path shares. */
import dayjs from 'dayjs';
import { describe, expect, it } from 'vitest';
import {
    BRIEF_LENGTH_TARGET_CHARS,
    briefLengthInstruction,
    briefLengthStamp,
    DEFAULT_BRIEF_LENGTH,
    isWrittenAtAnotherLength,
    parseBriefLength,
    stampedBriefLength,
} from '../lib/brief/briefLength.js';
import { BRIEF_LENGTHS, type BriefLength, type BriefOrigin, type ItemBriefInterface } from '../types/entities.js';

function briefRow(origin: BriefOrigin, overrides: Partial<ItemBriefInterface> = {}): ItemBriefInterface {
    const now = dayjs().toISOString();
    return { _id: 'i', user: 'u', itemId: 'i', text: 'A brief.', origin, sourceHash: 'h', generatedTs: now, createdTs: now, updatedTs: now, ...overrides };
}

describe('brief length presets', () => {
    it('offers short, standard and detailed, with standard as the default', () => {
        expect(BRIEF_LENGTHS).toEqual(['short', 'standard', 'detailed']);
        expect(DEFAULT_BRIEF_LENGTH).toBe('standard');
    });

    it('keeps the standard target at the 160 characters every existing brief was written to', () => {
        expect(BRIEF_LENGTH_TARGET_CHARS).toEqual({ short: 80, standard: 160, detailed: 280 });
    });
});

describe('parseBriefLength', () => {
    it('accepts exactly the three presets', () => {
        for (const length of BRIEF_LENGTHS) {
            expect(parseBriefLength(length)).toBe(length);
        }
    });

    it('rejects anything else rather than coercing it', () => {
        for (const value of ['Short', 'long', '', 80, null, undefined, { length: 'short' }]) {
            expect(parseBriefLength(value)).toBeNull();
        }
    });
});

describe('stampedBriefLength', () => {
    it('reads an unstamped row as standard — every brief written before the preset existed', () => {
        expect(stampedBriefLength(briefRow('model'))).toBe('standard');
    });

    it('reads the stamp when there is one', () => {
        expect(stampedBriefLength(briefRow('model', { length: 'short' }))).toBe('short');
    });
});

describe('briefLengthStamp', () => {
    it('stamps nothing for standard so default rows keep their pre-preset shape', () => {
        expect(briefLengthStamp('standard')).toEqual({});
    });

    it('stamps the other presets', () => {
        expect(briefLengthStamp('short')).toEqual({ length: 'short' });
        expect(briefLengthStamp('detailed')).toEqual({ length: 'detailed' });
    });
});

describe('isWrittenAtAnotherLength', () => {
    it('is true for a model brief written under a different preset', () => {
        expect(isWrittenAtAnotherLength(briefRow('model'), 'short')).toBe(true);
        expect(isWrittenAtAnotherLength(briefRow('model', { length: 'short' }), 'standard')).toBe(true);
        expect(isWrittenAtAnotherLength(briefRow('model', { length: 'detailed' }), 'short')).toBe(true);
    });

    it('is false for a model brief already at the wanted length', () => {
        expect(isWrittenAtAnotherLength(briefRow('model'), 'standard')).toBe(false);
        expect(isWrittenAtAnotherLength(briefRow('model', { length: 'short' }), 'short')).toBe(false);
    });

    it('never applies to authored briefs — the user chose their wording', () => {
        for (const origin of ['user', 'agent'] as const) {
            expect(isWrittenAtAnotherLength(briefRow(origin), 'short')).toBe(false);
        }
    });

    it('never applies to a row with no text — a decline or a skip is not a length', () => {
        expect(isWrittenAtAnotherLength(briefRow('model', { text: null }), 'short')).toBe(false);
        expect(isWrittenAtAnotherLength(briefRow('skipped', { text: null }), 'detailed')).toBe(false);
    });
});

describe('briefLengthInstruction', () => {
    it('names the character target of each preset', () => {
        const targets: [BriefLength, string][] = [
            ['short', 'at most 80 characters'],
            ['standard', 'at most 160 characters'],
            ['detailed', 'at most 280 characters'],
        ];
        for (const [length, phrase] of targets) {
            expect(briefLengthInstruction(length)).toContain(phrase);
        }
    });

    it('asks short for a headline and lets only detailed run to a second sentence', () => {
        expect(briefLengthInstruction('short')).toMatch(/headline/);
        expect(briefLengthInstruction('detailed')).toMatch(/second sentence/);
        expect(briefLengthInstruction('standard')).not.toMatch(/second sentence|headline/);
    });
});
