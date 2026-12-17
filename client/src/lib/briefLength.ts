import type { StoredItemBrief } from '../types/MyDB';

/** The brief lengths, shortest first. Mirrors `BRIEF_LENGTHS` on the server. */
export const BRIEF_LENGTHS = ['short', 'standard', 'detailed'] as const;

export type BriefLength = (typeof BRIEF_LENGTHS)[number];

export const DEFAULT_BRIEF_LENGTH: BriefLength = 'standard';

type BriefTexts = Pick<StoredItemBrief, 'origin' | 'text' | 'variants'>;

export function parseBriefLength(value: unknown): BriefLength | null {
    return BRIEF_LENGTHS.find((length) => length === value) ?? null;
}

/** A model brief written at all three lengths — the only kind a length switch changes. */
export function hasLengthVariants(brief: BriefTexts | undefined | null): boolean {
    return brief?.origin === 'model' && brief.text !== null && brief.variants !== undefined;
}

/**
 * The brief text to show at `length`. `text` is the standard one; a model row written by the
 * all-lengths prompt also carries `variants`. A pinned brief is the author's own wording and a
 * legacy model row has one length only, so both read the same at every length.
 */
export function briefTextAt(brief: BriefTexts | undefined | null, length: BriefLength): string | null {
    if (!brief || brief.text === null) {
        return null;
    }
    if (length === 'standard' || brief.origin !== 'model' || !brief.variants) {
        return brief.text;
    }
    return brief.variants[length];
}

/** Whether `fieldValue` is one of the row's own texts at any length — i.e. not something the user typed. */
export function isOneOfBriefTexts(fieldValue: string, brief: BriefTexts | undefined | null): boolean {
    const typed = fieldValue.trim();
    return BRIEF_LENGTHS.some((length) => briefTextAt(brief, length) === typed);
}
